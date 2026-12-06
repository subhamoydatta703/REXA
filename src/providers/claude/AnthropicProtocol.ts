import { isDeepStrictEqual } from "node:util";
import { messageSchema, type Message } from "../../agent/Message";
import type { ToolCall } from "../../tools/ToolRegistry";

export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-6";

export interface AnthropicMessageParam {
    role: "user" | "assistant";
    content: Record<string, unknown>[];
}

function appendMessage(
    list: AnthropicMessageParam[],
    role: "user" | "assistant",
    blocks: Record<string, unknown>[],
): void {
    if (!blocks.length) {
        return;
    }
    const previous = list.at(-1);
    if (previous && previous.role === role) {
        previous.content.push(...blocks);
    } else {
        list.push({ role, content: [...blocks] });
    }
}

/** Convert shared conversation history to Anthropic Messages API format. */
export function anthropicMessages(
    messages: Message[],
    model: string,
): AnthropicMessageParam[] {
    const pending = new Map<string, ToolCall>();
    const result: AnthropicMessageParam[] = [];

    for (const message of messages) {
        messageSchema.parse(message);
        if (pending.size && message.role !== "tool") {
            throw new Error(
                "A tool-call turn must be followed by all its results.",
            );
        }
        const native = message.native;
        const wrongProvider = native && native.provider !== "anthropic";
        const wrongModel = native?.model && native.model !== model;
        if (wrongProvider || wrongModel) {
            throw new Error(
                "Incompatible provider continuation data; a conversation handoff is required.",
            );
        }

        if (message.role === "user") {
            appendMessage(result, "user", [
                { type: "text", text: message.content ?? "" },
            ]);
            continue;
        }

        if (message.role === "assistant" || message.role === "model") {
            if (message.toolCalls?.length) {
                if (native?.data) {
                    const nativeCalls = native.data.filter(
                        (block) => block.type === "tool_use",
                    );
                    if (nativeCalls.length !== message.toolCalls.length) {
                        throw new Error(
                            "Anthropic continuation calls do not match shared tool calls.",
                        );
                    }
                    for (const [index, call] of message.toolCalls.entries()) {
                        const original = nativeCalls[index]!;
                        const originalInput =
                            original.input &&
                            typeof original.input === "object" &&
                            !Array.isArray(original.input)
                                ? original.input
                                : {};
                        if (
                            original.name !== call.name ||
                            original.id !== call.id ||
                            !isDeepStrictEqual(originalInput, call.params) ||
                            pending.has(call.id)
                        ) {
                            throw new Error(
                                "Anthropic tool call identity is invalid or duplicated.",
                            );
                        }
                        pending.set(call.id, call);
                    }
                    appendMessage(result, "assistant", native.data);
                } else {
                    const blocks: Record<string, unknown>[] = [];
                    if (message.content) {
                        blocks.push({ type: "text", text: message.content });
                    }
                    for (const call of message.toolCalls) {
                        if (pending.has(call.id)) {
                            throw new Error(
                                "Anthropic tool call identity is invalid or duplicated.",
                            );
                        }
                        pending.set(call.id, call);
                        blocks.push({
                            type: "tool_use",
                            id: call.id,
                            name: call.name,
                            input: call.params,
                        });
                    }
                    appendMessage(result, "assistant", blocks);
                }
            } else if (native?.data?.length) {
                appendMessage(result, "assistant", native.data);
            } else {
                appendMessage(result, "assistant", [
                    { type: "text", text: message.content ?? "" },
                ]);
            }
            continue;
        }

        if (message.toolResults?.length) {
            const blocks: Record<string, unknown>[] = [];
            for (const toolResult of message.toolResults) {
                const original = pending.get(toolResult.callId);
                if (!original || original.name !== toolResult.name) {
                    throw new Error(
                        "Tool result has no matching Anthropic call.",
                    );
                }
                pending.delete(toolResult.callId);
                blocks.push({
                    type: "tool_result",
                    tool_use_id: toolResult.callId,
                    content: JSON.stringify(toolResult.output),
                });
            }
            appendMessage(result, "user", blocks);
        }
    }

    if (pending.size) {
        throw new Error(
            "Conversation has unanswered tool calls; recover it before generation.",
        );
    }

    return result;
}
