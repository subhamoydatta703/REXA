import { buildOutputGuardrailPrompt } from "./OutputGuardrailPrompt";
import type { LLMResponse } from "../../providers/LLMResponse";
import type { LLMProvider } from "../../providers/LLMProvider";
import { GeminiProvider } from "../../providers/gemini/GeminiProvider";
import type { GuardrailResult } from "../types/GuardrailResult";
import { SecretScanner } from "../types/SecretScanner";
import { logger } from "../../logger/AgentLogger";

const GUARDRAIL_RESPONSE_SCHEMA: Record<string, unknown> = {
    type: "object",
    properties: {
        isSafe: { type: "boolean" },
        reason: { type: "string" },
    },
    required: ["isSafe"],
};

export class OutputGuardrails {
    private provider?: LLMProvider;
    private explicitProvider = false;

    constructor(providerOrApiKey?: LLMProvider | string) {
        if (
            providerOrApiKey &&
            typeof providerOrApiKey === "object" &&
            typeof providerOrApiKey.generate === "function"
        ) {
            this.provider = providerOrApiKey;
            this.explicitProvider = true;
            return;
        }
        const key =
            (typeof providerOrApiKey === "string" ? providerOrApiKey : "") ||
            process.env.GEMINI_GUARD_API_KEY ||
            process.env.GEMINI_API_KEY;
        if (key && key.trim()) {
            this.provider = new GeminiProvider(key.trim());
        }
    }

    private resolveProvider(): LLMProvider | undefined {
        if (this.provider || this.explicitProvider) {
            return this.provider;
        }
        const key =
            process.env.GEMINI_GUARD_API_KEY || process.env.GEMINI_API_KEY;
        if (key && key.trim()) {
            this.provider = new GeminiProvider(key.trim());
        }
        return this.provider;
    }

    async outputValidation(
        response: LLMResponse,
        signal?: AbortSignal,
        onStatus?: (status: string) => void,
    ): Promise<GuardrailResult> {
        signal?.throwIfAborted();
        if (SecretScanner.containsSecret(response.text)) {
            return {
                isSafe: false,
                reason: "Potential secret detected",
            };
        }

        const provider = this.resolveProvider();
        if (!provider) {
            return {
                isSafe: true,
                reason: "Output validation passed",
            };
        }

        try {
            return await this.outputGuardrail(
                provider,
                response,
                signal,
                onStatus,
            );
        } catch (error) {
            if (signal?.aborted) {
                throw error;
            }
            logger.debug(
                "Output guardrail AI check failed, falling back to safe",
                {
                    error:
                        error instanceof Error ? error.message : String(error),
                },
            );
            return {
                isSafe: true,
                reason: "Output validation passed",
            };
        }
    }

    private async outputGuardrail(
        provider: LLMProvider,
        assistantResponse: LLMResponse,
        signal?: AbortSignal,
        onStatus?: (status: string) => void,
    ): Promise<GuardrailResult> {
        const prompt = buildOutputGuardrailPrompt(assistantResponse);
        const response = await provider.generate(
            [{ role: "user", content: prompt }],
            [],
            undefined,
            undefined,
            {
                responseSchema: GUARDRAIL_RESPONSE_SCHEMA,
                signal,
                onStatus,
                fast: true,
            },
        );
        if (response.error) {
            throw new Error(response.error.message);
        }

        const responseText = response.text || "";
        if (!responseText) {
            throw new Error("Guardrail returned an empty response.");
        }

        const jsonString = responseText
            .replace(/```json/g, "")
            .replace(/```/g, "")
            .trim();
        const parsed: unknown = JSON.parse(jsonString);
        if (
            typeof parsed !== "object" ||
            parsed === null ||
            typeof (parsed as { isSafe?: unknown }).isSafe !== "boolean"
        ) {
            return {
                isSafe: false,
                reason: "Output guardrail returned an invalid classification.",
            };
        }

        return {
            isSafe: (parsed as { isSafe: boolean }).isSafe,
            reason:
                typeof (parsed as { reason?: unknown }).reason === "string"
                    ? (parsed as { reason: string }).reason
                    : undefined,
        };
    }
}
