import {
    lstat,
    mkdir,
    readFile,
    rename,
    unlink,
    writeFile,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Message } from "../agent/Message";
import { SessionStore, type SessionRecord } from "../sessions/SessionStore";
import { Workspace } from "../tools/Workspace";
import { sanitizeStored } from "../utils/SanitizeStored";
import { taskIdSchema, type EvaluationRecord } from "./EvaluationRecord";
import { EvaluationStore } from "./EvaluationStore";

const OPAQUE_OR_PRIVATE_KEYS = new Set([
    "native",
    "thoughtSignature",
    "thought_signature",
    "thought",
    "thinking",
    "reasoningContent",
    "reasoning_content",
    "signature",
]);

const uuidSchema = z.string().uuid();

export type ExportFormat = "json" | "md";

export interface EvidenceProvenance {
    kind: "evaluation_record" | "session";
    id: string;
    path: string;
    available: boolean;
    note?: string;
}

export interface ExportedTurn {
    index: number;
    role: Message["role"];
    agentName?: string;
    runID?: string;
    content?: string;
    toolCalls?: Message["toolCalls"];
    toolResults?: Message["toolResults"];
}

export interface ExportedSession {
    kind: "session";
    sessionId: string;
    timestamp: string;
    mode: SessionRecord["mode"];
    status: SessionRecord["status"];
    turnCount: number;
    turns: ExportedTurn[];
    verification: Record<string, unknown> | null;
}

export interface ExportedEvaluationRun {
    kind: "evaluation_run";
    id: string;
    taskId: string;
    timestamp: string;
    baseline: boolean;
    promptPreview: string;
    route: string | null;
    outcome: EvaluationRecord["outcome"];
    durationMs: number;
    error: string | null;
    sessionId: string | null;
    rexa: EvaluationRecord["rexa"];
    context: EvaluationRecord["context"];
    activity: EvaluationRecord["activity"];
    verification: EvaluationRecord["verification"];
    comparison: EvaluationRecord["comparison"];
    limitations: string[];
}

export type EvidenceTimelineEntry = ExportedEvaluationRun | ExportedSession;

export interface DevelopmentEvidenceExport {
    version: 1;
    format: "rexa-development-evidence";
    formatNotice: string;
    exportedAt: string;
    scope: {
        kind: "task" | "run" | "session";
        id: string;
    };
    provenance: EvidenceProvenance[];
    omissions: string[];
    gaps: string[];
    timeline: EvidenceTimelineEntry[];
}

export interface ExportFileResult {
    path: string;
    format: ExportFormat;
    evidence: DevelopmentEvidenceExport;
}

interface SanitizeStats {
    omittedNativeFields: number;
    truncatedItems: number;
}

/** Remove provider-native continuation metadata and private reasoning, then redact secrets. */
export function sanitizeForExport<T>(value: T, stats: SanitizeStats): T {
    const strip = (node: unknown): unknown => {
        if (Array.isArray(node)) {
            return node.map((item) => strip(item));
        }
        if (node && typeof node === "object") {
            const record = node as Record<string, unknown>;
            if (record.truncated === true) {
                stats.truncatedItems++;
            }
            const output: Record<string, unknown> = {};
            for (const [key, item] of Object.entries(record)) {
                if (OPAQUE_OR_PRIVATE_KEYS.has(key)) {
                    stats.omittedNativeFields++;
                    continue;
                }
                output[key] = strip(item);
            }
            return output;
        }
        return node;
    };
    return sanitizeStored(strip(value)) as T;
}

function exportTurn(
    message: Message,
    index: number,
    stats: SanitizeStats,
): ExportedTurn {
    const cleaned = sanitizeForExport(message, stats);
    const turn: ExportedTurn = {
        index,
        role: cleaned.role,
    };
    if (cleaned.agentName) {
        turn.agentName = cleaned.agentName;
    }
    if (cleaned.runID) {
        turn.runID = cleaned.runID;
    }
    if (cleaned.content !== undefined) {
        turn.content = cleaned.content;
    }
    if (cleaned.toolCalls?.length) {
        turn.toolCalls = cleaned.toolCalls;
    }
    if (cleaned.toolResults?.length) {
        turn.toolResults = cleaned.toolResults;
    }
    return turn;
}

function exportRun(
    run: { record: EvaluationRecord; baseline: boolean },
    stats: SanitizeStats,
): ExportedEvaluationRun {
    const cleaned = sanitizeForExport(run.record, stats);
    return {
        kind: "evaluation_run",
        id: cleaned.id,
        taskId: cleaned.taskId,
        timestamp: cleaned.createdAt,
        baseline: run.baseline,
        promptPreview: cleaned.promptPreview,
        route: cleaned.route,
        outcome: cleaned.outcome,
        durationMs: cleaned.durationMs,
        error: cleaned.error,
        sessionId: cleaned.sessionId,
        rexa: cleaned.rexa,
        context: cleaned.context,
        activity: cleaned.activity,
        verification: cleaned.verification,
        comparison: cleaned.comparison,
        limitations: cleaned.limitations,
    };
}

function exportSession(
    session: SessionRecord,
    stats: SanitizeStats,
): ExportedSession {
    return {
        kind: "session",
        sessionId: session.id,
        timestamp: session.updatedAt,
        mode: session.mode,
        status: session.status,
        turnCount: session.messages.length,
        turns: session.messages.map((message, index) =>
            exportTurn(message, index, stats),
        ),
        verification: session.verification
            ? sanitizeForExport(
                  session.verification as Record<string, unknown>,
                  stats,
              )
            : null,
    };
}

function collectRunGaps(record: EvaluationRecord, gaps: Set<string>): void {
    if (!record.sessionId) {
        gaps.add(
            `Evaluation run ${record.id} has no linked coding session (for example, a direct or research-only exchange).`,
        );
    }
    if (!record.context.workspaceState) {
        gaps.add(
            `Evaluation run ${record.id} has no recorded starting workspace fingerprint.`,
        );
    }
    if (!record.context.permissionsHash) {
        gaps.add(
            `Evaluation run ${record.id} has no stable permission policy hash (for example, session-scoped grants were active).`,
        );
    }
    if (!record.rexa.revision) {
        gaps.add(
            `Evaluation run ${record.id} has no recorded Git revision for REXA.`,
        );
    }
}

export function formatEvidenceMarkdown(
    evidence: DevelopmentEvidenceExport,
): string {
    const lines: string[] = [
        `# REXA Development Evidence Export`,
        ``,
        `- Format: \`${evidence.format}\` (v${evidence.version})`,
        `- Exported at: ${evidence.exportedAt}`,
        `- Scope: ${evidence.scope.kind} \`${evidence.scope.id}\``,
        `- Notice: ${evidence.formatNotice}`,
        ``,
        `## Provenance`,
    ];
    for (const source of evidence.provenance) {
        lines.push(
            `- [${source.available ? "available" : "missing"}] ${source.kind} \`${source.id}\` (\`${source.path}\`)${source.note ? ` — ${source.note}` : ""}`,
        );
    }
    lines.push(``, `## Omissions`);
    for (const omission of evidence.omissions) {
        lines.push(`- ${omission}`);
    }
    lines.push(``, `## Gaps and Unknowns`);
    if (!evidence.gaps.length) {
        lines.push(`- None recorded.`);
    } else {
        for (const gap of evidence.gaps) {
            lines.push(`- ${gap}`);
        }
    }
    lines.push(``, `## Chronological Timeline`);
    for (const entry of evidence.timeline) {
        if (entry.kind === "evaluation_run") {
            lines.push(
                ``,
                `### Evaluation Run \`${entry.id}\` (${entry.timestamp})`,
                `- Task: \`${entry.taskId}\`${entry.baseline ? " (baseline)" : ""}`,
                `- Route: ${entry.route ?? "unknown"} · Outcome: ${entry.outcome} · Duration: ${entry.durationMs}ms`,
                `- Prompt preview: ${entry.promptPreview}`,
                `- Provider/Model/Reasoning: ${entry.context.provider} / ${entry.context.model} / ${entry.context.reasoning} (mode: ${entry.context.mode})`,
                `- Session reference: ${entry.sessionId ?? "none"}`,
                `- Activity: ${entry.activity.modelRequests} shared-provider requests (${entry.activity.modelErrors} errors), ${entry.activity.toolResults} tool results (${entry.activity.toolFailures} failures, ${entry.activity.deniedTools} denied), ${entry.activity.guardrailBlocks} guardrail blocks`,
            );
            if (entry.error) {
                lines.push(`- Error: ${entry.error}`);
            }
            if (entry.verification) {
                lines.push(
                    `- Verification: stage=${entry.verification.stage ?? "unknown"}, repairRounds=${entry.verification.repairRounds}, latest passed=${entry.verification.latest.passed}, failed=${entry.verification.latest.failed}`,
                );
            }
        } else {
            lines.push(
                ``,
                `### Session \`${entry.sessionId}\` (updated ${entry.timestamp})`,
                `- Mode: ${entry.mode} · Status: ${entry.status} · Turns: ${entry.turnCount}`,
            );
            for (const turn of entry.turns) {
                const calls = turn.toolCalls?.length
                    ? ` [toolCalls: ${turn.toolCalls.map((call) => `${call.name}#${call.id}`).join(", ")}]`
                    : "";
                const results = turn.toolResults?.length
                    ? ` [toolResults: ${turn.toolResults.map((result) => `${result.name}#${result.callId}`).join(", ")}]`
                    : "";
                const preview = turn.content
                    ? turn.content.replace(/\s+/g, " ").slice(0, 300)
                    : "";
                lines.push(
                    `  - Turn ${turn.index} (${turn.role})${calls}${results}${preview ? `: ${preview}` : ""}`,
                );
            }
            if (entry.verification) {
                lines.push(
                    `- Recorded session verification stage: ${String(entry.verification.stage ?? "historical")}`,
                );
            }
        }
    }
    return lines.join("\n") + "\n";
}

/** Builds chronological, redacted evidence exports from existing evaluation records and sessions. */
export class EvidenceExporter {
    readonly exportDirectory: string;
    private workspace: Workspace;

    constructor(
        private evaluationStore: EvaluationStore,
        private sessionStore: SessionStore = new SessionStore(
            path.resolve(evaluationStore.directory, "../.."),
        ),
        workspace = path.resolve(evaluationStore.directory, "../.."),
    ) {
        this.workspace = new Workspace(workspace);
        this.exportDirectory = path.join(
            this.workspace.root,
            ".rexa",
            "exports",
        );
    }

    private async safeExportPath(relative = ""): Promise<string> {
        const target = await this.workspace.resolve(
            path.join(".rexa", "exports", relative),
            true,
        );
        const pieces = path
            .relative(this.workspace.root, target)
            .split(path.sep);
        let current = this.workspace.root;
        for (const piece of pieces) {
            current = path.join(current, piece);
            try {
                if ((await lstat(current)).isSymbolicLink()) {
                    throw new Error(
                        "Evidence export refuses symbolic links.",
                    );
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                    throw error;
                }
            }
        }
        return target;
    }

    private async ensureExportIgnore(): Promise<void> {
        await mkdir(await this.safeExportPath(), {
            recursive: true,
            mode: 0o700,
        });
        const ignoreFile = await this.safeExportPath(".gitignore");
        try {
            await writeFile(ignoreFile, "*\n", { flag: "wx", mode: 0o600 });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                throw error;
            }
            if ((await readFile(ignoreFile, "utf8")).trim() !== "*") {
                throw new Error(
                    "Export ignore rule was changed; inspect it before writing private evidence.",
                );
            }
        }
    }

    private async resolveTarget(target: string): Promise<{
        scope: DevelopmentEvidenceExport["scope"];
        runs: { record: EvaluationRecord; baseline: boolean }[];
        directSession?: SessionRecord;
    }> {
        if (uuidSchema.safeParse(target).success) {
            const run = await this.evaluationStore.findRun(target);
            if (run) {
                return {
                    scope: { kind: "run", id: target },
                    runs: [run],
                };
            }
            let session: SessionRecord;
            try {
                session = await this.sessionStore.load(target);
            } catch {
                throw new Error(
                    `No evaluation run or session found for ID ${target}.`,
                );
            }
            const runs = await this.evaluationStore.runsForSession(target);
            return {
                scope: { kind: "session", id: target },
                runs,
                directSession: session,
            };
        }
        taskIdSchema.parse(target);
        const runs = await this.evaluationStore.history(target);
        if (!runs.length) {
            throw new Error(`No saved evaluations found for task ${target}.`);
        }
        return {
            scope: { kind: "task", id: target },
            runs,
        };
    }

    async build(target: string): Promise<DevelopmentEvidenceExport> {
        const { scope, runs, directSession } = await this.resolveTarget(target);
        const stats: SanitizeStats = {
            omittedNativeFields: 0,
            truncatedItems: 0,
        };
        const provenance: EvidenceProvenance[] = [];
        const gaps = new Set<string>();
        const timeline: EvidenceTimelineEntry[] = [];

        const chronologicalRuns = [...runs].sort(
            (a, b) =>
                a.record.createdAt.localeCompare(b.record.createdAt) ||
                a.record.id.localeCompare(b.record.id),
        );

        const sessionIds = new Set<string>();
        for (const run of chronologicalRuns) {
            provenance.push({
                kind: "evaluation_record",
                id: run.record.id,
                path: `.rexa/past-evaluations/${run.record.taskId}/${run.record.id}/record.json`,
                available: true,
            });
            collectRunGaps(run.record, gaps);
            timeline.push(exportRun(run, stats));
            if (run.record.sessionId) {
                sessionIds.add(run.record.sessionId);
            }
        }
        if (directSession) {
            sessionIds.add(directSession.id);
        }

        const loadedSessions = new Map<string, SessionRecord>();
        if (directSession) {
            loadedSessions.set(directSession.id, directSession);
        }

        for (const sessionId of sessionIds) {
            const sessionPath = path.join(
                this.sessionStore.directory,
                `${sessionId}.jsonl`,
            );
            let session = loadedSessions.get(sessionId);
            if (!session) {
                if (!uuidSchema.safeParse(sessionId).success) {
                    provenance.push({
                        kind: "session",
                        id: sessionId,
                        path: sessionPath,
                        available: false,
                        note: "Session reference is not a valid session UUID.",
                    });
                    gaps.add(
                        `Referenced session ${sessionId} is not a valid session UUID and could not be loaded.`,
                    );
                    continue;
                }
                try {
                    session = await this.sessionStore.load(sessionId);
                } catch (error) {
                    const reason = sanitizeStored(
                        error instanceof Error ? error.message : String(error),
                    );
                    provenance.push({
                        kind: "session",
                        id: sessionId,
                        path: sessionPath,
                        available: false,
                        note: reason,
                    });
                    gaps.add(
                        `Referenced session ${sessionId} could not be loaded: ${reason}`,
                    );
                    continue;
                }
            }
            provenance.push({
                kind: "session",
                id: session.id,
                path: sessionPath,
                available: true,
            });
            timeline.push(exportSession(session, stats));
            if (session.messages.length > 0) {
                gaps.add(
                    "Session turns do not record individual per-message timestamps; turns are preserved in recorded order under the session's updatedAt timestamp.",
                );
            }
        }

        timeline.sort((left, right) => {
            const byTime = left.timestamp.localeCompare(right.timestamp);
            if (byTime !== 0) {
                return byTime;
            }
            if (left.kind !== right.kind) {
                return left.kind === "evaluation_run" ? -1 : 1;
            }
            const leftId =
                left.kind === "evaluation_run" ? left.id : left.sessionId;
            const rightId =
                right.kind === "evaluation_run" ? right.id : right.sessionId;
            return leftId.localeCompare(rightId);
        });

        const omissions: string[] = [
            "Credentials and sensitive fields were redacted using sanitizeStored and SecretScanner.",
            "Raw source files and full session snapshot histories were not duplicated; provenance paths reference the original records.",
        ];
        if (stats.omittedNativeFields > 0) {
            omissions.push(
                `Omitted provider-native continuation metadata, thought signatures, and private reasoning fields (${stats.omittedNativeFields} occurrence${stats.omittedNativeFields === 1 ? "" : "s"}).`,
            );
        } else {
            omissions.push(
                "Provider-native continuation metadata, thought signatures, and private reasoning fields are excluded from exports (0 occurrences found in source records).",
            );
        }
        if (stats.truncatedItems > 0) {
            gaps.add(
                `${stats.truncatedItems} recorded tool or debugging payload${stats.truncatedItems === 1 ? " was" : "s were"} already truncated at capture time; omitted bytes cannot be reconstructed.`,
            );
        }
        gaps.add(
            "Shared-provider request counts exclude direct supervisor/guardrail calls, transport retries, and token usage.",
        );

        return {
            version: 1,
            format: "rexa-development-evidence",
            formatNotice:
                "REXA local development-evidence export. Compact evaluation history is not a complete tool audit, and this export is not claimed to match an external competition submission schema without format confirmation.",
            exportedAt: new Date().toISOString(),
            scope,
            provenance,
            omissions,
            gaps: [...gaps],
            timeline,
        };
    }

    async exportToFile(
        target: string,
        format: ExportFormat = "json",
    ): Promise<ExportFileResult> {
        const evidence = await this.build(target);
        await this.ensureExportIgnore();
        const stamp = evidence.exportedAt.replace(/[:.]/g, "-");
        const safeId = evidence.scope.id.replace(/[^a-zA-Z0-9_-]/g, "_");
        const filename = `${evidence.scope.kind}-${safeId}-${stamp}.${format}`;
        const destination = await this.safeExportPath(filename);
        const temporary = await this.safeExportPath(
            `.pending-${randomUUID()}.tmp`,
        );
        const body =
            format === "md"
                ? formatEvidenceMarkdown(evidence)
                : JSON.stringify(evidence, null, 4) + "\n";
        try {
            await writeFile(temporary, body, { flag: "wx", mode: 0o600 });
            await rename(temporary, destination);
        } finally {
            await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") {
                    throw error;
                }
            });
        }
        return {
            path: destination,
            format,
            evidence,
        };
    }
}
