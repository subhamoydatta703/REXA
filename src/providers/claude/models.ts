import type { ModelDefinition } from "../ProviderSettings";

// Active production Anthropic Claude API models (reviewed 2026-12-06).
// Retired/deprecated models (claude-3-opus, claude-sonnet-4, claude-opus-4,
// claude-sonnet-4-5, claude-opus-4-5) are excluded.
export const claudeModels: ModelDefinition[] = [
    {
        provider: "anthropic",
        id: "claude-sonnet-5-5",
        displayName: "Claude Sonnet 5.5",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["low", "medium", "high", "xhigh", "max"],
            documentedDefault: "high",
        },
        contextTokens: 1000000,
        maxOutputTokens: 128000,
        sources: [
            "https://platform.claude.com/docs/en/about-claude/models/overview",
            "https://platform.claude.com/docs/en/build-with-claude/effort",
        ],
        reviewedAt: "2026-12-06",
    },
    {
        provider: "anthropic",
        id: "claude-opus-5-5",
        displayName: "Claude Opus 5.5",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["low", "medium", "high", "xhigh", "max"],
            documentedDefault: "medium",
        },
        contextTokens: 1000000,
        maxOutputTokens: 128000,
        sources: [
            "https://platform.claude.com/docs/en/about-claude/models/overview",
            "https://platform.claude.com/docs/en/build-with-claude/effort",
        ],
        reviewedAt: "2026-12-06",
    },
    {
        provider: "anthropic",
        id: "claude-haiku-5-5",
        displayName: "Claude Haiku 5.5",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["low", "medium", "high", "xhigh", "max"],
            documentedDefault: "medium",
        },
        contextTokens: 1000000,
        maxOutputTokens: 128000,
        sources: [
            "https://platform.claude.com/docs/en/about-claude/models/overview",
            "https://platform.claude.com/docs/en/build-with-claude/effort",
        ],
        reviewedAt: "2026-12-06",
    },
    {
        provider: "anthropic",
        id: "claude-fable-5-2",
        displayName: "Claude Fable 5.2",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["low", "medium", "high", "xhigh", "max"],
        },
        sources: [
            "https://platform.claude.com/docs/en/about-claude/models/overview",
            "https://platform.claude.com/docs/en/build-with-claude/effort",
        ],
        reviewedAt: "2026-12-06",
    },
    {
        provider: "anthropic",
        id: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
        tools: true,
        streaming: true,
        reasoning: {
            kind: "levels",
            levels: ["low", "medium", "high", "max"],
            documentedDefault: "high",
        },
        sources: [
            "https://platform.claude.com/docs/en/models/sonnet-4-6/overview",
            "https://platform.claude.com/docs/en/build-with-claude/effort",
        ],
        reviewedAt: "2026-12-06",
    },
];
