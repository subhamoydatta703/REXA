import { toolResultMessage, type Message } from "../agent/Message";
import type { ProviderSettings } from "../providers/ProviderSettings";

export interface HandoffResult {
    messages: Message[];
    strippedNativeCount: number;
    handedOff: boolean;
}

/**
 * Prepare conversation history for a target provider/model.
 * Recovers interrupted tool turns first, then removes incompatible provider-native
 * continuation metadata while preserving readable text and complete tool-call/result pairs.
 */
export function prepareMessagesForSelection(
    messages: Message[],
    target: ProviderSettings,
): HandoffResult {
    const recovered = recoverInterruptedMessages(messages);
    let strippedNativeCount = 0;
    const prepared = recovered.map((message): Message => {
        const native = message.native;
        if (!native) {
            return message;
        }
        const compatibleProvider = native.provider === target.provider;
        const compatibleModel = !native.model || native.model === target.model;
        if (compatibleProvider && compatibleModel) {
            return message;
        }
        strippedNativeCount++;
        const { native: _omitted, ...shared } = message;
        return shared;
    });
    return {
        messages: prepared,
        strippedNativeCount,
        handedOff: strippedNativeCount > 0,
    };
}

/** Close missing tool results with explicit uncertainty; never execute calls on resume. */
export function recoverInterruptedMessages(messages: Message[]): Message[] {
    const recovered: Message[] = [];
    for (let index = 0; index < messages.length; index++) {
        const message = messages[index]!;
        recovered.push(message);
        const calls = message.toolCalls ?? [];
        if (calls.length === 0) {
            continue;
        }

        const responses: Message[] = [];
        while (messages[index + 1]?.role === "tool") {
            index++;
            responses.push(messages[index]!);
        }
        recovered.push(...responses);

        const completed = new Set<string>();
        for (const result of responses.flatMap(
            (response) => response.toolResults ?? [],
        )) {
            const call = calls.find(
                (candidate) => candidate.id === result.callId,
            );
            if (
                !call ||
                call.name !== result.name ||
                completed.has(result.callId)
            ) {
                throw new Error(
                    "Saved tool result has an invalid or duplicate call identity.",
                );
            }
            completed.add(result.callId);
        }
        for (const call of calls) {
            if (!completed.has(call.id)) {
                recovered.push(
                    toolResultMessage(call, {
                        result: {
                            status: "interrupted",
                            error: "Execution outcome unknown. Inspect current files/process state before acting; do not automatically replay this call.",
                        },
                    }),
                );
            }
        }
    }
    return recovered;
}
