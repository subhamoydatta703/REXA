import { AgentUI } from "./AgentUI";
import { clearActiveSpinner, setCancelKeyHooks } from "./TerminalState";
import type { AgentMode } from "../agent/AgentMode";
import type { RunCallbacks } from "../agent/RunCallbacks";
import type { LLMResponse } from "../providers/LLMResponse";
import type { LocalCommands } from "./LocalCommands";
import { sanitizeStored } from "../utils/SanitizeStored";

interface AgentRunner {
    run(
        content: string,
        mode?: AgentMode,
        callbacks?: RunCallbacks,
    ): Promise<LLMResponse>;
}

export class CLI {
    constructor(
        private agent: AgentRunner,
        private commands?: LocalCommands,
        private initialMode: AgentMode = "act",
    ) {}

    async start() {
        let mode: AgentMode = this.initialMode;
        AgentUI.displayBanner(mode);
        AgentUI.displayWorkspace(process.cwd());

        while (true) {
            let userInput: string;
            try {
                const prompt = await AgentUI.getPromptInput(mode);
                userInput = prompt.value;
                mode = prompt.mode;
            } catch {
                AgentUI.renderExit();
                break;
            }

            const trimmed = userInput.trim().toLowerCase();
            // Only exit on explicit exit/quit commands
            if (["exit", "quit"].includes(trimmed)) {
                AgentUI.renderExit();
                break;
            }

            if (!trimmed) {
                continue;
            }
            if (userInput.trim().startsWith("/")) {
                try {
                    const result = await this.commands?.handle(userInput);
                    if (result) {
                        mode = result.mode ?? mode;
                        AgentUI.renderSystemNotice(result.text);
                    } else {
                        AgentUI.renderSystemNotice(
                            "Local commands are unavailable.",
                        );
                    }
                } catch (error) {
                    AgentUI.renderError(error);
                }
                continue;
            }

            await this.runTask(userInput, mode);
        }
    }

    private async runTask(userInput: string, mode: AgentMode): Promise<void> {
        const spinner = AgentUI.startSpinner();
        const cancellation = new AbortController();
        let expanded = false;
        let currentStatus = "thinking...";
        const activityLog: string[] = [];

        const recordActivity = (entry: string) => {
            const clean = sanitizeStored(entry).trim();
            if (!clean || activityLog.at(-1) === clean) {
                return;
            }
            activityLog.push(clean);
            if (expanded) {
                const wasSpinning = spinner.isSpinning;
                if (wasSpinning) spinner.stop();
                AgentUI.renderActivityLine(clean);
                if (wasSpinning && !cancellation.signal.aborted) {
                    spinner.start();
                    AgentUI.updateSpinner(spinner, currentStatus, expanded);
                }
            }
        };

        const toggleExpanded = () => {
            if (cancellation.signal.aborted) return;
            expanded = !expanded;
            const wasSpinning = spinner.isSpinning;
            if (wasSpinning) spinner.stop();
            AgentUI.renderActivityToggle(expanded);
            if (expanded) {
                for (const entry of activityLog) {
                    AgentUI.renderActivityLine(entry);
                }
            }
            if (wasSpinning) {
                spinner.start();
                AgentUI.updateSpinner(spinner, currentStatus, expanded);
            }
        };

        const cancel = () => {
            if (cancellation.signal.aborted) return;
            cancellation.abort(new Error("Task cancelled by user."));
            currentStatus = "cancelling...";
            AgentUI.updateSpinner(spinner, currentStatus, expanded);
        };
        const onRawData = (chunk: Buffer | string) => {
            const raw =
                typeof chunk === "string" ? chunk : chunk.toString("utf8");
            if (raw.includes("\x03")) {
                cancel();
                return;
            }
            if (raw.includes("\x0f")) {
                toggleExpanded();
            }
        };
        const attachRawCancel = () => {
            if (!process.stdin.isTTY) return;
            if (!process.stdin.isRaw) {
                try {
                    process.stdin.setRawMode(true);
                } catch {
                    /* Ignore if TTY cannot enter raw mode. */
                }
            }
            process.stdin.resume();
            process.stdin.on("data", onRawData);
        };
        const detachRawCancel = () => {
            if (!process.stdin.isTTY) return;
            process.stdin.off("data", onRawData);
            if (process.stdin.isRaw) {
                try {
                    process.stdin.setRawMode(false);
                } catch {
                    /* Ignore if TTY already closed. */
                }
            }
        };
        attachRawCancel();
        setCancelKeyHooks({ pause: detachRawCancel, resume: attachRawCancel });
        process.on("SIGINT", cancel);
        let streamed = false;
        const callbacks: RunCallbacks = {
            signal: cancellation.signal,
            onCommandOutput: (text) => {
                if (spinner.isSpinning) {
                    spinner.stop();
                }
                // Tool output is data; strip terminal control sequences before display.
                process.stdout.write(
                    sanitizeStored(text)
                        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
                        .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ""),
                );
            },
            onStatus: (status) => {
                if (!cancellation.signal.aborted) {
                    currentStatus = status;
                    recordActivity(status);
                    AgentUI.updateSpinner(spinner, status, expanded);
                }
            },
            onEvidence: (event) => {
                if (event.kind === "route") {
                    recordActivity(`route -> ${event.route}`);
                }
            },
            onToken: (token) => {
                if (!streamed) {
                    streamed = true;
                    AgentUI.beginStreamingResponse(spinner);
                }
                AgentUI.writeStreamingToken(token);
            },
        };

        try {
            const response = await this.agent.run(userInput, mode, callbacks);
            if (spinner.isSpinning) {
                spinner.stop();
            }
            clearActiveSpinner(spinner);
            if (streamed) {
                AgentUI.finishStreamingResponse();
            } else {
                AgentUI.renderResponse(response?.text || "");
            }
        } catch (error) {
            if (cancellation.signal.aborted) {
                if (spinner.isSpinning) {
                    spinner.stop();
                }
                clearActiveSpinner(spinner);
                AgentUI.renderSystemNotice("Cancelled.");
            } else {
                spinner.fail("Execution error.");
                clearActiveSpinner(spinner);
                AgentUI.renderError(error);
            }
        } finally {
            setCancelKeyHooks(undefined);
            detachRawCancel();
            process.off("SIGINT", cancel);
            clearActiveSpinner(spinner);
        }
    }
}
