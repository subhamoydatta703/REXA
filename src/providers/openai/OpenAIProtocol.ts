import { isDeepStrictEqual } from "node:util";
import { messageSchema, type Message } from "../../agent/Message";
import type { ToolCall } from "../../tools/ToolRegistry";
import { parseToolArguments } from "../ProviderRuntime";

export const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";

export type OpenAIInputItem = Record<string, unknown>;

/** Convert shared conversation history to OpenAI Responses API input items. */
export function openAIInputItems(
    messages: Message[],
    model: string,
): OpenAIInputItem[] {
    const pending = new Map<string, ToolCall>();
    const items: OpenAIInputItem[] = [];

    for (const message of messages) {
        messageSchema.parse(message);
        if (pending.size && message.role !== "tool") {
            throw new Error(
                "A tool-call turn must be followed by all its results.",
            );
        }
        const native = message.native;
        const wrongProvider = native && native.provider !== "openai";
        const wrongModel = native?.model && native.model !== model;
        if (wrongProvider || wrongModel) {
            throw new Error(
                "Incompatible provider continuation data; a conversation handoff is required.",
            );
        }

        if (message.role === "user") {
            items.push({
                type: "message",
                role: "user",
                content: message.content ?? "",
            });
            continue;
        }

        if (message.role === "assistant" || message.role === "model") {
            if (message.toolCalls?.length) {
                if (native?.data) {
                    const nativeCalls = native.data.filter(
                        (entry) => entry.type === "function_call",
                    );
                    if (nativeCalls.length !== message.toolCalls.length) {
                        throw new Error(
                            "OpenAI continuation calls do not match shared tool calls.",
                        );
                    }
                    for (const [index, call] of message.toolCalls.entries()) {
                        const original = nativeCalls[index]!;
                        const originalArgs =
                            typeof original.arguments === "string"
                                ? parseToolArguments(
                                      original.arguments,
                                      call.name,
                                  )
                                : {};
                        if (
                            original.name !== call.name ||
                            original.call_id !== call.id ||
                            !isDeepStrictEqual(originalArgs, call.params) ||
                            pending.has(call.id)
                        ) {
                            throw new Error(
                                "OpenAI tool call identity is invalid or duplicated.",
                            );
                        }
                        pending.set(call.id, call);
                    }
                    items.push(...native.data);
                } else {
                    if (message.content) {
                        items.push({
                            type: "message",
                            role: "assistant",
                            content: message.content,
                        });
                    }
                    for (const call of message.toolCalls) {
                        if (pending.has(call.id)) {
                            throw new Error(
                                "OpenAI tool call identity is invalid or duplicated.",
                            );
                        }
                        pending.set(call.id, call);
                        items.push({
                            type: "function_call",
                            call_id: call.id,
                            name: call.name,
                            arguments: JSON.stringify(call.params),
                        });
                    }
                }
            } else if (native?.data?.length) {
                items.push(...native.data);
            } else {
                items.push({
                    type: "message",
                    role: "assistant",
                    content: message.content ?? "",
                });
            }
            continue;
        }

        if (message.toolResults?.length) {
            for (const result of message.toolResults) {
                const original = pending.get(result.callId);
                if (!original || original.name !== result.name) {
                    throw new Error("Tool result has no matching OpenAI call.");
                }
                pending.delete(result.callId);
                items.push({
                    type: "function_call_output",
                    call_id: result.callId,
                    output: JSON.stringify(result.output),
                });
            }
        }
    }

    if (pending.size) {
        throw new Error(
            "Conversation has unanswered tool calls; recover it before generation.",
        );
    }

    return items;
}
