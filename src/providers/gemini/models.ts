import type { ModelDefinition } from "../ProviderSettings";
import { DEFAULT_GEMINI_MODEL } from "./GeminiProtocol";

// Active production Gemini API models (reviewed 2026-12-06).
// Deprecated/rerouted models (gemini-4-argon, gemini-2.5-pro, gemini-2.5-flash) are excluded.
export const geminiModels: ModelDefinition[] = [
    {
        provider: "gemini",
        id: DEFAULT_GEMINI_MODEL,
        displayName: "Gemini 3.8 Flash",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["low", "medium", "high"],
            documentedDefault: "medium",
        },
        sources: [
            "https://ai.google.dev/gemini-api/docs/latest-model",
            "https://ai.google.dev/gemini-api/docs/thinking",
            "https://ai.google.dev/gemini-api/docs/function-calling",
        ],
        reviewedAt: "2026-12-06",
    },
    {
        provider: "gemini",
        id: "gemini-4-carbon",
        displayName: "Gemini 4 Carbon",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["low", "medium", "high"],
            documentedDefault: "medium",
        },
        sources: [
            "https://ai.google.dev/gemini-api/docs/models",
            "https://ai.google.dev/gemini-api/docs/thinking",
            "https://ai.google.dev/gemini-api/docs/deprecations",
        ],
        reviewedAt: "2026-12-06",
    },
    {
        provider: "gemini",
        id: "gemini-4-neon",
        displayName: "Gemini 4 Neon",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["low", "medium", "high"],
            documentedDefault: "medium",
        },
        sources: [
            "https://ai.google.dev/gemini-api/docs/models",
            "https://ai.google.dev/gemini-api/docs/thinking",
            "https://ai.google.dev/gemini-api/docs/deprecations",
        ],
        reviewedAt: "2026-12-06",
    },
    {
        provider: "gemini",
        id: "gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["low", "medium", "high"],
            documentedDefault: "medium",
        },
        sources: [
            "https://ai.google.dev/gemini-api/docs/models",
            "https://ai.google.dev/gemini-api/docs/thinking",
        ],
        reviewedAt: "2026-12-06",
    },
    {
        provider: "gemini",
        id: "gemini-3.5-flash-lite",
        displayName: "Gemini 3.5 Flash-Lite",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["low", "medium", "high"],
        },
        sources: [
            "https://ai.google.dev/gemini-api/docs/models",
            "https://ai.google.dev/gemini-api/docs/deprecations",
        ],
        reviewedAt: "2026-12-06",
    },
];
