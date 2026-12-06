import { afterEach, beforeEach, expect, test } from "bun:test";
import {
    mkdtemp,
    mkdir,
    readFile,
    readdir,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EvaluationStore } from "../../src/evaluation/EvaluationStore";
import { EvaluationTracker } from "../../src/evaluation/EvaluationTracker";
import { EvaluationCommands } from "../../src/evaluation/EvaluationCommands";
import {
    EvidenceExporter,
    formatEvidenceMarkdown,
} from "../../src/evaluation/EvidenceExporter";
import {
    compareRecords,
    summarizeVerification,
    type EvaluationRecord,
} from "../../src/evaluation/EvaluationRecord";
import { SessionStore } from "../../src/sessions/SessionStore";
import { SecretScanner } from "../../src/guardrails/types/SecretScanner";
import { emitEvidence } from "../../src/agent/RunCallbacks";
import type {
    VerificationEvidence,
    CheckResult,
} from "../../src/verification/VerificationResults";
import { Agent } from "../../src/agent/Agent";
import { ToolRegistry } from "../../src/tools/ToolRegistry";
import { Orchestrator } from "../../src/orchestration/Orchestrator";
import { ResearchAgent } from "../../src/agent/ResearchAgent";
import { z } from "zod";

let directory: string;
let store: EvaluationStore;
beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "rexa-history-test-"));
    store = new EvaluationStore(directory);
});
afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
});

function record(sequence = 0, taskId = "authentication"): EvaluationRecord {
    return {
        version: 1,
        id: randomUUID(),
        taskId,
        createdAt: new Date(
            Date.UTC(2026, 9, 15, 0, 0, sequence),
        ).toISOString(),
        promptPreview: "Fix authentication",
        rexa: {
            packageVersion: "2.1.0",
            revision: "revision",
            sourceHash: "source",
        },
        context: {
            promptHash: "same-requirements",
            mode: "act",
            workspaceState: "same-starting-project",
            permissionsHash: "same-policy",
            provider: "gemini",
            model: "fixture",
            reasoning: "default",
            platform: "fixture-os",
            runtime: "fixture-runtime",
        },
        route: "CODE_ONLY",
        outcome: "completed",
        durationMs: 100,
        error: null,
        sessionId: "session-reference",
        activity: {
            modelRequests: 2,
            modelErrors: 0,
            toolResults: 2,
            toolFailures: 0,
            deniedTools: 0,
            guardrailBlocks: 0,
            pageReads: 0,
            successfulPageReads: 0,
            sourceUrls: [],
        },
        verification: null,
        limitations: ["fixture evidence"],
        comparison: null,
    };
}

function check(status: CheckResult["status"]): CheckResult {
    return {
        check: {
            name: "auth",
            command: "bun",
            args: ["test"],
            directory: ".",
            timeoutMs: 1000,
        },
        status,
        exitCode: status === "passed" ? 0 : 1,
        stdout: "",
        stderr: "Expected 401; received 200",
        durationMs: 10,
        locations: ["middleware.test.ts:12"],
    };
}

function evidence(): VerificationEvidence {
    return {
        source: "recorded verification",
        notices: [],
        baseline: [check("passed")],
        runs: [[check("failed")], [check("passed")]],
        changedFiles: ["middleware.ts"],
        repairRounds: 1,
        pendingProcesses: [],
        dirty: false,
        stage: "completed",
        coverage: [
            {
                behavior: "missing sessions are rejected",
                testFiles: ["middleware.test.ts"],
                checkNames: ["auth"],
            },
        ],
        testChangesReasons: [
            "Corrected test setup without changing the expected status.",
        ],
    };
}

test("compact verification summaries distinguish command checks, coverage and actual failures", () => {
    const source = evidence();
    const summary = summarizeVerification(source);
    expect(summary.first.failed).toBe(1);
    expect(summary.latest.passed).toBe(1);
    expect(summary.testFiles).toEqual(["middleware.test.ts"]);
    expect(summary.repairRounds).toBe(1);
    expect(summary.failures).toEqual([]);
    expect(summary.firstFailures[0]?.message).toContain("Expected 401");
    source.runs.push([check("unavailable")]);
    const unavailable = summarizeVerification(source);
    expect(unavailable.latest.unavailable).toBe(1);
    expect(unavailable.latest.passed).toBe(0);
    expect(unavailable.failures[0]?.locations).toEqual([
        "middleware.test.ts:12",
    ]);
});

test("five recent runs and a separately selected baseline survive restart", async () => {
    const baseline = await store.save(record());
    await store.setBaseline("authentication", baseline.id);
    for (let index = 1; index <= 8; index++) {
        await store.save(record(index));
    }
    const history = await new EvaluationStore(directory).history(
        "authentication",
    );
    expect(history).toHaveLength(6);
    expect(
        await readFile(path.join(store.directory, ".gitignore"), "utf8"),
    ).toBe("*\n");
    expect(Bun.spawnSync(["git", "init", "--quiet", directory]).exitCode).toBe(
        0,
    );
    expect(
        Bun.spawnSync(
            [
                "git",
                "check-ignore",
                ".rexa/past-evaluations/authentication/record.json",
            ],
            { cwd: directory },
        ).exitCode,
    ).toBe(0);
    expect(history.find((entry) => entry.baseline)?.record.id).toBe(
        baseline.id,
    );
    expect(history[0]?.record.comparison?.previousRun).toBe(baseline.id);
    await store.setBaseline("authentication", null);
    expect(await store.history("authentication")).toHaveLength(5);
});

test("retention is configurable through ten runs and rejects invalid settings", async () => {
    await store.configure({ recentRuns: 10, maxBytes: 100_000 });
    for (let index = 0; index < 12; index++) {
        await store.save(record(index));
    }
    expect(await store.history("authentication")).toHaveLength(10);
    await expect(
        store.configure({ recentRuns: 11, maxBytes: 100_000 }),
    ).rejects.toThrow();
    expect((await store.settings()).recentRuns).toBe(10);
});

test("global byte retention removes oldest unprotected records across tasks", async () => {
    const first = await store.save(record(0, "first-task"));
    const size = Buffer.byteLength(
        await readFile(
            path.join(store.directory, "first-task", first.id, "record.json"),
        ),
    );
    await store.configure({ recentRuns: 5, maxBytes: size * 2 + 100 });
    await store.save(record(1, "second-task"));
    await store.save(record(2, "third-task"));
    expect(await store.history("first-task")).toEqual([]);
    expect(await store.history("second-task")).toHaveLength(1);
    expect(await store.history("third-task")).toHaveLength(1);
});

test("protected baselines are never deleted to fit a new record or smaller budget", async () => {
    const baseline = await store.save(record());
    await store.setBaseline("authentication", baseline.id);
    const bytes = Buffer.byteLength(
        await readFile(
            path.join(
                store.directory,
                "authentication",
                baseline.id,
                "record.json",
            ),
        ),
    );
    await store.configure({ recentRuns: 5, maxBytes: bytes + 100 });
    await expect(store.save(record(1))).rejects.toThrow("protected baselines");
    expect(await store.history("authentication")).toHaveLength(1);
    await expect(
        store.configure({ recentRuns: 5, maxBytes: 1024 }),
    ).rejects.toThrow("protected baselines");
    expect((await store.settings()).maxBytes).toBe(bytes + 100);
});

test("comparisons reject changed requirements, initial state, model, mode, policy and command plans", () => {
    const previous = record();
    const current = record(1);
    current.rexa.revision = "new-rexa-revision";
    current.durationMs = 70;
    expect(compareRecords(current, previous)).toMatchObject({
        compatible: true,
        durationDeltaMs: -30,
    });
    for (const context of [
        { promptHash: "different" },
        { workspaceState: "different" },
        { workspaceState: null },
        { model: "different" },
        { mode: "plan" as const },
        { permissionsHash: null },
    ]) {
        expect(
            compareRecords(
                { ...current, context: { ...current.context, ...context } },
                previous,
            ).compatible,
        ).toBe(false);
    }
    previous.verification = summarizeVerification(evidence());
    expect(compareRecords(current, previous).compatible).toBe(false);
    current.verification = summarizeVerification(evidence());
    expect(compareRecords(current, previous).compatible).toBe(true);
});

test("store sanitizes secrets, refuses overwrites and never deletes unrelated files", async () => {
    const secret = "evaluation-test-secret-never-send";
    const previous = process.env.EVALUATION_TEST_API_KEY;
    process.env.EVALUATION_TEST_API_KEY = secret;
    try {
        const source = record();
        source.promptPreview = secret;
        const saved = await store.save(source);
        const text = await readFile(
            path.join(store.directory, source.taskId, saved.id, "record.json"),
            "utf8",
        );
        expect(text).not.toContain(secret);
        await expect(store.save(source)).rejects.toThrow("overwrite");
        await writeFile(
            path.join(store.directory, source.taskId, saved.id, "notes.txt"),
            "unrelated",
        );
        for (let index = 1; index < 5; index++) {
            await store.save(record(index));
        }
        await expect(store.save(record(5))).rejects.toThrow(
            "automatic removal refused",
        );
        expect(
            await readFile(
                path.join(
                    store.directory,
                    source.taskId,
                    saved.id,
                    "notes.txt",
                ),
                "utf8",
            ),
        ).toBe("unrelated");
    } finally {
        if (previous === undefined) {
            delete process.env.EVALUATION_TEST_API_KEY;
        } else {
            process.env.EVALUATION_TEST_API_KEY = previous;
        }
    }
});

test("history paths reject traversal and symbolic links", async () => {
    await expect(store.history("../outside")).rejects.toThrow();
    const target = path.join(directory, "other-storage");
    await mkdir(target);
    await mkdir(path.join(directory, ".rexa"));
    await symlink(target, store.directory, "junction");
    await expect(store.save(record())).rejects.toThrow("symbolic links");
    expect(await readdir(target)).toEqual([]);
});

test("tracker observes real orchestration and coding without creating another test pipeline", async () => {
    const sample = record();
    const tracker = new EvaluationTracker(store, async () => ({
        context: sample.context,
        rexa: sample.rexa,
    }));
    tracker.selectTask("authentication");
    const provider = tracker.observeProvider({
        generate: async () => ({ role: "assistant", text: "Plan prepared." }),
    });
    const agent = new Agent(provider, new ToolRegistry(), 2, "fixture", {
        stop: async () => {},
    });
    Object.assign(agent, {
        inputGuardrails: { validate: async () => ({ isSafe: true }) },
        outputGuardrails: { outputValidation: async () => ({ isSafe: true }) },
    });
    const orchestrator = new Orchestrator(
        { decide: async () => ({ route: "CODE_ONLY", reason: "fixture" }) },
        {
            execute: async () => {
                throw new Error("unexpected research");
            },
        },
        agent,
        { validate: async () => ({ isSafe: true }) },
    );
    const response = await tracker.run(
        orchestrator,
        "Plan authentication",
        "plan",
    );
    expect(response.text).toBe("Plan prepared.");
    const saved = (await store.history("authentication"))[0]!.record;
    expect(saved.route).toBe("CODE_ONLY");
    expect(saved.activity.modelRequests).toBe(1);
    expect(saved.verification).toBeNull();
});

test("tracker consumes existing verification evidence and forwards callbacks without rerunning checks", async () => {
    const sample = record();
    const tracker = new EvaluationTracker(store, async () => ({
        context: sample.context,
        rexa: sample.rexa,
    }));
    tracker.selectTask("authentication");
    let observations = 0;
    const response = await tracker.run(
        {
            run: async (_prompt, _mode, callbacks) => {
                emitEvidence(callbacks, {
                    kind: "verification",
                    evidence: evidence(),
                });
                emitEvidence(callbacks, {
                    kind: "tool",
                    source: "debugging",
                    name: "code_tool",
                    result: { status: "rejected", success: false },
                });
                emitEvidence(callbacks, {
                    kind: "session",
                    id: "existing-session",
                });
                return { role: "assistant", text: "Original response" };
            },
        },
        "Fix authentication",
        "act",
        {
            onEvidence: () => {
                observations++;
            },
        },
    );
    expect(response.text).toBe("Original response");
    const saved = (await store.history("authentication"))[0]!.record;
    expect(saved.verification?.repairRounds).toBe(1);
    expect(saved.verification?.latest.passed).toBe(1);
    expect(saved.activity.deniedTools).toBe(1);
    expect(saved.sessionId).toBe("existing-session");
    expect(observations).toBe(3);
});

test("real research retrieval evidence is captured without claiming factual correctness", async () => {
    const sample = record();
    const tracker = new EvaluationTracker(store, async () => ({
        context: sample.context,
        rexa: sample.rexa,
    }));
    tracker.selectTask("research");
    const registry = new ToolRegistry();
    registry.registerTool({
        name: "read_url",
        effect: "web",
        description: "fixture",
        parameters: z.object({ url: z.string() }),
        execute: async ({ url }) => ({
            success: true,
            content: "Fixture page",
            requestedUrl: url,
            finalUrl: url,
        }),
    });
    const researcher = new ResearchAgent(
        { generate: async () => ({ role: "assistant", text: "Page summary" }) },
        registry,
    );
    Object.assign(researcher, {
        inputGuardrails: { validate: async () => ({ isSafe: true }) },
        outputGuardrails: { outputValidation: async () => ({ isSafe: true }) },
    });
    await tracker.run(
        {
            run: (prompt, _mode, callbacks) =>
                researcher.execute(prompt, callbacks),
        },
        "Read https://example.com",
        "act",
    );
    const saved = (await store.history("research"))[0]!.record;
    expect(saved.activity.pageReads).toBe(1);
    expect(saved.activity.successfulPageReads).toBe(1);
    expect(saved.activity.sourceUrls).toEqual(["https://example.com/"]);
    expect(
        saved.limitations.some((limitation) =>
            limitation.includes("factual accuracy"),
        ),
    ).toBe(true);
});

test("recording failures never turn task success into failure or hide the original task error", async () => {
    await mkdir(store.directory, { recursive: true });
    await writeFile(
        path.join(store.directory, "settings.json"),
        "invalid JSON",
    );
    const warnings: string[] = [];
    const sample = record();
    const tracker = new EvaluationTracker(
        store,
        async () => ({ context: sample.context, rexa: sample.rexa }),
        (warning) => warnings.push(warning),
    );
    expect(
        (
            await tracker.run(
                {
                    run: async () => ({
                        role: "assistant",
                        text: "Successful task",
                    }),
                },
                "task",
            )
        ).text,
    ).toBe("Successful task");
    const original = new Error("Original task failure");
    await expect(
        tracker.run(
            {
                run: async () => {
                    throw original;
                },
            },
            "task",
        ),
    ).rejects.toBe(original);
    expect(warnings).toHaveLength(2);
});

test("guardrail blocks and cancellation retain their outcomes even when recording observers throw", async () => {
    const sample = record();
    const tracker = new EvaluationTracker(store, async () => ({
        context: sample.context,
        rexa: sample.rexa,
    }));
    tracker.selectTask("blocked");
    await expect(
        tracker.run(
            {
                run: async (_prompt, _mode, callbacks) => {
                    emitEvidence(callbacks, {
                        kind: "guardrail",
                        component: "input",
                        isSafe: false,
                    });
                    throw new Error("Input blocked");
                },
            },
            "task",
            "act",
            {
                onEvidence: () => {
                    throw new Error("observer failure");
                },
            },
        ),
    ).rejects.toThrow("Input blocked");
    expect((await store.history("blocked"))[0]?.record.outcome).toBe(
        "guardrail_blocked",
    );
    const controller = new AbortController();
    controller.abort();
    tracker.selectTask("cancelled");
    await expect(
        tracker.run(
            {
                run: async () => {
                    throw new Error("cancelled");
                },
            },
            "task",
            "act",
            { signal: controller.signal },
        ),
    ).rejects.toThrow("cancelled");
    expect((await store.history("cancelled"))[0]?.record.outcome).toBe(
        "cancelled",
    );
});

test("local controls select tasks, list comparisons, protect baselines and configure retention", async () => {
    const tracker = new EvaluationTracker(store);
    const commands = new EvaluationCommands(tracker);
    expect(
        await commands.handle("/evaluation-task", "authentication"),
    ).toContain("authentication");
    const first = await store.save(record());
    expect(await commands.handle("/evaluation-baseline", first.id)).toContain(
        "protected",
    );
    expect(await commands.handle("/evaluations")).toContain(first.id);
    await commands.handle("/evaluation-retention", "10:1");
    expect((await store.settings()).recentRuns).toBe(10);
    expect(await commands.handle("/evaluation-baseline", "clear")).toContain(
        "cleared",
    );
    expect(await commands.handle("/evaluation-task", "auto")).toContain(
        "exact prompt",
    );
    expect(await commands.handle("/unrelated-command")).toBeNull();
});

test("H2 evidence export builds chronological redacted output without native signatures or private reasoning", async () => {
    const sessions = new SessionStore(
        directory,
        path.join(directory, ".test-sessions"),
    );
    const session = await sessions.create();
    const secret = ["sk", "live", "abcdefghijklmnopqrstuvwx"].join("_");
    SecretScanner.registerCredential(secret);
    session.messages = [
        { role: "user", content: `Fix login using ${secret}` },
        {
            role: "model",
            content: "Checking middleware",
            toolCalls: [{ id: "call-1", name: "read_file", params: { path: "auth.ts" } }],
            native: {
                provider: "gemini",
                model: "gemini-3.8-flash",
                data: [{ thoughtSignature: "opaque-sig-123", thought: "private-chain" }],
            },
        },
        {
            role: "tool",
            toolResults: [
                {
                    callId: "call-1",
                    name: "read_file",
                    output: {
                        truncated: true,
                        preview: `token=${secret}`,
                        thoughtSignature: "nested-sig-456",
                    },
                },
            ],
        },
        { role: "assistant", content: "Updated auth middleware." },
    ];
    session.verification = {
        ...evidence(),
        debuggingMessages: [
            {
                role: "model",
                content: "Inspecting failure",
                thoughtSignature: "debug-sig-789",
            },
        ],
    };
    await sessions.save(session);

    const run1 = await store.save({
        ...record(1, "authentication"),
        sessionId: session.id,
        promptPreview: `Fix login with ${secret}`,
    });
    const run2 = await store.save({
        ...record(5, "authentication"),
        sessionId: session.id,
    });

    const exporter = new EvidenceExporter(store, sessions, directory);
    const exported = await exporter.build("authentication");
    const serialized = JSON.stringify(exported);

    expect(exported.format).toBe("rexa-development-evidence");
    expect(exported.formatNotice).toContain("not claimed to match");
    expect(exported.scope).toEqual({ kind: "task", id: "authentication" });
    // Session is deduplicated in timeline and provenance even when referenced by two runs
    const sessionEntries = exported.timeline.filter(
        (entry) => entry.kind === "session",
    );
    expect(sessionEntries).toHaveLength(1);
    expect(sessionEntries[0]?.turns.map((turn) => turn.index)).toEqual([
        0, 1, 2, 3,
    ]);
    // Runs appear in chronological order (run1 before run2)
    const runEntries = exported.timeline.filter(
        (entry) => entry.kind === "evaluation_run",
    );
    expect(runEntries.map((entry) => entry.id)).toEqual([run1.id, run2.id]);
    // No secrets, native blocks, thought signatures, or private reasoning leak
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("opaque-sig-123");
    expect(serialized).not.toContain("nested-sig-456");
    expect(serialized).not.toContain("debug-sig-789");
    expect(serialized).not.toContain("private-chain");
    expect(serialized).not.toContain('"native"');
    expect(
        exported.omissions.some((note) =>
            note.includes("Omitted provider-native continuation metadata"),
        ),
    ).toBe(true);
    expect(
        exported.gaps.some((gap) => gap.includes("truncated at capture time")),
    ).toBe(true);
    expect(
        exported.gaps.some((gap) =>
            gap.includes("individual per-message timestamps"),
        ),
    ).toBe(true);

    const markdown = formatEvidenceMarkdown(exported);
    expect(markdown).toContain("# REXA Development Evidence Export");
    expect(markdown).toContain(run1.id);
    expect(markdown).toContain(session.id);
    expect(markdown).not.toContain(secret);
    expect(markdown).not.toContain("opaque-sig-123");
});

test("H2 evidence export reports missing sessions and unknown settings as explicit gaps", async () => {
    const sessions = new SessionStore(
        directory,
        path.join(directory, ".test-sessions"),
    );
    const missingSessionId = randomUUID();
    const directRun = await store.save({
        ...record(1, "research-gap"),
        sessionId: null,
        context: {
            ...record().context,
            workspaceState: null,
            permissionsHash: null,
        },
        rexa: {
            packageVersion: "2.1.0",
            revision: null,
            sourceHash: null,
        },
    });
    const orphanRun = await store.save({
        ...record(2, "research-gap"),
        sessionId: missingSessionId,
    });

    const exporter = new EvidenceExporter(store, sessions, directory);
    const exported = await exporter.build("research-gap");

    expect(
        exported.provenance.find(
            (item) => item.kind === "session" && item.id === missingSessionId,
        )?.available,
    ).toBe(false);
    expect(
        exported.gaps.some((gap) =>
            gap.includes(`${directRun.id} has no linked coding session`),
        ),
    ).toBe(true);
    expect(
        exported.gaps.some((gap) =>
            gap.includes(`${directRun.id} has no recorded starting workspace`),
        ),
    ).toBe(true);
    expect(
        exported.gaps.some((gap) =>
            gap.includes(`${directRun.id} has no stable permission policy hash`),
        ),
    ).toBe(true);
    expect(
        exported.gaps.some((gap) =>
            gap.includes(`${missingSessionId} could not be loaded`),
        ),
    ).toBe(true);
    // Run-scoped export works by UUID too
    const singleRun = await exporter.build(orphanRun.id);
    expect(singleRun.scope).toEqual({ kind: "run", id: orphanRun.id });
});

test("H2 export command writes protected files to .rexa/exports and refuses symlinks", async () => {
    const sessions = new SessionStore(
        directory,
        path.join(directory, ".test-sessions"),
    );
    const session = await sessions.create();
    session.messages = [{ role: "user", content: "Check session export" }];
    await sessions.save(session);
    const savedRun = await store.save({
        ...record(1, "export-cmd"),
        sessionId: session.id,
    });

    const tracker = new EvaluationTracker(store);
    const commands = new EvaluationCommands(tracker, sessions);
    expect(await commands.handle("/evaluation-export")).toContain(
        "No task selected",
    );

    await commands.handle("/evaluation-task", "export-cmd");
    const jsonReply = await commands.handle("/evaluation-export");
    const jsonSummary = JSON.parse(jsonReply!);
    expect(jsonSummary.format).toBe("json");
    expect(jsonSummary.scope).toEqual({ kind: "task", id: "export-cmd" });
    expect(
        await readFile(path.join(directory, ".rexa", "exports", ".gitignore"), "utf8"),
    ).toBe("*\n");
    const writtenJson = JSON.parse(
        await readFile(jsonSummary.exportedPath, "utf8"),
    );
    expect(writtenJson.scope).toEqual({ kind: "task", id: "export-cmd" });

    // Markdown export by session ID directly
    const mdReply = await commands.handle(
        "/evaluation-export",
        `${session.id}:md`,
    );
    const mdSummary = JSON.parse(mdReply!);
    expect(mdSummary.format).toBe("md");
    expect(mdSummary.scope).toEqual({ kind: "session", id: session.id });
    expect(await readFile(mdSummary.exportedPath, "utf8")).toContain(
        savedRun.id,
    );

    // Invalid format fails cleanly
    await expect(
        commands.handle("/evaluation-export", "export-cmd:pdf"),
    ).rejects.toThrow("Unsupported export format");

    // EvaluationStore history remains unaffected by .rexa/exports
    expect(await store.history("export-cmd")).toHaveLength(1);

    // Symlink in export directory is refused
    const symlinkDir = await mkdtemp(path.join(tmpdir(), "rexa-export-sym-"));
    try {
        const outside = path.join(symlinkDir, "outside");
        await mkdir(outside, { recursive: true });
        await mkdir(path.join(symlinkDir, ".rexa"), { recursive: true });
        await symlink(
            outside,
            path.join(symlinkDir, ".rexa", "exports"),
            "junction",
        );
        const symStore = new EvaluationStore(symlinkDir);
        await symStore.save({ ...record(1, "sym-task"), sessionId: null });
        const symExporter = new EvidenceExporter(symStore, sessions, symlinkDir);
        await expect(symExporter.exportToFile("sym-task")).rejects.toThrow(
            "symbolic links",
        );
    } finally {
        await rm(symlinkDir, { recursive: true, force: true });
    }
});
