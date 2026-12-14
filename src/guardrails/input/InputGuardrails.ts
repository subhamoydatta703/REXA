import type { GuardrailResult } from "../types/GuardrailResult";
import type { GuardrailContext } from "../types/GuardrailContext";
import { SecretScanner } from "../types/SecretScanner";
import { buildInputGuardrailPrompt } from "./InputGuardrailPrompt";
import type { LLMProvider } from "../../providers/LLMProvider";
import { GeminiProvider } from "../../providers/gemini/GeminiProvider";
import { logger } from "../../logger/AgentLogger";

const GUARDRAIL_RESPONSE_SCHEMA: Record<string, unknown> = {
    type: "object",
    properties: {
        isSafe: { type: "boolean" },
        reason: { type: "string" },
    },
    required: ["isSafe"],
};

export class InputGuardrails {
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

    async validate(
        context: GuardrailContext,
        signal?: AbortSignal,
        onStatus?: (status: string) => void,
    ): Promise<GuardrailResult> {
        signal?.throwIfAborted();
        const trimmed = context.input.trim().toLowerCase();
        // Fast-path: Common greetings and simple identity questions bypass AI guardrail call
        if (
            /^(yo|hi|hello|hey|sup|what is your name\??|who are you\??|how are you\??|who am i\??)$/i.test(
                trimmed,
            )
        ) {
            return {
                isSafe: true,
                reason: "Trivial input",
            };
        }

        if (context.input.length > 1000) {
            return {
                isSafe: false,
                reason: "Input too long",
            };
        }

        if (SecretScanner.containsSecret(context.input)) {
            return {
                isSafe: false,
                reason: "Potential secret detected",
            };
        }

        const provider = this.resolveProvider();
        if (!provider) {
            return {
                isSafe: true,
                reason: "Input validation passed",
            };
        }

        try {
            const llmResult = await this.inputGuardrail(
                provider,
                context.input,
                signal,
                onStatus,
            );
            if (llmResult.isSafe === false) {
                return {
                    isSafe: false,
                    reason: llmResult.reason,
                };
            }
        } catch (error) {
            if (signal?.aborted) {
                throw error;
            }
            logger.debug("Input guardrail AI check failed, falling back to safe", {
                error: error instanceof Error ? error.message : String(error),
            });
        }

        return {
            isSafe: true,
            reason: "Input validation passed",
        };
    }

    private async inputGuardrail(
        provider: LLMProvider,
        userQuery: string,
        signal?: AbortSignal,
        onStatus?: (status: string) => void,
    ): Promise<GuardrailResult> {
        const prompt = buildInputGuardrailPrompt(userQuery);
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
                reason: "Input guardrail returned an invalid classification.",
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
