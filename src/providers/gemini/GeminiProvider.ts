import type { Message } from "../../agent/Message";
import type { GenerateCallbacks, LLMProvider } from "../LLMProvider";
import {
    FunctionCallingConfigMode,
    GoogleGenAI,
    ThinkingLevel,
    type Part,
} from "@google/genai";
import type { LLMResponse } from "../LLMResponse";
import type { Tool } from "../../tools/ToolRegistry";
import * as z from "zod";
import {
    DEFAULT_GEMINI_MODEL,
    geminiContents,
    geminiResponse,
} from "./GeminiProtocol";
import type { ProviderSettings, ReasoningLevel } from "../ProviderSettings";
import { ModelCatalog } from "../ModelCatalog";
import {
    formatRetryStatus,
    isAbortError,
    normalizeProviderError,
    validateDiscoveredModelIds,
    withBoundedRetry,
    type RetryOptions,
} from "../ProviderRuntime";

interface GeminiClient {
    models: {
        generateContentStream: GoogleGenAI["models"]["generateContentStream"];
        list?: (params?: {
            config?: { abortSignal?: AbortSignal };
        }) => Promise<AsyncIterable<{ name?: string }> | { name?: string }[]>;
    };
}

export interface GeminiProviderOptions {
    model?: string;
    reasoning?: ReasoningLevel;
    catalog?: ModelCatalog;
    retry?: RetryOptions;
}

function geminiThinkingLevel(level: ReasoningLevel): ThinkingLevel | undefined {
    switch (level) {
        case "default":
            return undefined;
        case "minimal":
            return ThinkingLevel.MINIMAL;
        case "low":
            return ThinkingLevel.LOW;
        case "medium":
            return ThinkingLevel.MEDIUM;
        case "high":
            return ThinkingLevel.HIGH;
        default:
            throw new Error(
                `Unsupported Gemini reasoning level: ${level}.`,
            );
    }
}

export class GeminiProvider implements LLMProvider {
    private client: GeminiClient;
    readonly settings: ProviderSettings;
    private retry?: RetryOptions;

    constructor(
        apikey: string,
        client?: GeminiClient,
        options?: GeminiProviderOptions,
    ) {
        const catalog = options?.catalog ?? new ModelCatalog();
        this.settings = catalog.validateSettings({
            provider: "gemini",
            model: options?.model ?? DEFAULT_GEMINI_MODEL,
            reasoning: options?.reasoning ?? "default",
        });
        this.client = client ?? new GoogleGenAI({ apiKey: apikey });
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
            const functionDeclarations = tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parametersJsonSchema: z.toJSONSchema(tool.parameters),
            }));
            const contents = geminiContents(messages, this.settings.model);
            const thinkingLevel = callbacks?.fast
                ? ThinkingLevel.LOW
                : geminiThinkingLevel(this.settings.reasoning);

            return await withBoundedRetry(
                "gemini",
                async () => {
                    const stream =
                        await this.client.models.generateContentStream({
                            model: this.settings.model,
                            contents,
                            config: {
                                abortSignal: signal,
                                systemInstruction,
                                ...(thinkingLevel
                                    ? { thinkingConfig: { thinkingLevel } }
                                    : {}),
                                ...(callbacks?.responseSchema
                                    ? {
                                          responseMimeType: "application/json",
                                          responseJsonSchema:
                                              callbacks.responseSchema,
                                      }
                                    : {}),
                                ...(tools.length > 0
                                    ? {
                                          toolConfig: {
                                              functionCallingConfig: {
                                                  mode: FunctionCallingConfigMode.AUTO,
                                              },
                                          },
                                          tools: [{ functionDeclarations }],
                                      }
                                    : {}),
                            },
                        });

                    const parts: Part[] = [];
                    let extractedText = "";

                    for await (const chunk of stream) {
                        signal?.throwIfAborted();
                        const chunkParts =
                            chunk.candidates?.[0]?.content?.parts ?? [];
                        parts.push(...chunkParts);

                        // Extract text directly from parts instead of `chunk.text` so
                        // @google/genai does not log noisy non-text part warnings.
                        const chunkText = chunkParts
                            .filter(
                                (part) =>
                                    !part.thought &&
                                    typeof part.text === "string",
                            )
                            .map((part) => part.text!)
                            .join("");
                        extractedText += chunkText;
                        const chunkHasFunctionCall = chunkParts.some(
                            (part) =>
                                "functionCall" in part &&
                                Boolean(part.functionCall),
                        );

                        // Tool turns are never user-facing. Stream only textual chunks
                        // that belong to a response chunk without a function call.
                        if (chunkText && !chunkHasFunctionCall) {
                            emittedOutput = true;
                            callbacks?.onToken?.(chunkText);
                        }
                    }

                    return geminiResponse(
                        parts,
                        extractedText,
                        this.settings.model,
                    );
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
                    : new Error("Gemini request cancelled.");
            }
            const normalized = normalizeProviderError("gemini", error, signal);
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
        if (!this.client.models.list) {
            throw new Error("Gemini client does not support model listing.");
        }
        const pager = await this.client.models.list({
            config: { abortSignal: signal },
        });
        const rawIds: unknown[] = [];
        if (Array.isArray(pager)) {
            for (const entry of pager) {
                signal?.throwIfAborted();
                const name =
                    typeof entry?.name === "string"
                        ? entry.name.replace(/^models\//, "")
                        : entry?.name;
                rawIds.push(name);
                if (rawIds.length >= 500) break;
            }
        } else {
            for await (const entry of pager) {
                signal?.throwIfAborted();
                const name =
                    typeof entry?.name === "string"
                        ? entry.name.replace(/^models\//, "")
                        : entry?.name;
                rawIds.push(name);
                if (rawIds.length >= 500) break;
            }
        }
        return validateDiscoveredModelIds(rawIds);
    }
}
