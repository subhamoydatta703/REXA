import { input } from "@inquirer/prompts";
import chalk from "chalk";
import figlet from "figlet";
import gradient from "gradient-string";
import ora, { type Ora } from "ora";
import os from "node:os";
import path from "node:path";
import { clearActiveSpinner, setActiveSpinner } from "./TerminalState";
import { marked } from "marked";
import { markedTerminal } from "marked-terminal";
import * as readline from "node:readline";
import type { AgentMode, PromptInput } from "../agent/AgentMode";
import type { ProviderId, ProviderSettings } from "../providers/ProviderSettings";
import { providerDisplayName } from "../providers/ProviderFactory";
import { DEFAULT_GEMINI_MODEL } from "../providers/gemini/GeminiProtocol";
import packageJson from "../../package.json";

export class AgentUI {
    
    // Calm Starlight Cosmos palette: velvety nebula blues & soft lavender on deep space slate.
    private static theme = gradient(["#93C5FD", "#A5B4FC", "#C4B5FD"]);
    private static accentTheme = gradient(["#93C5FD", "#C4B5FD"]);
    private static readonly cosmosAccent = chalk.hex("#A5B4FC");
    private static readonly muted = chalk.hex("#7E8AA8");
    private static readonly subtle = chalk.hex("#4C5574");
    private static readonly softWhite = chalk.hex("#E2E8F0");
    static readonly packageVersion = packageJson.version;
    private static readonly displayVersion = `v${packageJson.version.split(".")[0] || "3"}`;
    private static activeProvider: ProviderId = "gemini";
    private static activeSettings: ProviderSettings = {
        provider: "gemini",
        model: DEFAULT_GEMINI_MODEL,
        reasoning: "default",
    };

    static setActiveProvider(provider: ProviderId): void {
        this.activeProvider = provider;
        this.activeSettings = { ...this.activeSettings, provider };
    }

    static setActiveSettings(settings: ProviderSettings): void {
        this.activeProvider = settings.provider;
        this.activeSettings = { ...settings };
    }

    static formatActiveSettings(settings: ProviderSettings = this.activeSettings): string {
        return `Provider: ${providerDisplayName(settings.provider)} | Model: ${settings.model} | Reasoning: ${settings.reasoning}`;
    }

    private static readonly ansiPattern = /\x1b\[[0-9;]*m/g;
    private static markdownConfigured = false;
    private static streamingBuffer = "";
    // Number of terminal rows between the banner's mode row and the prompt.
    // It changes only when the workspace warning is displayed.
    private static headerToPromptRows = 6;

    private static visibleLength(value: string): number {
        return Array.from(value.replace(this.ansiPattern, "")).length;
    }

    private static truncateToWidth(value: string, width: number): string {
        if (width <= 0) return "";
        if (value.length <= width) return value;
        return width === 1 ? "…" : `…${value.slice(-(width - 1))}`;
    }

    private static splitIntoDisplayLines(value: string, width: number): string[] {
        const safeWidth = Math.max(1, width);
        const lines: string[] = [];

        for (const sourceLine of value.split("\n")) {
            const characters = Array.from(sourceLine);
            if (characters.length === 0) {
                lines.push("");
                continue;
            }
            for (let index = 0; index < characters.length; index += safeWidth) {
                lines.push(characters.slice(index, index + safeWidth).join(""));
            }
        }

        return lines.length > 0 ? lines : [""];
    }

    private static configureMarkdown(): void {
        if (this.markdownConfigured) return;
        marked.use(markedTerminal({ showSectionPrefix: false }));
        this.markdownConfigured = true;
    }

    /** Wrap styled output without deleting its ANSI SGR sequences. */
    private static wrapStyledLine(line: string, width: number): string[] {
        if (!line || width <= 0) return [line];

        const chunks: string[] = [];
        let chunk = "";
        let visible = 0;
        let styleHistory = "";
        const tokens = line.split(/(\x1b\[[0-9;]*m)/g).filter(Boolean);

        const pushChunk = () => {
            chunks.push(`${chunk}\x1b[0m`);
            chunk = styleHistory;
            visible = 0;
        };

        for (const token of tokens) {
            if (this.ansiPattern.test(token)) {
                this.ansiPattern.lastIndex = 0;
                chunk += token;
                styleHistory += token;
                continue;
            }
            for (const character of Array.from(token)) {
                if (visible >= width) pushChunk();
                chunk += character;
                visible++;
            }
        }

        chunks.push(`${chunk}\x1b[0m`);
        return chunks;
    }

    static formatResponseModelTag(settings: ProviderSettings = this.activeSettings): string {
        return settings.reasoning === "default"
            ? settings.model
            : `${settings.model} (${settings.reasoning})`;
    }

    private static printResponseHeader(): void {
        console.log("");
        const now = new Date();
        const time = this.muted(`${now.getHours().toString().padStart(2, "0")}:${now.getMinutes().toString().padStart(2, "0")}`);
        const modelTag = this.muted(this.formatResponseModelTag());
        console.log("  " + this.softWhite.bold("rexa") + this.subtle(" · ") + modelTag + this.subtle(" · ") + time);
        console.log("");
    }

    private static printMarkdownLine(line: string): void {
        const gutter = "  ▎ ";
        const displayWidth = Math.max(1, (process.stdout.columns || 100) - this.visibleLength(gutter));
        const rendered = (marked(line) as string).trimEnd();
        for (const renderedLine of rendered.split("\n")) {
            for (const chunk of this.wrapStyledLine(renderedLine, displayWidth)) {
                console.log(chalk.hex("#3B3B4F")(gutter) + chunk);
            }
        }
    }

    private static buildHeaderLine(mode: AgentMode): { line: string } {
        const modeLabel = (target: AgentMode) => {
            if (target !== mode) {
                return this.muted(target.toUpperCase());
            }
            return target === "act"
                ? chalk.hex("#6EE7B7").bold("ACT")
                : chalk.hex("#FCD34D").bold("PLAN");
        };
        const line =
            "  " +
            this.softWhite.bold(`REXA ${this.displayVersion}`) +
            this.subtle(" · ") +
            this.cosmosAccent("COSMOS") +
            this.subtle("   │   ") +
            modeLabel("plan") +
            this.subtle(" / ") +
            modeLabel("act") +
            this.muted("  (Tab)");
        return { line };
    }

    private static displayHeader(mode: AgentMode = "act"): void {
        console.log(this.buildHeaderLine(mode).line);
    }

    private static updateHeaderMode(mode: AgentMode, composerContentRows: number = 0): void {
        const { line } = this.buildHeaderLine(mode);

        // Do not rely on ANSI cursor-save slots: Windows terminals may share
        // them. Address the known header row relative to the input instead.
        const rowsToHeader = this.headerToPromptRows + composerContentRows;
        process.stdout.write(
            `\x1b[?2026h\x1b[?25l\x1b[${rowsToHeader}A\r\x1b[2K${line}\x1b[${rowsToHeader}B\r\x1b[?25h\x1b[?2026l`,
        );
    }

    private static getErrorMessage(error: unknown): string {
        const details = error && typeof error === "object" ? error as Record<string, unknown> : {};
        const nested = details.error && typeof details.error === "object"
            ? details.error as Record<string, unknown>
            : {};
        const message = [details.message, nested.message]
            .filter((value): value is string => typeof value === "string")
            .join(" ")
            .toLowerCase();
        const status = details.status ?? details.statusCode ?? details.code ?? nested.status ?? nested.code;

        const providerName = providerDisplayName(this.activeProvider);
        const keyCommand =
            this.activeProvider === "gemini"
                ? "rexa config set-key"
                : `rexa config set-provider-key ${this.activeProvider}`;

        if (status === 401 || status === 403 || /api[_ ]key|unauthenticated|permission denied|authentication failed/.test(message)) {
            return `Looks like your ${providerName} API key isn't working or expired. Run '${keyCommand}' to update it, bro.`;
        }
        if (status === 429 || /rate limit|resource exhausted|quota exceeded/.test(message)) {
            return `Hold up, ${providerName} hit a rate limit. Give it a moment, then try again, bro.`;
        }
        if (status === 503 || status === 529 || /high demand|overloaded|service unavailable|temporarily unavailable/.test(message)) {
            return `${providerName} is under heavy load right now. Give it a sec and run that again, bro.`;
        }
        if (status === 504 || /timed out|deadline exceeded/.test(message)) {
            return `${providerName} took too long to answer. Give it another shot, bro.`;
        }
        if (/fetch failed|network error|econnrefused|enotfound|ehostunreach|connection (?:refused|reset)/.test(message)) {
            return `Can't connect to ${providerName} right now. Check your internet connection or VPN and let's try again.`;
        }
        if (/model.*not found|unsupported model|invalid model|model unavailable/.test(message)) {
            return `${providerName} couldn't find that model. Double-check the model name in your config, bro.`;
        }
        if (/context|token limit|input token count/.test(message)) {
            return "This conversation got too long for the model. Start a fresh session or trim the history, bro.";
        }
        if (/potential secret detected|input too long|guardrail returned an invalid classification/.test(message)) {
            return error instanceof Error ? error.message : "That request was blocked by a safety check.";
        }

        return "Ran into a bump while processing that. Lemme know if you want me to try again.";
    }

    // Renders clear screen, framed ASCII logo, and the CLI status strip.
    static displayBanner(mode: AgentMode = "act"): void {
        console.clear();
        const asciiLogo = figlet.textSync("REXA", { font: "ANSI Regular" }).trimEnd();
        const logoLines = asciiLogo.split("\n");
        const logoWidth = Math.max(...logoLines.map((line) => line.length));
        const logoBorder = "─".repeat(logoWidth + 4);

        // The wordmark gets its own frame so the heavier glyphs read clearly
        // at a glance while retaining the existing yellow-to-gray gradient.
        console.log("");
        for (const line of logoLines) {
            console.log("  " + this.theme(line.padEnd(logoWidth)));
        }
        console.log("");
        this.displayHeader(mode);
        console.log(
            "  " + this.muted("/model  /provider  /reasoning  /help"),
        );
        console.log("");
        console.log(
            "  " +
                this.cosmosAccent("❯ ") +
                this.muted("Yo, it's me... ") +
                this.softWhite("REXA") +
                this.muted(". What's the plan?"),
        );
        console.log("");
    }

    /** Make the sandbox's host-file boundary visible before the agent starts. */
    static displayWorkspace(workspace: string): void {
        const resolved = path.resolve(workspace);
        const home = path.resolve(os.homedir());
        const isBroadWorkspace = resolved === home || resolved === path.parse(resolved).root;
        this.headerToPromptRows = isBroadWorkspace ? 7 : 6;

        if (isBroadWorkspace) {
            console.log(chalk.hex("#FCD34D")("  Note: start REXA inside a project folder, not your home or drive root."));
        }
        console.log("");
    }

    //   Prompt for user input
    
    static async getPromptInput(initialMode: AgentMode): Promise<PromptInput> {
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
            const value = await input({
                message: chalk.cyan.bold(" ❯"),
                theme: { prefix: "" },
            });
            return { value, mode: initialMode };
        }

        return new Promise((resolve, reject) => {
            const stdin = process.stdin;
            const stdout = process.stdout;
            const wasRaw = stdin.isRaw;
            let mode = initialMode;
            let value = "";
            let previousContentRows = 0;

            const composer = () => {
                const terminalWidth = stdout.columns || 100;
                const indent = "  ";
                const innerWidth = Math.max(32, terminalWidth - 6);
                const textWidth = Math.max(1, innerWidth - 3);
                const contentLines = this.splitIntoDisplayLines(value, textWidth);
                const borderColor = mode === "act"
                    ? this.subtle
                    : chalk.hex("#92702B");
                const modeBadge = mode === "act"
                    ? chalk.hex("#6EE7B7")("ACT")
                    : chalk.hex("#FCD34D")("PLAN");
                const modelInfo = ` ${providerDisplayName(this.activeSettings.provider)} · ${this.activeSettings.model} · ${this.activeSettings.reasoning} `;
                const labelRaw = ` ${mode.toUpperCase()} ·${modelInfo}`;
                const labelText = this.truncateToWidth(labelRaw, Math.max(0, innerWidth - 6));
                const styledLabel = labelText === labelRaw
                    ? " " + modeBadge + this.subtle(" ·") + this.muted(modelInfo)
                    : this.muted(labelText);
                const rightFill = Math.max(0, innerWidth - 2 - labelText.length);
                const top =
                    indent +
                    borderColor("╭──") +
                    styledLabel +
                    borderColor("─".repeat(rightFill)) +
                    borderColor("╮");
                const bottom = indent + borderColor(`╰${"─".repeat(innerWidth)}╯`);
                const rows = contentLines.map((line, index) => {
                    const prefix = index === 0
                        ? this.cosmosAccent(" ❯ ")
                        : "   ";
                    const padding = " ".repeat(Math.max(0, textWidth - this.visibleLength(line)));
                    return indent + borderColor("│") + prefix + line + padding + borderColor("│");
                });

                return { top, rows, bottom, contentRows: contentLines.length, currentLine: contentLines.at(-1) || "" };
            };

            const erasePreviousComposer = () => {
                if (previousContentRows === 0) return;

                // Build one atomic sequence so the box clears in a single frame.
                const totalRows = previousContentRows + 2;
                let seq = "\x1b[?2026h\x1b[?25l";
                seq += `\x1b[${previousContentRows}A\r`;
                for (let index = 0; index < totalRows; index++) {
                    seq += "\x1b[2K";
                    if (index < totalRows - 1) seq += "\x1b[1B\r";
                }
                seq += `\x1b[${totalRows - 1}A\r`;
                seq += "\x1b[?25h\x1b[?2026l";
                stdout.write(seq);
            };

            const render = () => {
                const view = composer();
                const lines = [view.top, ...view.rows, view.bottom];
                const prevTotalRows = previousContentRows > 0 ? previousContentRows + 2 : 0;

                // Single synchronized write with cursor hidden prevents visible blank frames.
                let frame = "\x1b[?2026h\x1b[?25l";
                if (previousContentRows > 0) {
                    frame += `\x1b[${previousContentRows}A\r`;
                }
                for (let index = 0; index < lines.length; index++) {
                    frame += `\x1b[2K${lines[index]}`;
                    if (index < lines.length - 1) {
                        frame += "\n";
                    }
                }
                // Clear any extra trailing rows left behind when multi-line input shrinks.
                const extraRows = prevTotalRows - lines.length;
                if (extraRows > 0) {
                    for (let index = 0; index < extraRows; index++) {
                        frame += "\n\x1b[2K";
                    }
                    frame += `\x1b[${extraRows}A\r`;
                }

                // Return from the lower border to the final editable row and
                // put the cursor immediately after the user's final character.
                const cursorColumn = 6 + this.visibleLength(view.currentLine);
                frame += `\x1b[1A\r\x1b[${cursorColumn}C`;
                frame += "\x1b[?25h\x1b[?2026l";

                stdout.write(frame);
                previousContentRows = view.contentRows;
            };

            const cleanup = () => {
                stdin.off("data", onData);
                if (!wasRaw) {
                    try {
                        stdin.setRawMode(false);
                    } catch {
                        /* Ignore if TTY already closed. */
                    }
                }
                stdin.pause();
            };

            const onData = (chunk: Buffer | string) => {
                const raw = typeof chunk === "string" ? chunk : chunk.toString("utf8");
                if (!raw) return;

                // Handle pasted multi-character input and individual keys cleanly.
                let index = 0;
                let changed = false;
                while (index < raw.length) {
                    const ch = raw[index]!;

                    // Ctrl+C
                    if (ch === "\x03") {
                        cleanup();
                        stdout.write("\x1b[1B\r\n");
                        reject(new Error("Prompt cancelled."));
                        return;
                    }

                    // Escape sequences (arrow keys, Shift+Enter CSI-u, bracketed paste, etc.)
                    if (ch === "\x1b") {
                        const rest = raw.slice(index);
                        if (rest.startsWith("\x1b[13;2u")) {
                            value += "\n";
                            changed = true;
                            index += 7;
                            continue;
                        }
                        const csi = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(rest);
                        if (csi) {
                            index += csi[0].length;
                            continue;
                        }
                        const ss3 = /^\x1bO./.exec(rest);
                        if (ss3) {
                            index += ss3[0].length;
                            continue;
                        }
                        index += 1;
                        continue;
                    }

                    // Tab switches PLAN / ACT
                    if (ch === "\t") {
                        mode = mode === "plan" ? "act" : "plan";
                        this.updateHeaderMode(mode, previousContentRows);
                        changed = true;
                        index += 1;
                        continue;
                    }

                    // Ctrl+J inserts newline
                    if (ch === "\n") {
                        value += "\n";
                        changed = true;
                        index += 1;
                        continue;
                    }

                    // Enter submits
                    if (ch === "\r") {
                        cleanup();
                        // Collapse the input box into a clean submitted prompt line so
                        // only one active composer box appears at a time.
                        erasePreviousComposer();
                        if (value.trim()) {
                            const submittedLines = value.split("\n");
                            for (const [lineIndex, line] of submittedLines.entries()) {
                                const prefix = lineIndex === 0
                                    ? this.cosmosAccent("  ❯ ")
                                    : "    ";
                                stdout.write(`${prefix}${this.softWhite(line)}\n`);
                            }
                        }
                        resolve({ value, mode });
                        return;
                    }

                    // Backspace (DEL 0x7f or BS 0x08)
                    if (ch === "\x7f" || ch === "\x08") {
                        value = Array.from(value).slice(0, -1).join("");
                        changed = true;
                        index += 1;
                        continue;
                    }

                    // Ignore other control characters
                    if (ch.charCodeAt(0) < 0x20) {
                        index += 1;
                        continue;
                    }

                    // Printable character (preserve surrogate pairs)
                    const codePoint = raw.codePointAt(index)!;
                    const glyph = String.fromCodePoint(codePoint);
                    value += glyph;
                    changed = true;
                    index += glyph.length;
                }

                if (changed) {
                    render();
                }
            };

            // Reset raw mode explicitly so ConPTY on Windows always resumes input
            // cleanly after @inquirer/prompts (select/password) or SIGINT (Ctrl+C).
            try {
                stdin.setRawMode(false);
                stdin.setRawMode(true);
            } catch {
                /* Fallback if already in raw mode. */
            }
            stdin.resume();
            stdin.on("data", onData);
            render();
        });
    }

    // Creates and starts a processing spinner
    
    static startSpinner(): Ora {
        const spinner = ora({
            text: chalk.gray("thinking..."),
            spinner: "dots",
            prefixText: " ",
            discardStdin: false,
        }).start();
        setActiveSpinner(spinner);
        return spinner;
    }

    
    static updateSpinner(spinner: Ora, status: string, expanded = false): void {
        if (!spinner.isSpinning) return;
        const toolStatus = /^(\[[^\]]+\])(.*)$/.exec(status);
        const body = toolStatus
            ? this.cosmosAccent(toolStatus[1] || "") + this.muted(toolStatus[2] || "")
            : this.muted(status);
        const hint = this.subtle(
            expanded ? "  (Ctrl+O collapse)" : "  (Ctrl+O details)",
        );
        spinner.text = body + hint;
    }

    static renderActivityLine(line: string): void {
        const toolStatus = /^(\[[^\]]+\])(.*)$/.exec(line);
        const formatted = toolStatus
            ? this.cosmosAccent(toolStatus[1] || "") + this.muted(toolStatus[2] || "")
            : this.muted(line);
        console.log("  " + this.subtle("│ ") + formatted);
    }

    static renderActivityToggle(expanded: boolean): void {
        console.log(
            "  " +
                this.subtle(
                    expanded
                        ? "▾ Activity (Ctrl+O to collapse)"
                        : "▸ Activity collapsed (Ctrl+O to expand)",
                ),
        );
    }

    static beginStreamingResponse(spinner: Ora): void {
        if (spinner.isSpinning) spinner.stop();
        clearActiveSpinner(spinner);
        this.configureMarkdown();
        this.streamingBuffer = "";
        this.printResponseHeader();
    }

    /** Render complete Markdown lines only, preventing raw syntax from flashing. */
    static writeStreamingToken(token: string): void {
        this.streamingBuffer += token;
        let newlineIndex = this.streamingBuffer.indexOf("\n");
        while (newlineIndex >= 0) {
            const line = this.streamingBuffer.slice(0, newlineIndex).replace(/\r$/, "");
            this.streamingBuffer = this.streamingBuffer.slice(newlineIndex + 1);
            this.printMarkdownLine(line);
            newlineIndex = this.streamingBuffer.indexOf("\n");
        }
    }

    static finishStreamingResponse(): void {
        if (this.streamingBuffer) this.printMarkdownLine(this.streamingBuffer);
        this.streamingBuffer = "";
        console.log("");
    }

    //   Renders the agent's response 
    
    static renderResponse(text: string): void {
        const cleaned = text?.trim();
        if (!cleaned) return;

        // Set up marked to render markdown for the terminal (marked-terminal v7+ API)
        this.configureMarkdown();

        const gutter = "  ▎ ";
        const displayWidth = Math.max(1, (process.stdout.columns || 100) - gutter.length);
        const wrapPlainLine = (line: string): string[] => {
            const chunks: string[] = [];
            let remaining = line;
            while (remaining.length > displayWidth) {
                let breakAt = remaining.lastIndexOf(" ", displayWidth);
                if (breakAt <= 0) breakAt = displayWidth;
                chunks.push(remaining.slice(0, breakAt));
                remaining = remaining.slice(breakAt).trimStart();
            }
            chunks.push(remaining);
            return chunks;
        };

        console.log("");

        const now = new Date();
        const time = this.muted(`${now.getHours().toString().padStart(2, "0")}:${now.getMinutes().toString().padStart(2, "0")}`);
        const modelTag = this.muted(this.formatResponseModelTag());
        console.log("  " + this.softWhite.bold("rexa") + this.subtle(" · ") + modelTag + this.subtle(" · ") + time);
        console.log("");

        // Render markdown first, then wrap each output line
        const rendered = (marked(cleaned) as string).trimEnd();
        const lines = rendered.split("\n");
        for (const line of lines) {
            // marked-terminal embeds ANSI styling; wrap while retaining it.
            for (const chunk of this.wrapStyledLine(line, displayWidth)) {
                console.log(chalk.hex("#3B3B4F")(gutter) + chunk);
            }
        }

        console.log("");
    }

    /** Render local slash-command output without an AI model response header. */
    static renderSystemNotice(text: string): void {
        const cleaned = text?.trim();
        if (!cleaned) return;
        console.log("");
        for (const line of cleaned.split("\n")) {
            console.log("  " + this.muted(line));
        }
        console.log("");
    }

    // Renders exit / termination message.
    
    static renderExit(): void {
        console.log("");
        console.log(chalk.gray("  peace out."));
        console.log("");
    }

    
    static renderError(error: unknown): void {
        const message = this.getErrorMessage(error);
        console.log("");
        console.log("  " + this.accentTheme("rexa") + chalk.gray(" · ") + chalk.yellow(message));
        if (process.env.LOG_LEVEL === "debug" && error instanceof Error && error.stack) {
            console.log(chalk.gray(`\n${error.stack}`));
        }
        console.log("");
    }

}
