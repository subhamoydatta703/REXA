import { type Message } from "../agent/Message";
import { type Tool } from "../tools/ToolRegistry";
import type { LLMResponse } from "../providers/LLMResponse";
import type { RunCallbacks } from "../agent/RunCallbacks";

export type GenerateCallbacks = Pick<
    RunCallbacks,
    "onToken" | "onStatus" | "signal"
> & {
    responseSchema?: Record<string, unknown>;
    /** Hint for internal classifier calls (Supervisor/Guardrails) to use minimal reasoning latency. */
    fast?: boolean;
};

export interface LLMProvider {
    generate(
        messages: Message[],
        tools?: Tool[],
        systemInstruction?: string,
        memorySearchInstruction?: string,
        callbacks?: GenerateCallbacks,
    ): Promise<LLMResponse>;
    listModels?(signal?: AbortSignal): Promise<string[]>;
}
