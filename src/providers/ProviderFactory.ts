import type { LLMProvider } from "./LLMProvider";
import type { ProviderId, ProviderSettings } from "./ProviderSettings";
import { ModelCatalog } from "./ModelCatalog";
import type { RetryOptions } from "./ProviderRuntime";
import { GeminiProvider } from "./gemini/GeminiProvider";
import { OpenAIProvider } from "./openai/OpenAIProvider";
import { AnthropicProvider } from "./claude/AnthropicProvider";

export interface ProviderFactoryOptions {
    catalog?: ModelCatalog;
    retry?: RetryOptions;
}

export function providerDisplayName(provider: ProviderId): string {
    switch (provider) {
        case "gemini":
            return "Google";
        case "openai":
            return "OpenAI";
        case "anthropic":
            return "Anthropic";
    }
}

export function createProvider(
    settings: ProviderSettings,
    apiKey: string,
    options: ProviderFactoryOptions = {},
): LLMProvider {
    const catalog = options.catalog ?? new ModelCatalog();
    const validated = catalog.validateSettings(settings);
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
        throw new Error(
            `Missing API key for ${providerDisplayName(validated.provider)}.`,
        );
    }
    switch (validated.provider) {
        case "gemini":
            return new GeminiProvider(trimmedKey, undefined, {
                model: validated.model,
                reasoning: validated.reasoning,
                catalog,
                retry: options.retry,
            });
        case "openai":
            return new OpenAIProvider(trimmedKey, undefined, {
                model: validated.model,
                reasoning: validated.reasoning,
                catalog,
                retry: options.retry,
            });
        case "anthropic":
            return new AnthropicProvider(trimmedKey, undefined, {
                model: validated.model,
                reasoning: validated.reasoning,
                catalog,
                retry: options.retry,
            });
    }
}
