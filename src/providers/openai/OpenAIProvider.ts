import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import * as z from "zod";
import { messageSchema, type Message } from "../../agent/Message";
import type { Tool, ToolCall } from "../../tools/ToolRegistry";
import type { GenerateCallbacks, LLMProvider } from "../LLMProvider";
import type { LLMResponse } from "../LLMResponse";
import type { ProviderSettings, ReasoningLevel } from "../ProviderSettings";
import { ModelCatalog } from "../ModelCatalog";
import {
    formatRetryStatus,
    isAbortError,
    normalizeProviderError,
    parseToolArguments,
    validateDiscoveredModelIds,
    withBoundedRetry,
    type RetryOptions,
} from "../ProviderRuntime";
import { DEFAULT_OPENAI_MODEL, openAIInputItems } from "./OpenAIProtocol";

interface OpenAIStreamEvent {
    type: string;
    delta?: string;
    item_id?: string;
    output_index?: number;
    arguments?: string;
    item?: Record<string, unknown>;
    response?: {
        output?: Record<string, unknown>[];
        error?: { message?: string };
    };
    error?: { message?: string };
    message?: string;
}

export interface OpenAIClientLike {
    responses: {
        create(
            body: Record<string, unknown>,
            options?: { signal?: AbortSignal },
        ): Promise<AsyncIterable<OpenAIStreamEvent>>;
    };
    models?: {
        list(
            options?: { signal?: AbortSignal },
        ): Promise<
            AsyncIterable<{ id?: string }> | { data?: { id?: string }[] }
        >;
    };
}

export interface OpenAIProviderOptions {
    model?: string;
    reasoning?: ReasoningLevel;
    catalog?: ModelCatalog;
    retry?: RetryOptions;
}

interface PendingFunctionCall {
    key: string;
    callId: string;
    name: string;
    rawArguments: string;
    done: boolean;
}

export class OpenAIProvider implements LLMProvider {
    private client: OpenAIClientLike;
    readonly settings: ProviderSettings;
    private retry?: RetryOptions;

    constructor(
        apiKey: string,
        client?: OpenAIClientLike,
        options?: OpenAIProviderOptions,
    ) {
        const catalog = options?.catalog ?? new ModelCatalog();
        this.settings = catalog.validateSettings({
            provider: "openai",
            model: options?.model ?? DEFAULT_OPENAI_MODEL,
            reasoning: options?.reasoning ?? "default",
        });
        this.client =
            client ??
            (new OpenAI({
                apiKey,
                maxRetries: 0,
            }) as unknown as OpenAIClientLike);
        this.retry = options?.retry;
    }

    async generate(
        messages: Message[],
        tools: Tool[] = [],
        systemInstruction?: string,
        _memorySearchInstruction?: string,
        callbacks?: GenerateCallbacks,
    ): Promise<LLMResponse> {
        const signal = callbacks?.signal;
        signal?.throwIfAborted();
        let emittedOutput = false;

        try {
            const input = openAIInputItems(messages, this.settings.model);
            const toolDefinitions = tools.map((tool) => ({
                type: "function",
                name: tool.name,
                description: tool.description,
                parameters: z.toJSONSchema(tool.parameters),
                strict: false,
            }));

            const effectiveReasoning = callbacks?.fast
                ? "low"
                : this.settings.reasoning;
            const requestBody: Record<string, unknown> = {
                model: this.settings.model,
                input,
                stream: true,
                ...(systemInstruction ? { instructions: systemInstruction } : {}),
                ...(effectiveReasoning !== "default"
                    ? { reasoning: { effort: effectiveReasoning } }
                    : {}),
                ...(toolDefinitions.length > 0
                    ? { tools: toolDefinitions }
                    : {}),
                ...(callbacks?.responseSchema
                    ? {
                          text: {
                              format: {
                                  type: "json_schema",
                                  name: "structured_response",
                                  schema: callbacks.responseSchema,
                                  strict: false,
                              },
                          },
                      }
                    : {}),
            };

            return await withBoundedRetry(
                "openai",
                async () => {
                    const stream = await this.client.responses.create(
                        requestBody,
                        { signal },
                    );
                    let text = "";
                    let sawToolCall = false;
                    const pendingCalls = new Map<string, PendingFunctionCall>();
                    const callOrder: string[] = [];
                    let completedOutput: Record<string, unknown>[] | undefined;
                    const doneItems: Record<string, unknown>[] = [];

                    const keyForEvent = (event: OpenAIStreamEvent): string => {
                        if (typeof event.item_id === "string" && event.item_id) {
                            return event.item_id;
                        }
                        if (typeof event.output_index === "number") {
                            return `index:${event.output_index}`;
                        }
                        return callOrder.at(-1) ?? "index:0";
                    };

                    for await (const event of stream) {
                        signal?.throwIfAborted();
                        if (event.type === "error") {
                            throw new Error(
                                event.error?.message ??
                                    event.message ??
                                    "OpenAI stream error.",
                            );
                        }
                        if (event.type === "response.failed") {
                            throw new Error(
                                event.response?.error?.message ??
                                    "OpenAI response failed.",
                            );
                        }
                        if (
                            event.type === "response.output_text.delta" &&
                            typeof event.delta === "string"
                        ) {
                            text += event.delta;
                            if (event.delta && !sawToolCall) {
                                emittedOutput = true;
                                callbacks?.onToken?.(event.delta);
                            }
                            continue;
                        }
                        if (
                            event.type === "response.output_item.added" &&
                            event.item?.type === "function_call"
                        ) {
                            sawToolCall = true;
                            const key =
                                typeof event.item.id === "string" &&
                                event.item.id
                                    ? event.item.id
                                    : keyForEvent(event);
                            const name =
                                typeof event.item.name === "string"
                                    ? event.item.name
                                    : "";
                            const callId =
                                typeof event.item.call_id === "string" &&
                                event.item.call_id
                                    ? event.item.call_id
                                    : randomUUID();
                            if (!pendingCalls.has(key)) {
                                callOrder.push(key);
                            }
                            pendingCalls.set(key, {
                                key,
                                callId,
                                name,
                                rawArguments:
                                    typeof event.item.arguments === "string"
                                        ? event.item.arguments
                                        : "",
                                done: false,
                            });
                            continue;
                        }
                        if (
                            event.type ===
                                "response.function_call_arguments.delta" &&
                            typeof event.delta === "string"
                        ) {
                            sawToolCall = true;
                            const key = keyForEvent(event);
                            const entry = pendingCalls.get(key);
                            if (!entry) {
                                throw new Error(
                                    "Malformed OpenAI stream: argument delta without function_call item.",
                                );
                            }
                            entry.rawArguments += event.delta;
                            continue;
                        }
                        if (
                            event.type ===
                            "response.function_call_arguments.done"
                        ) {
                            const key = keyForEvent(event);
                            const entry = pendingCalls.get(key);
                            if (entry) {
                                if (typeof event.arguments === "string") {
                                    entry.rawArguments = event.arguments;
                                }
                                entry.done = true;
                            }
                            continue;
                        }
                        if (
                            event.type === "response.output_item.done" &&
                            event.item
                        ) {
                            doneItems.push(event.item);
                            if (event.item.type === "function_call") {
                                sawToolCall = true;
                                const key =
                                    typeof event.item.id === "string" &&
                                    event.item.id
                                        ? event.item.id
                                        : keyForEvent(event);
                                const existing = pendingCalls.get(key);
                                const callId =
                                    typeof event.item.call_id === "string" &&
                                    event.item.call_id
                                        ? event.item.call_id
                                        : existing?.callId ?? randomUUID();
                                const name =
                                    typeof event.item.name === "string" &&
                                    event.item.name
                                        ? event.item.name
                                        : existing?.name ?? "";
                                const rawArguments =
                                    typeof event.item.arguments === "string"
                                        ? event.item.arguments
                                        : existing?.rawArguments ?? "";
                                if (!existing) {
                                    callOrder.push(key);
                                }
                                pendingCalls.set(key, {
                                    key,
                                    callId,
                                    name,
                                    rawArguments,
                                    done: true,
                                });
                            }
                            continue;
                        }
                        if (event.type === "response.completed") {
                            if (Array.isArray(event.response?.output)) {
                                completedOutput = event.response.output;
                            }
                        }
                    }

                    const toolcalls: ToolCall[] = [];
                    for (const key of callOrder) {
                        const call = pendingCalls.get(key)!;
                        if (!call.name || !call.done) {
                            throw new Error(
                                "Incomplete OpenAI function call; no tools were executed.",
                            );
                        }
                        toolcalls.push({
                            id: call.callId,
                            name: call.name,
                            params: parseToolArguments(
                                call.rawArguments,
                                call.name,
                            ),
                        });
                    }

                    messageSchema.parse({ role: "model", toolCalls: toolcalls });
                    const nativeData = completedOutput ?? doneItems;
                    return {
                        role: "assistant",
                        text,
                        toolcalls,
                        ...(nativeData.length > 0
                            ? {
                                  native: {
                                      provider: "openai",
                                      model: this.settings.model,
                                      data: nativeData,
                                  },
                              }
                            : {}),
                    };
                },
                {
                    signal,
                    canRetry: () => !emittedOutput,
                    retry: this.retry,
                    onRetry: (info) =>
                        callbacks?.onStatus?.(formatRetryStatus(info)),
                },
            );
        } catch (error) {
            if (isAbortError(error, signal)) {
                throw error instanceof Error
                    ? error
                    : new Error("OpenAI request cancelled.");
            }
            const normalized = normalizeProviderError("openai", error, signal);
            return {
                role: "assistant",
                text: "",
                error: {
                    type: normalized.type,
                    message: normalized.message,
                },
            };
        }
    }

    async listModels(signal?: AbortSignal): Promise<string[]> {
        signal?.throwIfAborted();
        if (!this.client.models?.list) {
            throw new Error("OpenAI client does not support model listing.");
        }
        const page = await this.client.models.list({ signal });
        const rawIds: unknown[] = [];
        if (
            page &&
            typeof page === "object" &&
            Symbol.asyncIterator in page
        ) {
            for await (const entry of page as AsyncIterable<{ id?: string }>) {
                signal?.throwIfAborted();
                rawIds.push(entry?.id);
                if (rawIds.length >= 500) break;
            }
        } else if (
            page &&
            typeof page === "object" &&
            Array.isArray((page as { data?: unknown[] }).data)
        ) {
            for (const entry of (page as { data: { id?: string }[] }).data) {
                signal?.throwIfAborted();
                rawIds.push(entry?.id);
                if (rawIds.length >= 500) break;
            }
        } else {
            throw new Error("OpenAI model listing returned an invalid response.");
        }
        return validateDiscoveredModelIds(rawIds);
    }
}
