import type { ModelDefinition } from "../ProviderSettings";

// Active production OpenAI API models (reviewed 2026-12-06).
// Deprecated/shutting-down models (gpt-5*, o3*, o4-mini) are excluded.
export const openAIModels: ModelDefinition[] = [
    {
        provider: "openai",
        id: "gpt-6.2-sol",
        displayName: "GPT-6.2 Sol",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["low", "medium", "high", "xhigh", "max"],
        },
        contextTokens: 1050000,
        maxOutputTokens: 128000,
        sources: [
            "https://developers.openai.com/api/docs/models",
            "https://developers.openai.com/api/docs/guides/reasoning",
        ],
        reviewedAt: "2026-12-06",
    },
    {
        provider: "openai",
        id: "gpt-6.1-terra",
        displayName: "GPT-6.1 Terra",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["none", "low", "medium", "high", "xhigh", "max"],
        },
        contextTokens: 1050000,
        maxOutputTokens: 128000,
        sources: [
            "https://developers.openai.com/api/docs/models",
            "https://developers.openai.com/api/docs/guides/reasoning",
        ],
        reviewedAt: "2026-12-06",
    },
    {
        provider: "openai",
        id: "gpt-6-luna",
        displayName: "GPT-6 Luna",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["none", "low", "medium", "high", "xhigh", "max"],
        },
        contextTokens: 1050000,
        maxOutputTokens: 128000,
        sources: [
            "https://developers.openai.com/api/docs/models",
            "https://developers.openai.com/api/docs/guides/reasoning",
        ],
        reviewedAt: "2026-12-06",
    },
];
