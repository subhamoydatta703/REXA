import { password, select, Separator } from "@inquirer/prompts";
import { resumeRawInput, suspendRawInput } from "./TerminalState";
import { ModelCatalog } from "../providers/ModelCatalog";
import { providerDisplayName } from "../providers/ProviderFactory";
import type { ProviderManager } from "../providers/ProviderManager";
import {
    parseProviderId,
    type ModelDefinition,
    type ProviderId,
    type ProviderPreferences,
    type ProviderSettings,
    type ReasoningLevel,
} from "../providers/ProviderSettings";
import { DEFAULT_GEMINI_MODEL } from "../providers/gemini/GeminiProtocol";

export type MenuChoice<T> = { name: string; value: T } | Separator;

export interface ProviderCommandDependencies {
    providerManager: Pick<
        ProviderManager,
        "getSettings" | "select" | "isTaskActive"
    >;
    interactive: boolean;
    getPreferences: () => Promise<ProviderPreferences>;
    getKey: (provider: ProviderId) => Promise<string | undefined>;
    readKey?: (provider: ProviderId) => Promise<string>;
    saveKey: (provider: ProviderId, key: string) => Promise<void>;
    saveSettings: (settings: ProviderSettings) => Promise<unknown>;
    choose?: <T>(
        message: string,
        choices: MenuChoice<T>[],
    ) => Promise<T>;
    onSettingsChanged?: (settings: ProviderSettings) => void;
}

const ALL_PROVIDERS: readonly ProviderId[] = ["gemini", "openai", "anthropic"];

export function formatActiveProviderLine(settings: ProviderSettings): string {
    return `Provider: ${providerDisplayName(settings.provider)} | Model: ${settings.model} | Reasoning: ${settings.reasoning}`;
}

/**
 * Shared startup selection precedence:
 * 1. Explicit startup CLI flags (--provider, --model, --reasoning)
 * 2. Resumed session's saved provider selection (on --continue / --resume)
 * 3. Saved global defaults (preferences.active)
 * 4. First-run default (Gemini)
 */
export function resolveStartupSelection(
    flags: { provider?: string; model?: string; reasoning?: string },
    preferences: ProviderPreferences,
    catalog = new ModelCatalog(),
    resumedSelection?: ProviderSettings,
): ProviderSettings {
    const base: ProviderSettings = resumedSelection ??
        preferences.active ?? {
            provider: "gemini",
            model: DEFAULT_GEMINI_MODEL,
            reasoning: "default",
        };
    const provider: ProviderId = flags.provider
        ? parseProviderId(flags.provider)
        : base.provider;
    const remembered =
        provider === base.provider
            ? base
            : preferences.remembered[provider];
    const model =
        flags.model ??
        remembered?.model ??
        catalog.list(provider)[0]?.id;
    let reasoning = flags.reasoning ?? remembered?.reasoning ?? "default";
    if (
        flags.model &&
        flags.model !== remembered?.model &&
        !flags.reasoning
    ) {
        const capability = catalog
            .list(provider)
            .find((entry) => entry.id === model);
        const supported = capability?.reasoning.levels.some(
            (level) => level === reasoning,
        );
        if (reasoning !== "default" && !supported) {
            reasoning = "default";
        }
    }
    return catalog.validateSettings({
        provider,
        model,
        reasoning,
    });
}

function buildReasoningChoices(
    model: ModelDefinition,
    currentReasoning: ReasoningLevel,
): { name: string; value: ReasoningLevel }[] {
    const defaultHint = model.reasoning.documentedDefault
        ? ` (documented default: ${model.reasoning.documentedDefault})`
        : "";
    const choices: { name: string; value: ReasoningLevel }[] = [
        {
            name: `default — omit override${defaultHint}${currentReasoning === "default" ? " [active]" : ""}`,
            value: "default",
        },
    ];
    for (const level of model.reasoning.levels) {
        choices.push({
            name: `${level}${currentReasoning === level ? " [active]" : ""}`,
            value: level,
        });
    }
    return choices;
}

/** Handles /provider, /model (with reasoning submenu), and /reasoning chat commands. */
export class ProviderCommands {
    private readKey: (provider: ProviderId) => Promise<string>;
    private choose: <T>(
        message: string,
        choices: MenuChoice<T>[],
    ) => Promise<T>;

    constructor(
        private deps: ProviderCommandDependencies,
        private catalog = new ModelCatalog(),
    ) {
        this.readKey =
            deps.readKey ??
            (async (provider) => {
                suspendRawInput();
                try {
                    return await password({
                        message: `Enter your ${providerDisplayName(provider)} API key:`,
                        mask: "*",
                    });
                } finally {
                    resumeRawInput();
                }
            });
        this.choose =
            deps.choose ??
            (async (message, choices) => {
                suspendRawInput();
                try {
                    return await select({
                        message,
                        choices,
                        loop: false,
                        pageSize: 18,
                    });
                } finally {
                    resumeRawInput();
                }
            });
    }

    async restoreSessionSelection(
        selection?: ProviderSettings,
    ): Promise<string | null> {
        if (!selection) {
            return null;
        }
        const current = this.deps.providerManager.getSettings();
        if (
            current.provider === selection.provider &&
            current.model === selection.model &&
            current.reasoning === selection.reasoning
        ) {
            return null;
        }
        try {
            const validated = this.catalog.validateSettings(selection);
            const applied = await this.deps.providerManager.select(validated);
            this.deps.onSettingsChanged?.(applied);
            return `Restored session selection: ${formatActiveProviderLine(applied)}.`;
        } catch (error) {
            const reason =
                error instanceof Error ? error.message : String(error);
            return `Could not restore saved session selection (${formatActiveProviderLine(selection)}): ${reason} Staying on ${formatActiveProviderLine(current)}; cross-provider handoff will strip incompatible native metadata.`;
        }
    }

    async handle(command: string, argument?: string): Promise<string | null> {
        const normalized =
            command === "/models"
                ? "/model"
                : command === "/providers"
                  ? "/provider"
                  : command;
        if (!["/provider", "/model", "/reasoning"].includes(normalized)) {
            return null;
        }
        if (this.deps.providerManager.isTaskActive()) {
            throw new Error(
                "Cannot change provider, model, or reasoning while a task is running. Wait for the current task to finish.",
            );
        }
        if (normalized === "/provider") {
            return this.handleProvider(argument);
        }
        if (normalized === "/model") {
            return this.handleModel(argument);
        }
        return this.handleReasoning(argument);
    }

    private async applyAndSave(
        candidate: ProviderSettings,
    ): Promise<ProviderSettings> {
        const validated = this.catalog.validateSettings(candidate);
        await this.deps.saveSettings(validated);
        const applied = await this.deps.providerManager.select(validated);
        this.deps.onSettingsChanged?.(applied);
        return applied;
    }

    private async ensureProviderKey(
        provider: ProviderId,
    ): Promise<"ready" | "cancelled"> {
        const existing = await this.deps.getKey(provider);
        if (existing && existing.trim()) {
            return "ready";
        }
        if (!this.deps.interactive) {
            throw new Error(
                `Missing ${providerDisplayName(provider)} API key. Run 'rexa config set-provider-key ${provider}' in an interactive terminal or set its environment variable.`,
            );
        }
        let entered: string;
        try {
            entered = (await this.readKey(provider)).trim();
        } catch {
            return "cancelled";
        }
        if (!entered) {
            return "cancelled";
        }
        await this.deps.saveKey(provider, entered);
        return "ready";
    }

    private async handleProvider(argument?: string): Promise<string> {
        const current = this.deps.providerManager.getSettings();
        let targetProvider: ProviderId;
        if (argument) {
            targetProvider = parseProviderId(argument);
        } else {
            if (!this.deps.interactive) {
                throw new Error(
                    "Interactive /provider menu requires a terminal. Use /provider <gemini|openai|anthropic|claude>.",
                );
            }
            const choices: { name: string; value: ProviderId }[] = [];
            for (const provider of ALL_PROVIDERS) {
                const configured = Boolean(
                    (await this.deps.getKey(provider))?.trim(),
                );
                const status = configured ? "configured" : "not configured";
                const marker = provider === current.provider ? " [active]" : "";
                choices.push({
                    name: `${providerDisplayName(provider)} (${status})${marker}`,
                    value: provider,
                });
            }
            try {
                targetProvider = await this.choose(
                    "Provider",
                    choices,
                );
            } catch {
                return "Provider selection cancelled. Active settings unchanged.";
            }
        }

        const preferences = await this.deps.getPreferences();
        const remembered = preferences.remembered[targetProvider];
        const model =
            remembered?.model ?? this.catalog.list(targetProvider)[0]?.id;
        const reasoning = remembered?.reasoning ?? "default";
        const candidate = this.catalog.validateSettings({
            provider: targetProvider,
            model,
            reasoning,
        });

        const keyStatus = await this.ensureProviderKey(targetProvider);
        if (keyStatus === "cancelled") {
            return "Provider setup cancelled. Active settings unchanged.";
        }

        const applied = await this.applyAndSave(candidate);
        return `Switched active settings.\n${formatActiveProviderLine(applied)}`;
    }

    private allCatalogModels(): ModelDefinition[] {
        return ALL_PROVIDERS.flatMap((provider) => this.catalog.list(provider));
    }

    private async handleModel(argument?: string): Promise<string> {
        const current = this.deps.providerManager.getSettings();
        const allModels = this.allCatalogModels();
        if (!allModels.length) {
            throw new Error("No supported coding models found in catalog.");
        }

        if (argument) {
            const target =
                this.catalog
                    .list(current.provider)
                    .find((entry) => entry.id === argument) ??
                allModels.find((entry) => entry.id === argument);
            if (!target) {
                const supported = allModels.map((entry) => entry.id).join(", ");
                throw new Error(
                    `Unknown model '${argument}'. Supported models: ${supported}.`,
                );
            }
            const keyStatus = await this.ensureProviderKey(target.provider);
            if (keyStatus === "cancelled") {
                return "Model setup cancelled. Active settings unchanged.";
            }
            let reasoning: ReasoningLevel =
                target.provider === current.provider
                    ? current.reasoning
                    : "default";
            let note = "";
            if (
                reasoning !== "default" &&
                (target.reasoning.kind === "fixed" ||
                    !target.reasoning.levels.includes(reasoning))
            ) {
                reasoning = "default";
                note =
                    target.reasoning.kind === "fixed"
                        ? `\nReasoning reset to default because ${target.id} has fixed thinking behavior.`
                        : `\nReasoning reset to default because ${target.id} does not support '${current.reasoning}'.`;
            }
            const applied = await this.applyAndSave({
                provider: target.provider,
                model: target.id,
                reasoning,
            });
            return `Updated model.\n${formatActiveProviderLine(applied)}${note}`;
        }

        if (!this.deps.interactive) {
            throw new Error(
                "Interactive /model menu requires a terminal. Use /model <model-id>.",
            );
        }

        const groupedChoices: MenuChoice<string>[] = [];
        for (const provider of ALL_PROVIDERS) {
            const providerModels = this.catalog.list(provider);
            if (!providerModels.length) {
                continue;
            }
            const configured = Boolean(
                (await this.deps.getKey(provider))?.trim(),
            );
            const status = configured ? "configured" : "not configured";
            groupedChoices.push(
                new Separator(
                    `── ${providerDisplayName(provider)} (${status}) ──`,
                ),
            );
            for (const entry of providerModels) {
                const active =
                    entry.provider === current.provider &&
                    entry.id === current.model
                        ? " [active]"
                        : "";
                groupedChoices.push({
                    name: `${entry.displayName} (${entry.id})${active}`,
                    value: `${entry.provider}/${entry.id}`,
                });
            }
        }

        let selectedModel: ModelDefinition;
        try {
            const selectedKey = await this.choose(
                "Model",
                groupedChoices,
            );
            const match = allModels.find(
                (entry) =>
                    `${entry.provider}/${entry.id}` === selectedKey ||
                    entry.id === selectedKey,
            );
            if (!match) {
                throw new Error(`Unknown model selection: ${selectedKey}`);
            }
            selectedModel = match;
        } catch {
            return "Model selection cancelled. Active settings unchanged.";
        }

        const keyStatus = await this.ensureProviderKey(selectedModel.provider);
        if (keyStatus === "cancelled") {
            return "Model setup cancelled. Active settings unchanged.";
        }

        let selectedReasoning: ReasoningLevel = "default";
        let note = "";
        if (
            selectedModel.reasoning.kind === "fixed" ||
            selectedModel.reasoning.levels.length === 0
        ) {
            note = `\n${selectedModel.id} has fixed thinking behavior; reasoning effort cannot be changed.`;
        } else {
            const currentEffort =
                selectedModel.provider === current.provider &&
                selectedModel.id === current.model &&
                (current.reasoning === "default" ||
                    selectedModel.reasoning.levels.includes(current.reasoning))
                    ? current.reasoning
                    : "default";
            try {
                selectedReasoning = await this.choose(
                    `Reasoning (${selectedModel.id})`,
                    buildReasoningChoices(selectedModel, currentEffort),
                );
            } catch {
                return "Reasoning selection cancelled. Active settings unchanged.";
            }
        }

        const applied = await this.applyAndSave({
            provider: selectedModel.provider,
            model: selectedModel.id,
            reasoning: selectedReasoning,
        });
        return `Updated model.\n${formatActiveProviderLine(applied)}${note}`;
    }

    private async handleReasoning(argument?: string): Promise<string> {
        const current = this.deps.providerManager.getSettings();
        const model = this.catalog
            .list(current.provider)
            .find((entry) => entry.id === current.model);
        if (!model) {
            throw new Error(
                `Active model '${current.model}' is not in the ${providerDisplayName(current.provider)} catalog.`,
            );
        }
        if (
            model.reasoning.kind === "fixed" ||
            model.reasoning.levels.length === 0
        ) {
            if (argument && argument.toLowerCase() !== "default") {
                throw new Error(
                    `Model ${model.id} has fixed thinking behavior and does not support reasoning level '${argument}'.`,
                );
            }
            return `Model ${model.id} has fixed thinking behavior; reasoning effort cannot be changed.\n${formatActiveProviderLine(current)}`;
        }

        let targetReasoning: ReasoningLevel;
        if (argument) {
            const normalized = argument.trim().toLowerCase();
            if (
                normalized !== "default" &&
                !model.reasoning.levels.includes(
                    normalized as Exclude<ReasoningLevel, "default">,
                )
            ) {
                throw new Error(
                    `Unsupported reasoning level '${argument}' for ${model.id}. Supported: default, ${model.reasoning.levels.join(", ")}.`,
                );
            }
            targetReasoning = normalized as ReasoningLevel;
        } else {
            if (!this.deps.interactive) {
                throw new Error(
                    `Interactive /reasoning menu requires a terminal. Use /reasoning <default|${model.reasoning.levels.join("|")}>.`,
                );
            }
            try {
                targetReasoning = await this.choose(
                    `Reasoning (${model.id})`,
                    buildReasoningChoices(model, current.reasoning),
                );
            } catch {
                return "Reasoning selection cancelled. Active settings unchanged.";
            }
        }

        const applied = await this.applyAndSave({
            provider: current.provider,
            model: current.model,
            reasoning: targetReasoning,
        });
        return `Updated reasoning.\n${formatActiveProviderLine(applied)}`;
    }
}
