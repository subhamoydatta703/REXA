import { expect, mock, test } from "bun:test";
import { appendFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import packageJson from "../../package.json";
import { DebuggingAgent } from "../../src/agent/DebuggingAgent";
import { verificationReport } from "../../src/verification/VerificationResults";
import { tmpdir } from "node:os";
import path from "node:path";
import { GenerateContentResponse, type Part } from "@google/genai";
import {
    assistantMessage,
    messageSchema,
    toolResultMessage,
    type Message,
} from "../../src/agent/Message";
import { Agent } from "../../src/agent/Agent";
import { ToolRegistry } from "../../src/tools/ToolRegistry";
import { z } from "zod";
import {
    prepareMessagesForSelection,
    recoverInterruptedMessages,
} from "../../src/sessions/SessionRecovery";
import { ContextManager } from "../../src/sessions/ContextManager";
import { SessionStore } from "../../src/sessions/SessionStore";
import { GeminiProvider } from "../../src/providers/gemini/GeminiProvider";
import { OpenAIProvider } from "../../src/providers/openai/OpenAIProvider";
import { openAIInputItems } from "../../src/providers/openai/OpenAIProtocol";
import { AnthropicProvider } from "../../src/providers/claude/AnthropicProvider";
import { anthropicMessages } from "../../src/providers/claude/AnthropicProtocol";
import { createProvider } from "../../src/providers/ProviderFactory";
import { ProviderManager } from "../../src/providers/ProviderManager";
import type { LLMProvider } from "../../src/providers/LLMProvider";
import { Supervisor } from "../../src/orchestration/Supervisor";
import { Orchestrator } from "../../src/orchestration/Orchestrator";
import { InputGuardrails } from "../../src/guardrails/input/InputGuardrails";
import { OutputGuardrails } from "../../src/guardrails/output/OutputGuardrails";
import { ResearchAgent } from "../../src/agent/ResearchAgent";
import { toAgentFriendlyError } from "../../src/utils/ErrorTranslator";
import {
    ProviderCommands,
    resolveStartupSelection,
    formatActiveProviderLine,
} from "../../src/cli/ProviderCommands";
import { LocalCommands } from "../../src/cli/LocalCommands";
import { AgentUI } from "../../src/cli/AgentUI";
import { ThinkingLevel } from "@google/genai";
import {
    DEFAULT_GEMINI_MODEL,
    geminiContents,
    geminiResponse,
    migrateLegacyMessages,
} from "../../src/providers/gemini/GeminiProtocol";
import { ModelCatalog } from "../../src/providers/ModelCatalog";
import type { ModelDefinition } from "../../src/providers/ProviderSettings";

const repeatedCalls: Part[] = [
    {
        thoughtSignature: "opaque-signature",
        functionCall: {
            id: "first",
            name: "read_file",
            args: { path: "a.ts" },
        },
    },
    {
        functionCall: {
            id: "second",
            name: "read_file",
            args: { path: "b.ts" },
        },
    },
];

test("Gemini preserves signed parts and pairs repeated names by ID, even out of order", () => {
    const original = structuredClone(repeatedCalls);
    const response = geminiResponse(
        repeatedCalls,
        "Reading files",
        DEFAULT_GEMINI_MODEL,
    );
    const first = response.toolcalls![0]!;
    const second = response.toolcalls![1]!;
    const messages = [
        assistantMessage(response),
        toolResultMessage(second, { result: "file b" }),
        toolResultMessage(first, { result: "file a" }),
    ];
    const contents = geminiContents(messages, DEFAULT_GEMINI_MODEL);
    expect(contents[0]?.parts).toEqual(original);
    expect(contents[1]?.parts?.[0]?.functionResponse).toEqual({
        id: "second",
        name: "read_file",
        response: { result: "file b" },
    });
    expect(contents[2]?.parts?.[0]?.functionResponse?.id).toBe("first");
    expect(repeatedCalls).toEqual(original);
    expect(messages[0]).not.toHaveProperty("parts");
});

test("calls without native IDs get unique internal IDs without changing signed wire parts", () => {
    const parts: Part[] = [
        {
            thoughtSignature: "signature",
            functionCall: { name: "read_file", args: {} },
        },
        { functionCall: { name: "read_file", args: {} } },
    ];
    const response = geminiResponse(parts, "", DEFAULT_GEMINI_MODEL);
    expect(new Set(response.toolcalls?.map((call) => call.id)).size).toBe(2);
    const contents = geminiContents(
        [
            assistantMessage(response),
            ...response.toolcalls!.map((call) =>
                toolResultMessage(call, { result: "ok" }),
            ),
        ],
        DEFAULT_GEMINI_MODEL,
    );
    expect(contents[0]?.parts).toEqual(parts);
    expect(contents[1]?.parts?.[0]?.functionResponse).not.toHaveProperty("id");
});

test("shared schema and Gemini translation reject ambiguous or incompatible conversations", () => {
    const response = geminiResponse(repeatedCalls, "", DEFAULT_GEMINI_MODEL);
    const turn = assistantMessage(response);
    expect(() =>
        geminiResponse(
            [repeatedCalls[0]!, repeatedCalls[0]!],
            "",
            DEFAULT_GEMINI_MODEL,
        ),
    ).toThrow("unique");
    expect(() =>
        messageSchema.parse({ role: "user", toolCalls: response.toolcalls }),
    ).toThrow();
    expect(() =>
        geminiResponse(
            [{ functionCall: { name: "read_file", willContinue: true } }],
            "",
            DEFAULT_GEMINI_MODEL,
        ),
    ).toThrow("Incomplete");
    expect(() => geminiContents([turn], DEFAULT_GEMINI_MODEL)).toThrow(
        "unanswered",
    );
    expect(() =>
        geminiContents(
            [turn, { role: "user", content: "continue" }],
            DEFAULT_GEMINI_MODEL,
        ),
    ).toThrow("followed");
    expect(() =>
        geminiContents(
            [
                {
                    role: "model",
                    native: { provider: "openai", model: "gpt-5", data: [] },
                },
            ],
            DEFAULT_GEMINI_MODEL,
        ),
    ).toThrow("Incompatible");
    expect(() => geminiContents([turn], "another-model")).toThrow(
        "Incompatible",
    );
    const changed = structuredClone(turn);
    changed.toolCalls![0]!.params = { path: "wrong.ts" };
    expect(() => geminiContents([changed], DEFAULT_GEMINI_MODEL)).toThrow(
        "identity",
    );
});

test("recovery closes only the missing call ID and rejects mismatched results", () => {
    const response = geminiResponse(repeatedCalls, "", DEFAULT_GEMINI_MODEL);
    const messages = [
        assistantMessage(response),
        toolResultMessage(response.toolcalls![1]!, { result: "b" }),
    ];
    const recovered = recoverInterruptedMessages(messages);
    expect(recovered[2]?.toolResults?.[0]?.callId).toBe("first");
    expect(JSON.stringify(recovered[2])).toContain("outcome unknown");
    expect(recoverInterruptedMessages(recovered)).toEqual(recovered);
    const incorrect = structuredClone(messages);
    incorrect[1]!.toolResults![0]!.name = "different_tool";
    expect(() => recoverInterruptedMessages(incorrect)).toThrow("identity");
    expect(() =>
        recoverInterruptedMessages([...messages, messages[1]!]),
    ).toThrow("duplicate");
});

test("old session snapshots load in memory without losing signatures or rewriting history", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rexa-protocol-"));
    try {
        const store = new SessionStore(root, path.join(root, "sessions"));
        const session = await store.create();
        const filename = path.join(store.directory, `${session.id}.jsonl`);
        const legacy = {
            ...session,
            messages: [
                { role: "model", parts: repeatedCalls },
                {
                    role: "tool",
                    parts: [
                        {
                            functionResponse: {
                                id: "second",
                                name: "read_file",
                                response: { result: "b" },
                            },
                        },
                    ],
                },
            ],
        };
        await appendFile(filename, JSON.stringify(legacy) + "\n");
        const originalBytes = await readFile(filename, "utf8");
        const loaded = await store.load(session.id);
        expect(loaded.messages[0]?.native?.data[0]?.thoughtSignature).toBe(
            "opaque-signature",
        );
        expect(loaded.messages[1]?.toolResults?.[0]?.callId).toBe("second");
        expect(await readFile(filename, "utf8")).toBe(originalBytes);
        loaded.messages = recoverInterruptedMessages(loaded.messages);
        await store.save(loaded);
        const restarted = await store.load(session.id);
        expect(restarted.messages).toEqual(loaded.messages);
        expect(
            (await readFile(filename, "utf8")).startsWith(originalBytes),
        ).toBe(true);
        expect(
            geminiContents(restarted.messages, DEFAULT_GEMINI_MODEL)[0]?.parts,
        ).toEqual(repeatedCalls);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("legacy calls without IDs migrate deterministically and never infer a root cause", () => {
    const legacy = [
        {
            role: "model",
            parts: [
                { functionCall: { name: "read_file", args: {} } },
                { functionCall: { name: "read_file", args: {} } },
            ],
        },
        {
            role: "tool",
            parts: [
                {
                    functionResponse: {
                        name: "read_file",
                        response: { result: "a" },
                    },
                },
            ],
        },
    ];
    const migrated = migrateLegacyMessages(legacy);
    expect(migrateLegacyMessages(legacy)).toEqual(migrated);
    expect(
        recoverInterruptedMessages(migrated)[2]?.toolResults?.[0]?.callId,
    ).toBe("legacy-0-1");
    expect(() =>
        migrateLegacyMessages([
            {
                role: "tool",
                parts: [{ functionResponse: { name: "missing" } }],
            },
        ]),
    ).toThrow("matching");
});

test("actual Gemini adapter translates streamed chunks once and forwards cancellation", async () => {
    const signal = new AbortController().signal;
    const tokens: string[] = [];
    const generateContentStream = mock(async (request) => {
        expect(request.model).toBe(DEFAULT_GEMINI_MODEL);
        expect(request.config.abortSignal).toBe(signal);
        expect(request.contents).toEqual([
            { role: "user", parts: [{ text: "inspect" }] },
        ]);
        return (async function* () {
            const text = new GenerateContentResponse();
            text.candidates = [{ content: { parts: [{ text: "Looking" }] } }];
            yield text;
            const tools = new GenerateContentResponse();
            tools.candidates = [{ content: { parts: repeatedCalls } }];
            yield tools;
        })();
    });
    const provider = new GeminiProvider("fixture", {
        models: { generateContentStream },
    });
    const response = await provider.generate(
        [{ role: "user", content: "inspect" }],
        [],
        undefined,
        undefined,
        {
            signal,
            onToken: (token) => tokens.push(token),
        },
    );
    expect(response.error).toBeUndefined();
    expect(response.text).toBe("Looking");
    expect(response.toolcalls?.map((call) => call.id)).toEqual([
        "first",
        "second",
    ]);
    expect(response.native?.data).toHaveLength(3);
    expect(tokens).toEqual(["Looking"]);
});

test("main agent returns distinct results for repeated tools through the shared protocol", async () => {
    const registry = new ToolRegistry();
    registry.registerTool({
        name: "read_file",
        effect: "read",
        description: "fixture",
        parameters: z.object({ path: z.string() }),
        execute: async ({ path }) => path,
    });
    let requests = 0;
    const agent = new Agent(
        {
            generate: async (messages) => {
                requests++;
                if (requests === 1) {
                    return geminiResponse(
                        repeatedCalls,
                        "",
                        DEFAULT_GEMINI_MODEL,
                    );
                }
                const results = messages.flatMap(
                    (message) => message.toolResults ?? [],
                );
                expect(
                    results.map((result) => [
                        result.callId,
                        result.output.result,
                    ]),
                ).toEqual([
                    ["first", "a.ts"],
                    ["second", "b.ts"],
                ]);
                expect(
                    geminiContents(messages, DEFAULT_GEMINI_MODEL).length,
                ).toBe(4);
                return { role: "assistant", text: "Inspected both" };
            },
        },
        registry,
        3,
        "REXA",
        { stop: async () => {} },
    );
    Object.assign(agent, {
        inputGuardrails: { validate: async () => ({ isSafe: true }) },
        outputGuardrails: { outputValidation: async () => ({ isSafe: true }) },
    });
    expect((await agent.run("inspect files", "plan")).text).toBe(
        "Inspected both",
    );
});

test("catalog validates provider/model/effort combinations without claiming adapter availability", () => {
    const catalog = new ModelCatalog();
    expect(catalog.list("gemini").map((model) => model.id)).toEqual([
        DEFAULT_GEMINI_MODEL,
        "gemini-4-carbon",
        "gemini-4-neon",
        "gemini-4-hydrogen",
        "gemini-3.5-flash-lite",
    ]);
    expect(catalog.list("openai").map((model) => model.id)).toEqual([
        "gpt-6.2-sol",
        "gpt-6.1-terra",
        "gpt-6-luna",
    ]);
    expect(catalog.list("anthropic").map((model) => model.id)).toEqual([
        "claude-sonnet-5-5",
        "claude-opus-5-5",
        "claude-haiku-5-5",
        "claude-fable-5-2",
        "claude-sonnet-4-6",
    ]);
    expect(
        catalog.validateSettings({
            provider: "gemini",
            model: DEFAULT_GEMINI_MODEL,
        }).reasoning,
    ).toBe("default");
    expect(
        catalog.validateSettings({
            provider: "openai",
            model: "gpt-6.2-sol",
            reasoning: "xhigh",
        }).reasoning,
    ).toBe("xhigh");
    expect(
        catalog.validateSettings({
            provider: "anthropic",
            model: "claude-sonnet-5-5",
            reasoning: "max",
        }).reasoning,
    ).toBe("max");
    for (const input of [
        {
            provider: "gemini",
            model: DEFAULT_GEMINI_MODEL,
            reasoning: "minimal",
        },
        { provider: "openai", model: "gpt-6.2-sol", reasoning: "none" },
        { provider: "openai", model: "gpt-5", reasoning: "high" },
        { provider: "openai", model: DEFAULT_GEMINI_MODEL },
        { provider: "unknown", model: "anything" },
        { provider: "gemini", model: "made-up-model" },
    ]) {
        expect(() => catalog.validateSettings(input)).toThrow();
    }
    const copy = catalog.list("gemini");
    copy[0]!.reasoning.levels.length = 0;
    expect(catalog.list("gemini")[0]?.reasoning.levels).toEqual([
        "low",
        "medium",
        "high",
    ]);
});

test("fixed reasoning and incomplete coding capabilities cannot expose invalid options", () => {
    const model: ModelDefinition = {
        provider: "gemini",
        id: "fixture-fixed",
        displayName: "Fixture",
        tools: true,
        streaming: true,
        reasoning: { kind: "fixed", levels: [] },
        sources: ["https://example.com/fixture"],
        reviewedAt: "2026-10-13",
    };
    const catalog = new ModelCatalog([model]);
    expect(
        catalog.validateSettings({ provider: "gemini", model: model.id })
            .reasoning,
    ).toBe("default");
    expect(() =>
        catalog.validateSettings({
            provider: "gemini",
            model: model.id,
            reasoning: "high",
        }),
    ).toThrow();
    expect(() => new ModelCatalog([model, model])).toThrow("Duplicate");
    expect(
        () =>
            new ModelCatalog([
                { ...model, reasoning: { kind: "fixed", levels: ["high"] } },
            ]),
    ).toThrow();
    expect(() =>
        new ModelCatalog([{ ...model, tools: false }]).validateSettings({
            provider: "gemini",
            model: model.id,
        }),
    ).toThrow("capabilities");
});

test("discovery filters unknown IDs, caches visibility, expires and refreshes without inventing capabilities", async () => {
    let now = 0;
    const catalog = new ModelCatalog(undefined, () => now);
    const discover = mock(async () => [
        DEFAULT_GEMINI_MODEL,
        "unknown-future-model",
        "gpt-5",
    ]);
    const first = await catalog.discover("gemini", discover);
    expect(first.models.map((model) => model.id)).toEqual([
        DEFAULT_GEMINI_MODEL,
    ]);
    expect(first.source).toBe("discovery");
    expect((await catalog.discover("gemini", discover)).source).toBe("cache");
    expect(discover).toHaveBeenCalledTimes(1);
    now = 16 * 60 * 1000;
    await catalog.discover("gemini", discover);
    expect(discover).toHaveBeenCalledTimes(2);
    expect(
        (await catalog.discover("gemini", async () => [], { refresh: true }))
            .models,
    ).toEqual([]);
});

test("discovery failure uses verified fallback and cancellation never becomes fallback", async () => {
    const catalog = new ModelCatalog();
    const fail = async (): Promise<string[]> => {
        throw new Error("offline");
    };
    const fallback = await catalog.discover("openai", fail);
    expect(fallback.source).toBe("catalog");
    expect(fallback.warning).toContain("not confirmed");
    await catalog.discover("openai", async () => ["gpt-6.2-sol"]);
    expect(
        (await catalog.discover("openai", fail, { refresh: true })).source,
    ).toBe("cache");
    const cancelled = new AbortController();
    await expect(
        catalog.discover(
            "gemini",
            async (signal) => {
                cancelled.abort(new Error("user cancelled"));
                expect(signal.aborted).toBe(true);
                return new Promise<string[]>(() => {});
            },
            { signal: cancelled.signal },
        ),
    ).rejects.toThrow("user cancelled");
    const oversized = await catalog.discover("anthropic", async () =>
        Array.from({ length: 501 }, (_, index) => `model-${index}`),
    );
    expect(oversized.source).toBe("catalog");
});

const readTool = {
    name: "read_file",
    effect: "read" as const,
    description: "Read a file",
    parameters: z.object({ path: z.string() }),
    execute: async () => ({ content: "" }),
};

test("Phase 3 GeminiProvider applies validated reasoning, structured output, bounded retries, and model discovery", async () => {
    const requests: unknown[] = [];
    let attempts = 0;
    const provider = new GeminiProvider(
        "test-key",
        {
            models: {
                generateContentStream: (async (request: unknown) => {
                    requests.push(request);
                    attempts++;
                    if (attempts === 1) {
                        const transient = Object.assign(
                            new Error("Service unavailable"),
                            { status: 503 },
                        );
                        throw transient;
                    }
                    return (async function* () {
                        yield {
                            text: '{"route":"CODE_ONLY"}',
                            candidates: [
                                {
                                    content: {
                                        parts: [{ text: '{"route":"CODE_ONLY"}' }],
                                    },
                                },
                            ],
                        };
                    })();
                }) as never,
                list: async () => [
                    { name: `models/${DEFAULT_GEMINI_MODEL}` },
                    { name: "models/unknown-model" },
                ],
            },
        },
        {
            model: DEFAULT_GEMINI_MODEL,
            reasoning: "high",
            retry: { baseDelayMs: 1, maxDelayMs: 5 },
        },
    );

    const streamed: string[] = [];
    const schema = {
        type: "object",
        properties: { route: { type: "string" } },
    };
    const response = await provider.generate(
        [{ role: "user", content: "classify" }],
        [],
        "Be concise",
        undefined,
        {
            onToken: (token) => streamed.push(token),
            responseSchema: schema,
        },
    );
    expect(attempts).toBe(2);
    expect(response.error).toBeUndefined();
    expect(response.text).toBe('{"route":"CODE_ONLY"}');
    expect(streamed).toEqual(['{"route":"CODE_ONLY"}']);
    const sent = requests[0] as {
        model: string;
        config: {
            thinkingConfig?: { thinkingLevel?: ThinkingLevel };
            responseMimeType?: string;
            responseJsonSchema?: unknown;
        };
    };
    expect(sent.model).toBe(DEFAULT_GEMINI_MODEL);
    expect(sent.config.thinkingConfig?.thinkingLevel).toBe(ThinkingLevel.HIGH);
    expect(sent.config.responseMimeType).toBe("application/json");
    expect(sent.config.responseJsonSchema).toEqual(schema);

    const catalog = new ModelCatalog();
    const listed = await catalog.discover("gemini", (signal) =>
        provider.listModels(signal),
    );
    expect(listed.source).toBe("discovery");
    expect(listed.models.map((m) => m.id)).toEqual([DEFAULT_GEMINI_MODEL]);

    // Invalid reasoning level rejected at construction
    expect(
        () =>
            new GeminiProvider("test-key", undefined, {
                model: DEFAULT_GEMINI_MODEL,
                reasoning: "max",
            }),
    ).toThrow("reasoning");
});

test("Phase 3 OpenAIProvider streams text, assembles fragmented repeated tool calls, preserves native items, and discovers models", async () => {
    const capturedRequests: Record<string, unknown>[] = [];
    const provider = new OpenAIProvider(
        "test-openai-key",
        {
            responses: {
                create: async (body) => {
                    capturedRequests.push(body);
                    if (capturedRequests.length === 1) {
                        return (async function* () {
                            yield {
                                type: "response.output_item.added",
                                output_index: 0,
                                item: {
                                    id: "fc_1",
                                    type: "function_call",
                                    call_id: "call_a",
                                    name: "read_file",
                                    arguments: "",
                                },
                            };
                            yield {
                                type: "response.function_call_arguments.delta",
                                item_id: "fc_1",
                                delta: '{"path":',
                            };
                            yield {
                                type: "response.function_call_arguments.delta",
                                item_id: "fc_1",
                                delta: '"a.ts"}',
                            };
                            yield {
                                type: "response.function_call_arguments.done",
                                item_id: "fc_1",
                                arguments: '{"path":"a.ts"}',
                            };
                            yield {
                                type: "response.output_item.added",
                                output_index: 1,
                                item: {
                                    id: "fc_2",
                                    type: "function_call",
                                    call_id: "call_b",
                                    name: "read_file",
                                    arguments: "",
                                },
                            };
                            yield {
                                type: "response.function_call_arguments.delta",
                                item_id: "fc_2",
                                delta: '{"path":"b.ts"}',
                            };
                            yield {
                                type: "response.function_call_arguments.done",
                                item_id: "fc_2",
                                arguments: '{"path":"b.ts"}',
                            };
                            yield {
                                type: "response.completed",
                                response: {
                                    output: [
                                        {
                                            type: "reasoning",
                                            id: "rs_1",
                                            summary: [],
                                        },
                                        {
                                            type: "function_call",
                                            id: "fc_1",
                                            call_id: "call_a",
                                            name: "read_file",
                                            arguments: '{"path":"a.ts"}',
                                        },
                                        {
                                            type: "function_call",
                                            id: "fc_2",
                                            call_id: "call_b",
                                            name: "read_file",
                                            arguments: '{"path":"b.ts"}',
                                        },
                                    ],
                                },
                            };
                        })();
                    }
                    return (async function* () {
                        yield {
                            type: "response.output_text.delta",
                            delta: "Both files ",
                        };
                        yield {
                            type: "response.output_text.delta",
                            delta: "checked.",
                        };
                        yield {
                            type: "response.completed",
                            response: { output: [] },
                        };
                    })();
                },
            },
            models: {
                list: async () => ({
                    data: [{ id: "gpt-6.2-sol" }, { id: "unknown-openai-model" }],
                }),
            },
        },
        { model: "gpt-6.2-sol", reasoning: "high" },
    );

    const first = await provider.generate(
        [{ role: "user", content: "Read a.ts and b.ts" }],
        [readTool],
        "System prompt",
    );
    expect(first.error).toBeUndefined();
    expect(first.toolcalls).toEqual([
        { id: "call_a", name: "read_file", params: { path: "a.ts" } },
        { id: "call_b", name: "read_file", params: { path: "b.ts" } },
    ]);
    expect(first.native?.provider).toBe("openai");
    expect(first.native?.model).toBe("gpt-6.2-sol");
    expect(capturedRequests[0]?.reasoning).toEqual({ effort: "high" });
    expect(capturedRequests[0]?.instructions).toBe("System prompt");

    const tokens: string[] = [];
    const second = await provider.generate(
        [
            { role: "user", content: "Read a.ts and b.ts" },
            assistantMessage(first),
            toolResultMessage(first.toolcalls![0]!, { content: "A" }),
            toolResultMessage(first.toolcalls![1]!, { content: "B" }),
        ],
        [readTool],
        "System prompt",
        undefined,
        { onToken: (token) => tokens.push(token) },
    );
    expect(second.text).toBe("Both files checked.");
    expect(tokens).toEqual(["Both files ", "checked."]);

    // Incompatible native metadata rejected
    expect(() =>
        openAIInputItems(
            [
                {
                    role: "model",
                    native: { provider: "gemini", model: DEFAULT_GEMINI_MODEL, data: [] },
                },
            ],
            "gpt-6.2-sol",
        ),
    ).toThrow("Incompatible");

    const catalog = new ModelCatalog();
    const listed = await catalog.discover("openai", (signal) =>
        provider.listModels(signal),
    );
    expect(listed.models.map((m) => m.id)).toEqual(["gpt-6.2-sol"]);
});

test("Phase 3 OpenAIProvider rejects malformed tool arguments, normalizes errors, retries transiently, and propagates cancellation", async () => {
    const malformed = new OpenAIProvider("test-key", {
        responses: {
            create: async () =>
                (async function* () {
                    yield {
                        type: "response.output_item.added",
                        item: {
                            id: "fc_bad",
                            type: "function_call",
                            call_id: "call_bad",
                            name: "read_file",
                            arguments: "",
                        },
                    };
                    yield {
                        type: "response.function_call_arguments.delta",
                        item_id: "fc_bad",
                        delta: "{broken-json",
                    };
                    yield {
                        type: "response.function_call_arguments.done",
                        item_id: "fc_bad",
                    };
                })(),
        },
    });
    const badRes = await malformed.generate([{ role: "user", content: "hi" }]);
    expect(badRes.error?.type).toBe("MALFORMED_RESPONSE");

    let rateAttempts = 0;
    const retried = new OpenAIProvider(
        "test-key",
        {
            responses: {
                create: async () => {
                    rateAttempts++;
                    if (rateAttempts === 1) {
                        throw Object.assign(new Error("Rate limit"), {
                            status: 429,
                            headers: { "retry-after": "0" },
                        });
                    }
                    return (async function* () {
                        yield {
                            type: "response.output_text.delta",
                            delta: "recovered",
                        };
                    })();
                },
            },
        },
        { retry: { baseDelayMs: 1, maxDelayMs: 5 } },
    );
    const okRes = await retried.generate([{ role: "user", content: "hi" }]);
    expect(rateAttempts).toBe(2);
    expect(okRes.text).toBe("recovered");

    const authFailed = new OpenAIProvider("test-key", {
        responses: {
            create: async () => {
                throw Object.assign(new Error("Invalid API key"), {
                    status: 401,
                });
            },
        },
    });
    const authRes = await authFailed.generate([
        { role: "user", content: "hi" },
    ]);
    expect(authRes.error?.type).toBe("AUTHENTICATION_ERROR");

    const controller = new AbortController();
    const slow = new OpenAIProvider(
        "test-key",
        {
            responses: {
                create: async () => {
                    controller.abort(new Error("cancelled by user"));
                    throw Object.assign(new Error("Transient 503"), {
                        status: 503,
                    });
                },
            },
        },
        { retry: { baseDelayMs: 1000 } },
    );
    await expect(
        slow.generate(
            [{ role: "user", content: "hi" }],
            [],
            undefined,
            undefined,
            { signal: controller.signal },
        ),
    ).rejects.toThrow("cancelled");
});

test("Phase 3 AnthropicProvider streams text, assembles fragmented tool_use blocks, preserves thinking signatures, and discovers models", async () => {
    const capturedRequests: Record<string, unknown>[] = [];
    const provider = new AnthropicProvider(
        "test-anthropic-key",
        {
            messages: {
                create: async (body) => {
                    capturedRequests.push(body);
                    if (capturedRequests.length === 1) {
                        return (async function* () {
                            yield {
                                type: "content_block_start",
                                index: 0,
                                content_block: {
                                    type: "thinking",
                                    thinking: "",
                                    signature: "",
                                },
                            };
                            yield {
                                type: "content_block_delta",
                                index: 0,
                                delta: {
                                    type: "thinking_delta",
                                    thinking: "Need both files.",
                                },
                            };
                            yield {
                                type: "content_block_delta",
                                index: 0,
                                delta: {
                                    type: "signature_delta",
                                    signature: "claude-sig-xyz",
                                },
                            };
                            yield { type: "content_block_stop", index: 0 };
                            yield {
                                type: "content_block_start",
                                index: 1,
                                content_block: {
                                    type: "tool_use",
                                    id: "toolu_1",
                                    name: "read_file",
                                    input: {},
                                },
                            };
                            yield {
                                type: "content_block_delta",
                                index: 1,
                                delta: {
                                    type: "input_json_delta",
                                    partial_json: '{"path":"one',
                                },
                            };
                            yield {
                                type: "content_block_delta",
                                index: 1,
                                delta: {
                                    type: "input_json_delta",
                                    partial_json: '.ts"}',
                                },
                            };
                            yield { type: "content_block_stop", index: 1 };
                            yield {
                                type: "content_block_start",
                                index: 2,
                                content_block: {
                                    type: "tool_use",
                                    id: "toolu_2",
                                    name: "read_file",
                                    input: {},
                                },
                            };
                            yield {
                                type: "content_block_delta",
                                index: 2,
                                delta: {
                                    type: "input_json_delta",
                                    partial_json: '{"path":"two.ts"}',
                                },
                            };
                            yield { type: "content_block_stop", index: 2 };
                        })();
                    }
                    return (async function* () {
                        yield {
                            type: "content_block_start",
                            index: 0,
                            content_block: { type: "text", text: "" },
                        };
                        yield {
                            type: "content_block_delta",
                            index: 0,
                            delta: { type: "text_delta", text: "Done." },
                        };
                        yield { type: "content_block_stop", index: 0 };
                    })();
                },
            },
            models: {
                list: async () => ({
                    data: [
                        { id: "claude-sonnet-4-6" },
                        { id: "unknown-claude-model" },
                    ],
                }),
            },
        },
        { model: "claude-sonnet-4-6", reasoning: "max" },
    );

    const first = await provider.generate(
        [{ role: "user", content: "Read one.ts and two.ts" }],
        [readTool],
        "Be direct",
    );
    expect(first.error).toBeUndefined();
    expect(first.toolcalls).toEqual([
        { id: "toolu_1", name: "read_file", params: { path: "one.ts" } },
        { id: "toolu_2", name: "read_file", params: { path: "two.ts" } },
    ]);
    expect(first.native?.provider).toBe("anthropic");
    expect(first.native?.data[0]).toEqual({
        type: "thinking",
        thinking: "Need both files.",
        signature: "claude-sig-xyz",
    });
    expect(capturedRequests[0]?.output_config).toEqual({ effort: "max" });

    // Consecutive tool result turns merge into one alternating user turn
    const tokens: string[] = [];
    const second = await provider.generate(
        [
            { role: "user", content: "Read one.ts and two.ts" },
            assistantMessage(first),
            toolResultMessage(first.toolcalls![0]!, { content: "1" }),
            toolResultMessage(first.toolcalls![1]!, { content: "2" }),
        ],
        [readTool],
        "Be direct",
        undefined,
        { onToken: (token) => tokens.push(token) },
    );
    expect(second.text).toBe("Done.");
    expect(tokens).toEqual(["Done."]);
    const sentMessages = capturedRequests[1]?.messages as {
        role: string;
        content: unknown[];
    }[];
    expect(sentMessages.map((m) => m.role)).toEqual([
        "user",
        "assistant",
        "user",
    ]);
    expect(sentMessages[2]?.content).toHaveLength(2);

    // Incompatible native metadata rejected
    expect(() =>
        anthropicMessages(
            [
                {
                    role: "model",
                    native: { provider: "openai", model: "gpt-5", data: [] },
                },
            ],
            "claude-sonnet-4-6",
        ),
    ).toThrow("Incompatible");

    const catalog = new ModelCatalog();
    const listed = await catalog.discover("anthropic", (signal) =>
        provider.listModels(signal),
    );
    expect(listed.models.map((m) => m.id)).toEqual(["claude-sonnet-4-6"]);
});

test("Phase 3 AnthropicProvider rejects malformed JSON, retries transient 529, and propagates cancellation", async () => {
    const malformed = new AnthropicProvider("test-key", {
        messages: {
            create: async () =>
                (async function* () {
                    yield {
                        type: "content_block_start",
                        index: 0,
                        content_block: {
                            type: "tool_use",
                            id: "toolu_bad",
                            name: "read_file",
                        },
                    };
                    yield {
                        type: "content_block_delta",
                        index: 0,
                        delta: {
                            type: "input_json_delta",
                            partial_json: "{invalid",
                        },
                    };
                    yield { type: "content_block_stop", index: 0 };
                })(),
        },
    });
    const badRes = await malformed.generate([{ role: "user", content: "hi" }]);
    expect(badRes.error?.type).toBe("MALFORMED_RESPONSE");

    let overloadedAttempts = 0;
    const retried = new AnthropicProvider(
        "test-key",
        {
            messages: {
                create: async () => {
                    overloadedAttempts++;
                    if (overloadedAttempts === 1) {
                        throw Object.assign(new Error("Overloaded"), {
                            status: 529,
                        });
                    }
                    return (async function* () {
                        yield {
                            type: "content_block_start",
                            index: 0,
                            content_block: { type: "text", text: "" },
                        };
                        yield {
                            type: "content_block_delta",
                            index: 0,
                            delta: { type: "text_delta", text: "ok" },
                        };
                        yield { type: "content_block_stop", index: 0 };
                    })();
                },
            },
        },
        { retry: { baseDelayMs: 1, maxDelayMs: 5 } },
    );
    const okRes = await retried.generate([{ role: "user", content: "hi" }]);
    expect(overloadedAttempts).toBe(2);
    expect(okRes.text).toBe("ok");

    const controller = new AbortController();
    controller.abort(new Error("stop now"));
    await expect(
        retried.generate(
            [{ role: "user", content: "hi" }],
            [],
            undefined,
            undefined,
            { signal: controller.signal },
        ),
    ).rejects.toThrow("stop now");
});

test("Phase 4 ProviderFactory and ProviderManager lock task snapshots and validate switches", async () => {
    expect(() =>
        createProvider(
            { provider: "openai", model: "gpt-6.2-sol", reasoning: "high" },
            "   ",
        ),
    ).toThrow("Missing API key");
    expect(
        createProvider(
            { provider: "openai", model: "gpt-6.2-sol", reasoning: "high" },
            "test-openai",
        ),
    ).toBeInstanceOf(OpenAIProvider);
    expect(
        createProvider(
            {
                provider: "anthropic",
                model: "claude-sonnet-5-5",
                reasoning: "max",
            },
            "test-anthropic",
        ),
    ).toBeInstanceOf(AnthropicProvider);

    const calls: string[] = [];
    const manager = await ProviderManager.create(
        { provider: "openai", model: "gpt-6.2-sol", reasoning: "high" },
        {
            getApiKey: async (provider) =>
                provider === "openai"
                    ? "k-openai"
                    : provider === "anthropic"
                      ? "k-anthropic"
                      : null,
            createAdapter: (settings) => ({
                generate: async () => {
                    calls.push(`${settings.provider}:${settings.model}`);
                    return { role: "assistant", text: "ok" };
                },
            }),
        },
    );

    const facade = manager.getProvider();
    await manager.runWithTaskSnapshot(async () => {
        expect(manager.isTaskActive()).toBe(true);
        await expect(
            manager.select({
                provider: "anthropic",
                model: "claude-sonnet-5-5",
                reasoning: "low",
            }),
        ).rejects.toThrow("while a task is running");
        await facade.generate([{ role: "user", content: "first" }]);
    });
    expect(manager.isTaskActive()).toBe(false);

    // Switching between tasks succeeds when key is available, and fails cleanly when missing
    await expect(
        manager.select({
            provider: "gemini",
            model: DEFAULT_GEMINI_MODEL,
            reasoning: "default",
        }),
    ).rejects.toThrow("No API key configured for Google");
    expect(manager.getSettings().provider).toBe("openai");

    await manager.select({
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        reasoning: "low",
    });
    await facade.generate([{ role: "user", content: "second" }]);
    expect(calls).toEqual(["openai:gpt-6.2-sol", "anthropic:claude-sonnet-5-5"]);
});

test("Phase 4 OpenAI-only and Anthropic-only full orchestration runs without any Google API calls", async () => {
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevGuard = process.env.GEMINI_GUARD_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_GUARD_API_KEY;

    try {
        for (const providerId of ["openai", "anthropic"] as const) {
            const seenSchemas: unknown[] = [];
            let step = 0;
            const adapter: LLMProvider = {
                generate: async (_messages, _tools, _system, _mem, callbacks) => {
                    seenSchemas.push(callbacks?.responseSchema ?? null);
                    step++;
                    // 1: Orchestrator InputGuardrails
                    if (step === 1) {
                        return {
                            role: "assistant",
                            text: JSON.stringify({ isSafe: true }),
                        };
                    }
                    // 2: Supervisor
                    if (step === 2) {
                        return {
                            role: "assistant",
                            text: JSON.stringify({
                                route: "CODE_ONLY",
                                reason: "Coding request",
                            }),
                        };
                    }
                    // 3: Agent main coding response (Orchestrator already validated input)
                    if (step === 3) {
                        return {
                            role: "assistant",
                            text: `Completed via ${providerId}`,
                        };
                    }
                    // 4: Agent OutputGuardrails
                    return {
                        role: "assistant",
                        text: JSON.stringify({ isSafe: true }),
                    };
                },
            };

            const registry = new ToolRegistry();
            const agent = new Agent(adapter, registry, 10, "REXA", undefined, adapter);
            const research = new ResearchAgent(
                adapter,
                registry,
                10,
                "ResearchAgent",
                undefined,
                adapter,
            );
            const orchestrator = new Orchestrator(
                new Supervisor(adapter),
                research,
                agent,
                new InputGuardrails(adapter),
            );

            const result = await orchestrator.run("Refactor helper function", "act");
            expect(result.text).toBe(`Completed via ${providerId}`);
            expect(step).toBe(4);
            // Guardrails & Supervisor requested structured JSON schemas
            expect(seenSchemas[0]).not.toBeNull();
            expect(seenSchemas[1]).not.toBeNull();
            expect(seenSchemas[3]).not.toBeNull();
        }
    } finally {
        if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
        if (prevGuard !== undefined) process.env.GEMINI_GUARD_API_KEY = prevGuard;
    }
});

test("Phase 4 guardrails and ErrorTranslator preserve safety checks and provider-aware error copy", async () => {
    const failingAdapter: LLMProvider = {
        generate: async () => ({
            role: "assistant",
            text: "not-json",
        }),
    };
    const supervisor = new Supervisor(failingAdapter);
    expect((await supervisor.decide("fix bug")).route).toBe("CODE_ONLY");

    const invalidGuard = new InputGuardrails({
        generate: async () => ({
            role: "assistant",
            text: JSON.stringify({ wrong: true }),
        }),
    });
    const blocked = await invalidGuard.validate({
        agentName: "Test",
        input: "normal coding task",
        timestamp: new Date(),
    });
    expect(blocked.isSafe).toBe(false);

    const secretOut = await new OutputGuardrails(failingAdapter).outputValidation({
        role: "assistant",
        text: ["AKIA", "ABCDEFGHIJKLMNOP"].join(""),
    });
    expect(secretOut.isSafe).toBe(false);

    const openAiAuth = toAgentFriendlyError(
        { status: 401 },
        { provider: "openai" },
    );
    expect(openAiAuth.userMessage).toContain("OpenAI");
    expect(openAiAuth.userMessage).toContain("rexa config set-provider-key openai");

    const anthropicRate = toAgentFriendlyError(
        { status: 429 },
        { provider: "anthropic" },
    );
    expect(anthropicRate.userMessage).toContain("Anthropic");
});

test("Phase 5 ProviderCommands handles interactive and direct /provider, /model reasoning submenu, and /reasoning", async () => {
    const keys: Record<string, string | undefined> = {
        gemini: "k-gemini",
        openai: "k-openai",
    };
    const saved: Record<string, unknown> = {};
    const preferences: {
        active?: { provider: "gemini" | "openai" | "anthropic"; model: string; reasoning: "default" | "low" | "medium" | "high" | "max" | "minimal" };
        remembered: Partial<Record<"gemini" | "openai" | "anthropic", { provider: "gemini" | "openai" | "anthropic"; model: string; reasoning: "default" | "low" | "medium" | "high" | "max" | "minimal" }>>;
    } = {
        remembered: {
            openai: { provider: "openai", model: "gpt-6.2-sol", reasoning: "high" },
        },
    };
    const manager = await ProviderManager.create(
        {
            provider: "gemini",
            model: DEFAULT_GEMINI_MODEL,
            reasoning: "default",
        },
        {
            getApiKey: async (p) => keys[p],
            createAdapter: () => ({
                generate: async () => ({ role: "assistant", text: "ok" }),
            }),
        },
    );

    const uiUpdates: string[] = [];
    const menuAnswers: unknown[] = [];
    const seenMenus: unknown[][] = [];
    const commands = new ProviderCommands({
        providerManager: manager,
        interactive: true,
        getPreferences: async () => preferences,
        getKey: async (p) => keys[p],
        readKey: async () => "entered-anthropic-key",
        saveKey: async (p, key) => {
            keys[p] = key;
        },
        saveSettings: async (settings) => {
            saved.latest = settings;
            preferences.active = settings as never;
            preferences.remembered[settings.provider] = settings as never;
        },
        choose: async (_message, choices) => {
            seenMenus.push(choices);
            const next = menuAnswers.shift();
            if (next === "__CANCEL__") {
                throw new Error("cancelled");
            }
            const firstSelectable = choices.find(
                (entry) => "value" in entry,
            ) as { value: unknown } | undefined;
            return (next ?? firstSelectable?.value) as never;
        },
        onSettingsChanged: (settings) => {
            AgentUI.setActiveSettings(settings);
            uiUpdates.push(AgentUI.formatActiveSettings());
        },
    });

    // Direct /provider openai restores remembered high reasoning
    const toOpenAI = await commands.handle("/provider", "openai");
    expect(toOpenAI).toContain("Provider: OpenAI | Model: gpt-6.2-sol | Reasoning: high");
    expect(manager.getSettings()).toEqual({
        provider: "openai",
        model: "gpt-6.2-sol",
        reasoning: "high",
    });

    // Direct /provider claude alias prompts for missing key and saves it
    const toClaude = await commands.handle("/provider", "claude");
    expect(toClaude).toContain(
        "Provider: Anthropic | Model: claude-sonnet-5-5 | Reasoning: default",
    );
    expect(keys.anthropic).toBe("entered-anthropic-key");

    // Interactive /model shows all providers grouped under headings, then opens reasoning submenu
    menuAnswers.push("anthropic/claude-opus-5-5", "max");
    const interactiveModel = await commands.handle("/model");
    expect(interactiveModel).toContain("Model: claude-opus-5-5");
    expect(interactiveModel).toContain("Reasoning: max");
    expect(manager.getSettings()).toEqual({
        provider: "anthropic",
        model: "claude-opus-5-5",
        reasoning: "max",
    });
    const modelMenuText = JSON.stringify(seenMenus[0]);
    expect(modelMenuText).toContain("Google (configured)");
    expect(modelMenuText).toContain("OpenAI (configured)");
    expect(modelMenuText).toContain("Anthropic (configured)");

    // Direct /model switches across providers automatically
    const crossProviderModel = await commands.handle("/model", "gpt-6.1-terra");
    expect(crossProviderModel).toContain(
        "Provider: OpenAI | Model: gpt-6.1-terra | Reasoning: default",
    );
    expect(manager.getSettings().provider).toBe("openai");

    // Direct /reasoning default clears explicit override
    const resetReasoning = await commands.handle("/reasoning", "default");
    expect(resetReasoning).toContain("Reasoning: default");
    expect(manager.getSettings().reasoning).toBe("default");

    // Cancelled menu leaves active settings untouched
    menuAnswers.push("__CANCEL__");
    const cancelled = await commands.handle("/reasoning");
    expect(cancelled).toContain("cancelled");
    expect(manager.getSettings().reasoning).toBe("default");

    // Unsupported model or reasoning fails without mutating active settings
    await expect(commands.handle("/model", "made-up-model")).rejects.toThrow(
        "Unknown model",
    );
    await expect(commands.handle("/reasoning", "minimal")).rejects.toThrow(
        "Unsupported reasoning",
    );

    // Mid-task switch is rejected
    await manager.runWithTaskSnapshot(async () => {
        await expect(commands.handle("/provider", "gemini")).rejects.toThrow(
            "while a task is running",
        );
    });

    // LocalCommands wires /help and rejects extra args
    const local = new LocalCommands(
        {
            listSessions: async () => [],
            resumeSession: async () => ({
                id: "1",
                mode: "act",
                previousStatus: "idle",
                providerSelection: undefined,
            }),
            newSession: async () => "2",
            compactSession: async () => "compacted",
        },
        {} as never,
        undefined,
        undefined,
        undefined,
        commands,
    );
    const help = await local.handle("/help");
    expect(help?.text).toContain("/provider");
    expect(help?.text).toContain("/model");
    expect(help?.text).toContain("/reasoning");
    await expect(local.handle("/provider openai extra")).rejects.toThrow(
        "Too many command arguments",
    );
    expect(uiUpdates.at(-1)).toBe(formatActiveProviderLine(manager.getSettings()));
});

test("Phase 5 ProviderCommands handles fixed thinking, persistence failure, non-interactive errors, and startup flags", async () => {
    const fixedCatalog = new ModelCatalog([
        {
            provider: "openai",
            id: "gpt-fixed",
            displayName: "GPT Fixed",
            tools: true,
            streaming: true,
            reasoning: { kind: "fixed", levels: [] },
            sources: ["https://developers.openai.com/api/docs/models/gpt-5"],
            reviewedAt: "2026-10-13",
        },
    ]);
    const manager = await ProviderManager.create(
        { provider: "openai", model: "gpt-fixed", reasoning: "default" },
        {
            catalog: fixedCatalog,
            getApiKey: async () => "k-openai",
            createAdapter: () => ({
                generate: async () => ({ role: "assistant", text: "ok" }),
            }),
        },
    );
    const commands = new ProviderCommands(
        {
            providerManager: manager,
            interactive: false,
            getPreferences: async () => ({ remembered: {} }),
            getKey: async () => "k-openai",
            saveKey: async () => {},
            saveSettings: async () => {
                throw new Error("disk full");
            },
        },
        fixedCatalog,
    );

    // Fixed thinking explains instead of offering invalid options
    expect(await commands.handle("/reasoning")).toContain("fixed thinking");
    await expect(commands.handle("/reasoning", "high")).rejects.toThrow(
        "fixed thinking",
    );

    // Non-interactive menu errors clearly
    await expect(commands.handle("/provider")).rejects.toThrow("requires a terminal");
    await expect(commands.handle("/model")).rejects.toThrow("requires a terminal");

    // Persistence failure keeps active settings intact
    await expect(commands.handle("/model", "gpt-fixed")).rejects.toThrow(
        "disk full",
    );

    // Startup flag resolution shares ModelCatalog validation
    const resolved = resolveStartupSelection(
        { provider: "claude", reasoning: "max" },
        {
            active: {
                provider: "openai",
                model: "gpt-6.2-sol",
                reasoning: "high",
            },
            remembered: {},
        },
    );
    expect(resolved).toEqual({
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        reasoning: "max",
    });
    expect(() =>
        resolveStartupSelection(
            { provider: "gemini", reasoning: "max" },
            { remembered: {} },
        ),
    ).toThrow("reasoning");
});

test("Phase 6 cross-provider handoff strips incompatible native blocks across Gemini, OpenAI, and Anthropic without losing tool-call pairs", () => {
    const geminiTurn = assistantMessage(
        geminiResponse(repeatedCalls, "Checking files", DEFAULT_GEMINI_MODEL),
    );
    // Simulate an interrupted turn where only the second call returned a result
    const interruptedHistory = [
        { role: "user" as const, content: "Inspect a.ts and b.ts" },
        geminiTurn,
        toolResultMessage(geminiTurn.toolCalls![1]!, { content: "B" }),
    ];

    // 1. Gemini -> OpenAI: closes missing call ID AND strips Gemini native signature parts
    const forOpenAI = prepareMessagesForSelection(interruptedHistory, {
        provider: "openai",
        model: "gpt-6.2-sol",
        reasoning: "high",
    });
    expect(forOpenAI.handedOff).toBe(true);
    expect(forOpenAI.strippedNativeCount).toBe(1);
    expect(forOpenAI.messages[1]?.native).toBeUndefined();
    const openAIItems = openAIInputItems(forOpenAI.messages, "gpt-6.2-sol");
    expect(openAIItems.some((item) => item.type === "function_call")).toBe(true);
    expect(
        openAIItems.filter((item) => item.type === "function_call_output"),
    ).toHaveLength(2);

    // 2. OpenAI -> Anthropic: strips OpenAI native items while keeping repeated tool calls intact
    const withOpenAINative = [
        ...forOpenAI.messages,
        {
            role: "model" as const,
            content: "Next step",
            toolCalls: [{ id: "call_o1", name: "read_file", params: { path: "c.ts" } }],
            native: {
                provider: "openai" as const,
                model: "gpt-6.2-sol",
                data: [{ type: "reasoning", id: "rs_1" }],
            },
        },
        toolResultMessage(
            { id: "call_o1", name: "read_file", params: { path: "c.ts" } },
            { content: "C" },
        ),
    ];
    const forAnthropic = prepareMessagesForSelection(withOpenAINative, {
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        reasoning: "max",
    });
    expect(forAnthropic.handedOff).toBe(true);
    const claudeMsgs = anthropicMessages(
        forAnthropic.messages,
        "claude-sonnet-5-5",
    );
    expect(claudeMsgs.length).toBeGreaterThan(0);

    // 3. Anthropic -> Gemini: strips Anthropic thinking/signature blocks and translates cleanly back to Gemini
    const withClaudeNative = [
        ...forAnthropic.messages,
        {
            role: "model" as const,
            content: "Done",
            native: {
                provider: "anthropic" as const,
                model: "claude-sonnet-5-5",
                data: [
                    { type: "thinking", thinking: "secret", signature: "sig-c" },
                    { type: "text", text: "Done" },
                ],
            },
        },
    ];
    const backToGemini = prepareMessagesForSelection(withClaudeNative, {
        provider: "gemini",
        model: DEFAULT_GEMINI_MODEL,
        reasoning: "default",
    });
    expect(backToGemini.handedOff).toBe(true);
    const geminiWire = geminiContents(backToGemini.messages, DEFAULT_GEMINI_MODEL);
    expect(JSON.stringify(geminiWire)).not.toContain("sig-c");

    // 4. Same provider & model preserves native continuation metadata untouched
    const sameModel = prepareMessagesForSelection(
        [
            { role: "user", content: "hi" },
            geminiTurn,
            toolResultMessage(geminiTurn.toolCalls![0]!, { content: "A" }),
            toolResultMessage(geminiTurn.toolCalls![1]!, { content: "B" }),
        ],
        {
            provider: "gemini",
            model: DEFAULT_GEMINI_MODEL,
            reasoning: "default",
        },
    );
    expect(sameModel.handedOff).toBe(false);
    expect(sameModel.messages[1]?.native).toEqual(geminiTurn.native);
});

test("Phase 6 sessions persist providerSelection and switch boundaries, honor resume precedence, and inherit on /new", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rexa-phase6-sessions-"));
    try {
        const store = new SessionStore(dir, path.join(dir, "sessions"));
        let activeSettings = {
            provider: "openai" as "gemini" | "openai" | "anthropic",
            model: "gpt-6.2-sol",
            reasoning: "high" as "default" | "high" | "max",
        };
        const agent = new Agent(
            {
                generate: async () => ({
                    role: "assistant",
                    text: `reply from ${activeSettings.provider}`,
                }),
            },
            new ToolRegistry(),
        );
        agent.enableSessions(store);
        agent.setProviderSettingsSource(() => activeSettings);

        // /new inherits active valid selection
        const sessionId = await agent.newSession();
        expect(sessionId).toBeDefined();
        await agent.run("first prompt", "act");

        // Switch provider mid-conversation and run again
        activeSettings = {
            provider: "anthropic",
            model: "claude-sonnet-5-5",
            reasoning: "max",
        };
        await agent.run("second prompt", "act");

        const saved = await store.load(sessionId!);
        expect(saved.providerSelection).toEqual({
            provider: "anthropic",
            model: "claude-sonnet-5-5",
            reasoning: "max",
        });
        expect(saved.selectionHistory?.map((b) => b.settings.provider)).toEqual([
            "openai",
            "anthropic",
        ]);

        // Resume returns saved providerSelection
        const resumed = await agent.resumeSession(sessionId!);
        expect(resumed.providerSelection).toEqual({
            provider: "anthropic",
            model: "claude-sonnet-5-5",
            reasoning: "max",
        });

        // Startup precedence: CLI flags > resumed session > saved global defaults > Gemini default
        expect(
            resolveStartupSelection(
                {},
                {
                    active: {
                        provider: "gemini",
                        model: DEFAULT_GEMINI_MODEL,
                        reasoning: "low",
                    },
                    remembered: {},
                },
                new ModelCatalog(),
                resumed.providerSelection,
            ),
        ).toEqual({
            provider: "anthropic",
            model: "claude-sonnet-5-5",
            reasoning: "max",
        });
        expect(
            resolveStartupSelection(
                { provider: "openai", reasoning: "high" },
                { remembered: {} },
                new ModelCatalog(),
                resumed.providerSelection,
            ),
        ).toEqual({
            provider: "openai",
            model: "gpt-6.2-sol",
            reasoning: "high",
        });

        // Compaction strips native metadata before summarizing
        let compactInput = "";
        const compactor = new ContextManager(500, 1);
        const compacted = await compactor.compact(
            [
                { role: "user", content: "old task" },
                {
                    role: "model",
                    content: "old reply " + "y".repeat(600),
                    native: {
                        provider: "gemini",
                        model: DEFAULT_GEMINI_MODEL,
                        data: [{ thoughtSignature: "secret-sig-do-not-embed" }],
                    },
                },
                { role: "user", content: "recent task" },
            ],
            {
                generate: async (msgs) => {
                    compactInput = msgs[0]?.content ?? "";
                    return { role: "assistant", text: "concise summary" };
                },
            },
        );
        expect(compactInput).not.toContain("secret-sig-do-not-embed");
        expect(compacted[0]?.content).toContain("concise summary");

        await agent.closeSession();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("Phase 7 keeps three verification files, aligns v3 version, and runs connected auth test-fail-repair-retest across Gemini, OpenAI, and Anthropic", async () => {
    const verificationFiles = (
        await readdir(path.resolve(import.meta.dir, "../../src/verification"))
    ).sort();
    expect(verificationFiles).toEqual([
        "VerificationResults.ts",
        "VerificationRunner.ts",
        "VerificationWorkflow.ts",
    ]);
    expect(packageJson.version).toMatch(/^3\.\d+\.\d+$/);
    expect(AgentUI.packageVersion).toBe(packageJson.version);
    expect(
        AgentUI.formatResponseModelTag({
            provider: "openai",
            model: "gpt-6.2-sol",
            reasoning: "high",
        }),
    ).toBe("gpt-6.2-sol (high)");
    expect(
        AgentUI.formatResponseModelTag({
            provider: "gemini",
            model: DEFAULT_GEMINI_MODEL,
            reasoning: "default",
        }),
    ).toBe(DEFAULT_GEMINI_MODEL);

    const makeAuthSubmission = (phase: "prepare" | "repair") => ({
        coverage: [
            {
                behavior: "unauthenticated request returns 401",
                testFiles: ["auth.test.ts"],
                checkNames: ["auth-test"],
            },
        ],
        checks: [
            {
                name: "auth-test",
                command: "bun",
                args: ["test", "auth.test.ts"],
                directory: ".",
                timeoutMs: 10000,
            },
        ],
        findings:
            phase === "repair"
                ? [
                      {
                          explanation:
                              "Middleware allowed requests without a token and returned 200 instead of 401.",
                          files: ["auth.ts"],
                          evidence: "Expected 401; received 200 at auth.test.ts:4",
                          changes: "Returned 401 when authorization header is missing.",
                      },
                  ]
                : [],
        testChangesReason: "",
        blockedReason: "",
    });

    const createAdapterForPhase = (
        providerId: "gemini" | "openai" | "anthropic",
    ) => {
        let turn = 0;
        if (providerId === "gemini") {
            return new GeminiProvider("k", {
                models: {
                    generateContentStream: (async () => {
                        turn++;
                        const phase = turn === 1 ? "prepare" : "repair";
                        const args = makeAuthSubmission(phase);
                        return (async function* () {
                            yield {
                                text: "",
                                candidates: [
                                    {
                                        content: {
                                            parts: [
                                                {
                                                    functionCall: {
                                                        id: `gem-${turn}`,
                                                        name: "submit_debugging",
                                                        args,
                                                    },
                                                },
                                            ],
                                        },
                                    },
                                ],
                            };
                        })();
                    }) as never,
                },
            });
        }
        if (providerId === "openai") {
            return new OpenAIProvider("k", {
                responses: {
                    create: async () => {
                        turn++;
                        const phase = turn === 1 ? "prepare" : "repair";
                        const json = JSON.stringify(makeAuthSubmission(phase));
                        return (async function* () {
                            yield {
                                type: "response.output_item.added",
                                item: {
                                    id: `fc_${turn}`,
                                    type: "function_call",
                                    call_id: `oai-${turn}`,
                                    name: "submit_debugging",
                                    arguments: "",
                                },
                            };
                            yield {
                                type: "response.function_call_arguments.delta",
                                item_id: `fc_${turn}`,
                                delta: json,
                            };
                            yield {
                                type: "response.function_call_arguments.done",
                                item_id: `fc_${turn}`,
                                arguments: json,
                            };
                        })();
                    },
                },
            });
        }
        return new AnthropicProvider("k", {
            messages: {
                create: async () => {
                    turn++;
                    const phase = turn === 1 ? "prepare" : "repair";
                    const json = JSON.stringify(makeAuthSubmission(phase));
                    return (async function* () {
                        yield {
                            type: "content_block_start",
                            index: 0,
                            content_block: {
                                type: "tool_use",
                                id: `ant-${turn}`,
                                name: "submit_debugging",
                                input: {},
                            },
                        };
                        yield {
                            type: "content_block_delta",
                            index: 0,
                            delta: {
                                type: "input_json_delta",
                                partial_json: json,
                            },
                        };
                        yield { type: "content_block_stop", index: 0 };
                    })();
                },
            },
        });
    };

    for (const providerId of ["gemini", "openai", "anthropic"] as const) {
        const adapter = createAdapterForPhase(providerId);
        const debuggerAgent = new DebuggingAgent(
            adapter,
            new ToolRegistry(),
            {
                context: {},
                onToolResult: async () => {},
                onMessage: async () => {},
            },
            5,
        );
        const prepared = await debuggerAgent.execute({
            phase: "prepare",
            userRequest: "Reject unauthenticated requests with 401",
            implementationSummary: "Added auth middleware",
            evidence: {
                source: "fixture",
                notices: [],
                baseline: [],
                runs: [],
                changedFiles: ["auth.ts"],
                repairRounds: 0,
                pendingProcesses: [],
                dirty: true,
                stage: "preparing_tests",
            },
        });
        expect(prepared.checks[0]?.name).toBe("auth-test");
        expect(prepared.coverage[0]?.testFiles).toEqual(["auth.test.ts"]);

        // Simulate real 401 vs 200 failure fed into repair phase
        const repaired = await debuggerAgent.execute({
            phase: "repair",
            userRequest: "Reject unauthenticated requests with 401",
            implementationSummary: "Added auth middleware",
            evidence: {
                source: "fixture",
                notices: [],
                baseline: [],
                runs: [
                    [
                        {
                            check: prepared.checks[0]!,
                            status: "failed",
                            exitCode: 1,
                            stdout: "",
                            stderr: "Expected 401; received 200",
                            durationMs: 12,
                            locations: ["auth.test.ts:4"],
                        },
                    ],
                ],
                changedFiles: ["auth.ts", "auth.test.ts"],
                repairRounds: 0,
                pendingProcesses: [],
                dirty: true,
                stage: "investigating",
            },
        });
        expect(repaired.findings[0]?.evidence).toContain("401");
        expect(repaired.testChangesReason).toBe("");
        const report = verificationReport({
            source: "fixture",
            notices: [],
            baseline: [],
            runs: [
                [
                    {
                        check: prepared.checks[0]!,
                        status: "passed",
                        exitCode: 0,
                        stdout: "1 pass",
                        stderr: "",
                        durationMs: 10,
                    },
                ],
            ],
            changedFiles: ["auth.ts", "auth.test.ts"],
            repairRounds: 1,
            pendingProcesses: [],
            dirty: false,
            stage: "completed",
            coverage: repaired.coverage,
            findings: repaired.findings,
        });
        expect(report).toContain("Stage: completed");
        expect(report).toContain("auth-test: passed");
    }
});

test("Ctrl+C cancellation aborts Orchestrator immediately during InputGuardrails or Supervisor without continuing", async () => {
    const controller = new AbortController();
    let supervisorCalled = false;
    const slowProvider: LLMProvider = {
        generate: async (_msgs, _tools, _sys, _mem, callbacks) => {
            return new Promise((_resolve, reject) => {
                const onAbort = () =>
                    reject(
                        callbacks?.signal?.reason ?? new Error("cancelled"),
                    );
                if (callbacks?.signal?.aborted) {
                    onAbort();
                    return;
                }
                callbacks?.signal?.addEventListener("abort", onAbort, {
                    once: true,
                });
            });
        },
    };
    const orchestrator = new Orchestrator(
        {
            decide: async () => {
                supervisorCalled = true;
                return { route: "DIRECT", reason: "test", directResponse: "hi" };
            },
        },
        new ResearchAgent(slowProvider, new ToolRegistry()),
        new Agent(slowProvider, new ToolRegistry()),
        new InputGuardrails(slowProvider),
    );

    const runPromise = orchestrator.run("run cls", "act", {
        signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error("Task cancelled by user.")), 15);
    await expect(runPromise).rejects.toThrow("Task cancelled by user.");
    expect(supervisorCalled).toBe(false);
});

test("Gemini 429 RPM errors containing 'quota' and 'billing' retry with parsed retryDelay and emit status", async () => {
    const delays: number[] = [];
    const statuses: string[] = [];
    let attempts = 0;
    const provider = new GeminiProvider(
        "test-key",
        {
            models: {
                generateContentStream: (async () => {
                    attempts++;
                    if (attempts === 1) {
                        const err = Object.assign(
                            new Error(
                                '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. Please retry in 12s.","status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"12s"}]}}',
                            ),
                            { status: 429 },
                        );
                        throw err;
                    }
                    return (async function* () {
                        yield {
                            candidates: [
                                {
                                    content: {
                                        parts: [{ text: "Recovered after cooldown" }],
                                    },
                                },
                            ],
                        };
                    })();
                }) as never,
            },
        },
        {
            retry: {
                sleep: async (ms) => {
                    delays.push(ms);
                },
            },
        },
    );

    const result = await provider.generate(
        [{ role: "user", content: "build a todo app" }],
        [],
        undefined,
        undefined,
        { onStatus: (status) => statuses.push(status) },
    );
    expect(result.error).toBeUndefined();
    expect(result.text).toBe("Recovered after cooldown");
    expect(attempts).toBe(2);
    expect(delays).toEqual([12_500]);
    expect(statuses.some((s) => s.includes("rate limited, retrying in 13s (1/4)"))).toBe(
        true,
    );
});

test("Permanent daily or zero-limit Gemini quota errors are not retried", async () => {
    let attempts = 0;
    const provider = new GeminiProvider(
        "test-key",
        {
            models: {
                generateContentStream: (async () => {
                    attempts++;
                    throw Object.assign(
                        new Error(
                            '{"error":{"code":429,"message":"Quota exceeded for metric: generate_content_free_tier_requests_per_day, limit: 0","status":"RESOURCE_EXHAUSTED"}}',
                        ),
                        { status: 429 },
                    );
                }) as never,
            },
        },
        {
            retry: {
                sleep: async () => {},
            },
        },
    );

    const result = await provider.generate([
        { role: "user", content: "build a todo app" },
    ]);
    expect(result.error?.type).toBe("QUOTA_EXCEEDED");
    expect(attempts).toBe(1);
});

test("Coding agent executes tool calls directly without an extra per-step reflectOnPlan LLM call", async () => {
    const registry = new ToolRegistry();
    registry.registerTool({
        name: "read_file",
        effect: "read",
        description: "read fixture",
        parameters: z.object({ path: z.string() }),
        execute: async () => ({ content: "1: ok" }),
    });
    let llmCalls = 0;
    const llm: LLMProvider = {
        generate: async () => {
            llmCalls++;
            if (llmCalls === 1) {
                return {
                    role: "assistant",
                    text: "",
                    toolcalls: [
                        { id: "c1", name: "read_file", params: { path: "a.ts" } },
                    ],
                };
            }
            return { role: "assistant", text: "Done." };
        },
    };
    const agent = new Agent(llm, registry, 10, "REXA", { stop: async () => {} });
    Object.assign(agent, {
        inputGuardrails: { validate: async () => ({ isSafe: true }) },
        outputGuardrails: { outputValidation: async () => ({ isSafe: true }) },
    });
    const result = await agent.run("inspect a.ts", "act");
    expect(result.text).toBe("Done.");
    expect(llmCalls).toBe(2);
});
