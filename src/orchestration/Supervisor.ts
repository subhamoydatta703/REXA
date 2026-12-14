import { SupervisorPrompt } from "./SupervisorPrompt";
import type { SupervisorDecision } from "../providers/LLMResponse";
import type { LLMProvider } from "../providers/LLMProvider";
import { GeminiProvider } from "../providers/gemini/GeminiProvider";
import { logger } from "../logger/AgentLogger";
import { isUrlInspectionRequest } from "./UrlIntent";

const SUPERVISOR_RESPONSE_SCHEMA: Record<string, unknown> = {
    type: "object",
    properties: {
        route: {
            type: "string",
            enum: ["DIRECT", "CODE_ONLY", "RESEARCH_ONLY", "RESEARCH_AND_CODE"],
        },
        reason: {
            type: "string",
        },
        directResponse: {
            type: "string",
        },
    },
    required: ["route", "reason"],
};

export class Supervisor {
    private provider: LLMProvider;

    constructor(providerOrApiKey: LLMProvider | string) {
        this.provider =
            typeof providerOrApiKey === "string"
                ? new GeminiProvider(providerOrApiKey)
                : providerOrApiKey;
    }

    async decide(
        query: string,
        signal?: AbortSignal,
        onStatus?: (status: string) => void,
    ): Promise<SupervisorDecision> {
        signal?.throwIfAborted();
        try {
            const prompt = `${SupervisorPrompt}\n\n User Input: \n\n ${query}`;
            const response = await this.provider.generate(
                [{ role: "user", content: prompt }],
                [],
                undefined,
                undefined,
                {
                    responseSchema: SUPERVISOR_RESPONSE_SCHEMA,
                    signal,
                    onStatus,
                    fast: true,
                },
            );
            signal?.throwIfAborted();
            if (response.error) {
                throw new Error(response.error.message);
            }

            const responseText = response.text || "";
            const jsonString = responseText
                .replace(/```json/g, "")
                .replace(/```/g, "")
                .trim();
            const parsed = JSON.parse(jsonString) as Partial<SupervisorDecision>;
            if (
                !parsed ||
                typeof parsed !== "object" ||
                ![
                    "DIRECT",
                    "CODE_ONLY",
                    "RESEARCH_ONLY",
                    "RESEARCH_AND_CODE",
                ].includes(String(parsed.route)) ||
                typeof parsed.reason !== "string"
            ) {
                throw new Error("Invalid supervisor route");
            }
            return {
                route: parsed.route as SupervisorDecision["route"],
                reason: parsed.reason,
                ...(typeof parsed.directResponse === "string"
                    ? { directResponse: parsed.directResponse }
                    : {}),
            };
        } catch (error) {
            if (signal?.aborted) {
                throw error;
            }
            logger.debug(
                "Supervisor classification failed, falling back to CODE_ONLY",
                {
                    error:
                        error instanceof Error ? error.message : String(error),
                },
            );
            return {
                route: isUrlInspectionRequest(query)
                    ? "RESEARCH_ONLY"
                    : "CODE_ONLY",
                reason: "Supervisor classification failed",
            };
        }
    }
}
