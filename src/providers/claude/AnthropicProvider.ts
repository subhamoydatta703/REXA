import { randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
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
import {
    anthropicMessages,
    DEFAULT_ANTHROPIC_MODEL,
} from "./AnthropicProtocol";

interface AnthropicStreamEvent {
    type: string;
    index?: number;
    content_block?: Record<string, unknown>;
    delta?: {
        type?: string;
        text?: string;
        partial_json?: string;
        thinking?: string;
        signature?: string;
    };
    error?: {
        type?: string;
        message?: string;
    };
}

export interface AnthropicClientLike {
    messages: {
        create(
            body: Record<string, unknown>,
            options?: { signal?: AbortSignal },
        ): Promise<AsyncIterable<AnthropicStreamEvent>>;
    };
    models?: {
        list(
            params?: { limit?: number },
            options?: { signal?: AbortSignal },
        ): Promise<
            AsyncIterable<{ id?: string }> | { data?: { id?: string }[] }
        >;
    };
}

export interface AnthropicProviderOptions {
    model?: string;
    reasoning?: ReasoningLevel;
    catalog?: ModelCatalog;
    retry?: RetryOptions;
    maxTokens?: number;
}

interface StreamBlockState {
    type: string;
    done: boolean;
    text?: string;
    id?: string;
    name?: string;
    rawJson?: string;
    initialInput?: Record<string, unknown>;
    thinking?: string;
    signature?: string;
    rawBlock: Record<string, unknown>;
}

const DEFAULT_MAX_TOKENS = 16_384;

export class AnthropicProvider implements LLMProvider {
    private client: AnthropicClientLike;
    readonly settings: ProviderSettings;
    private retry?: RetryOptions;
    private maxTokens: number;

    constructor(
        apiKey: string,
        client?: AnthropicClientLike,
        options?: AnthropicProviderOptions,
    ) {
        const catalog = options?.catalog ?? new ModelCatalog();
        this.settings = catalog.validateSettings({
            provider: "anthropic",
            model: options?.model ?? DEFAULT_ANTHROPIC_MODEL,
            reasoning: options?.reasoning ?? "default",
        });
        const definition = catalog
            .list("anthropic")
            .find((entry) => entry.id === this.settings.model);
        this.maxTokens =
            options?.maxTokens ??
            definition?.maxOutputTokens ??
            DEFAULT_MAX_TOKENS;
        this.client =
            client ??
            (new Anthropic({
                apiKey,
                maxRetries: 0,
            }) as unknown as AnthropicClientLike);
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
            const convertedMessages = anthropicMessages(
                messages,
                this.settings.model,
            );
            const toolDefinitions = tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                input_schema: z.toJSONSchema(tool.parameters),
            }));

            const outputConfig: Record<string, unknown> = {};
            const effectiveReasoning = callbacks?.fast
                ? "low"
                : this.settings.reasoning;
            if (effectiveReasoning !== "default") {
                outputConfig.effort = effectiveReasoning;
            }
            if (callbacks?.responseSchema) {
                outputConfig.format = {
                    type: "json_schema",
                    schema: callbacks.responseSchema,
                };
            }

            const requestBody: Record<string, unknown> = {
                model: this.settings.model,
                max_tokens: this.maxTokens,
                messages: convertedMessages,
                stream: true,
                ...(systemInstruction ? { system: systemInstruction } : {}),
                ...(toolDefinitions.length > 0
                    ? { tools: toolDefinitions }
                    : {}),
                ...(Object.keys(outputConfig).length > 0
                    ? { output_config: outputConfig }
                    : {}),
            };

            return await withBoundedRetry(
                "anthropic",
                async () => {
                    const stream = await this.client.messages.create(
                        requestBody,
                        { signal },
                    );
                    let text = "";
                    let sawToolUse = false;
                    const blocks = new Map<number, StreamBlockState>();
                    const blockOrder: number[] = [];

                    for await (const event of stream) {
                        signal?.throwIfAborted();
                        if (event.type === "error") {
                            throw new Error(
                                event.error?.message ??
                                    "Anthropic stream error.",
                            );
                        }
                        if (
                            event.type === "content_block_start" &&
                            typeof event.index === "number" &&
                            event.content_block
                        ) {
                            const block = event.content_block;
                            const type = String(block.type ?? "");
                            if (type === "tool_use") {
                                sawToolUse = true;
                            }
                            if (!blocks.has(event.index)) {
                                blockOrder.push(event.index);
                            }
                            blocks.set(event.index, {
                                type,
                                done: false,
                                text:
                                    typeof block.text === "string"
                                        ? block.text
                                        : "",
                                id:
                                    typeof block.id === "string" && block.id
                                        ? block.id
                                        : undefined,
                                name:
                                    typeof block.name === "string"
                                        ? block.name
                                        : "",
                                rawJson: "",
                                initialInput:
                                    block.input &&
                                    typeof block.input === "object" &&
                                    !Array.isArray(block.input)
                                        ? (block.input as Record<
                                              string,
                                              unknown
                                          >)
                                        : undefined,
                                thinking:
                                    typeof block.thinking === "string"
                                        ? block.thinking
                                        : "",
                                signature:
                                    typeof block.signature === "string"
                                        ? block.signature
                                        : "",
                                rawBlock: { ...block },
                            });
                            continue;
                        }
                        if (
                            event.type === "content_block_delta" &&
                            typeof event.index === "number" &&
                            event.delta
                        ) {
                            const state = blocks.get(event.index);
                            if (!state) {
                                throw new Error(
                                    "Malformed Anthropic stream: delta without content_block_start.",
                                );
                            }
                            if (
                                event.delta.type === "text_delta" &&
                                typeof event.delta.text === "string"
                            ) {
                                state.text = (state.text ?? "") + event.delta.text;
                                text += event.delta.text;
                                if (event.delta.text && !sawToolUse) {
                                    emittedOutput = true;
                                    callbacks?.onToken?.(event.delta.text);
                                }
                            } else if (
                                event.delta.type === "input_json_delta" &&
                                typeof event.delta.partial_json === "string"
                            ) {
                                state.rawJson =
                                    (state.rawJson ?? "") +
                                    event.delta.partial_json;
                            } else if (
                                event.delta.type === "thinking_delta" &&
                                typeof event.delta.thinking === "string"
                            ) {
                                state.thinking =
                                    (state.thinking ?? "") +
                                    event.delta.thinking;
                            } else if (
                                event.delta.type === "signature_delta" &&
                                typeof event.delta.signature === "string"
                            ) {
                                state.signature =
                                    (state.signature ?? "") +
                                    event.delta.signature;
                            }
                            continue;
                        }
                        if (
                            event.type === "content_block_stop" &&
                            typeof event.index === "number"
                        ) {
                            const state = blocks.get(event.index);
                            if (state) {
                                state.done = true;
                            }
                        }
                    }

                    const toolcalls: ToolCall[] = [];
                    const nativeBlocks: Record<string, unknown>[] = [];

                    for (const index of blockOrder) {
                        const state = blocks.get(index)!;
                        if (state.type === "tool_use") {
                            if (!state.name || !state.done) {
                                throw new Error(
                                    "Incomplete Anthropic tool_use call; no tools were executed.",
                                );
                            }
                            const callId = state.id ?? randomUUID();
                            const params = state.rawJson?.trim()
                                ? parseToolArguments(state.rawJson, state.name)
                                : state.initialInput ?? {};
                            toolcalls.push({
                                id: callId,
                                name: state.name,
                                params,
                            });
                            nativeBlocks.push({
                                type: "tool_use",
                                id: callId,
                                name: state.name,
                                input: params,
                            });
                        } else if (state.type === "text") {
                            nativeBlocks.push({
                                type: "text",
                                text: state.text ?? "",
                            });
                        } else if (state.type === "thinking") {
                            nativeBlocks.push({
                                type: "thinking",
                                thinking: state.thinking ?? "",
                                ...(state.signature
                                    ? { signature: state.signature }
                                    : {}),
                            });
                        } else {
                            nativeBlocks.push(state.rawBlock);
                        }
                    }

                    messageSchema.parse({ role: "model", toolCalls: toolcalls });
                    return {
                        role: "assistant",
                        text,
                        toolcalls,
                        ...(nativeBlocks.length > 0
                            ? {
                                  native: {
                                      provider: "anthropic",
                                      model: this.settings.model,
                                      data: nativeBlocks,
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
                    : new Error("Anthropic request cancelled.");
            }
            const normalized = normalizeProviderError(
                "anthropic",
                error,
                signal,
            );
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
            throw new Error(
                "Anthropic client does not support model listing.",
            );
        }
        const page = await this.client.models.list({ limit: 500 }, { signal });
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
            throw new Error(
                "Anthropic model listing returned an invalid response.",
            );
        }
        return validateDiscoveredModelIds(rawIds);
    }
}
