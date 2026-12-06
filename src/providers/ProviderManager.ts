import type { LLMProvider } from "./LLMProvider";
import type { ProviderId, ProviderSettings } from "./ProviderSettings";
import { ModelCatalog } from "./ModelCatalog";
import { createProvider, providerDisplayName } from "./ProviderFactory";

export interface TaskProviderSnapshot {
    readonly settings: ProviderSettings;
    readonly provider: LLMProvider;
}

export interface ProviderManagerDependencies {
    catalog?: ModelCatalog;
    getApiKey: (provider: ProviderId) => Promise<string | null | undefined>;
    createAdapter?: (
        settings: ProviderSettings,
        apiKey: string,
    ) => LLMProvider;
}

/** Owns validated provider selection and locks an immutable adapter snapshot per task. */
export class ProviderManager {
    private catalog: ModelCatalog;
    private getApiKey: (
        provider: ProviderId,
    ) => Promise<string | null | undefined>;
    private createAdapter: (
        settings: ProviderSettings,
        apiKey: string,
    ) => LLMProvider;
    private currentSettings: ProviderSettings;
    private currentAdapter: LLMProvider;
    private activeTaskSnapshot: TaskProviderSnapshot | null = null;

    private constructor(
        settings: ProviderSettings,
        adapter: LLMProvider,
        deps: ProviderManagerDependencies,
    ) {
        this.catalog = deps.catalog ?? new ModelCatalog();
        this.getApiKey = deps.getApiKey;
        this.createAdapter =
            deps.createAdapter ??
            ((candidate, key) =>
                createProvider(candidate, key, { catalog: this.catalog }));
        this.currentSettings = structuredClone(settings);
        this.currentAdapter = adapter;
    }

    static async create(
        initialSettings: ProviderSettings,
        deps: ProviderManagerDependencies,
    ): Promise<ProviderManager> {
        const catalog = deps.catalog ?? new ModelCatalog();
        const validated = catalog.validateSettings(initialSettings);
        const apiKey = await deps.getApiKey(validated.provider);
        if (!apiKey || !apiKey.trim()) {
            throw new Error(
                `No API key configured for ${providerDisplayName(validated.provider)}. Run 'rexa config set-provider-key ${validated.provider}' or set its environment variable.`,
            );
        }
        const createAdapter =
            deps.createAdapter ??
            ((candidate, key) =>
                createProvider(candidate, key, { catalog }));
        const adapter = createAdapter(validated, apiKey);
        return new ProviderManager(validated, adapter, {
            catalog,
            getApiKey: deps.getApiKey,
            createAdapter,
        });
    }

    getSettings(): ProviderSettings {
        return structuredClone(
            this.activeTaskSnapshot?.settings ?? this.currentSettings,
        );
    }

    isTaskActive(): boolean {
        return this.activeTaskSnapshot !== null;
    }

    async select(candidate: ProviderSettings): Promise<ProviderSettings> {
        if (this.activeTaskSnapshot) {
            throw new Error(
                "Cannot change provider, model, or reasoning while a task is running.",
            );
        }
        const validated = this.catalog.validateSettings(candidate);
        const apiKey = await this.getApiKey(validated.provider);
        if (!apiKey || !apiKey.trim()) {
            throw new Error(
                `No API key configured for ${providerDisplayName(validated.provider)}. Run 'rexa config set-provider-key ${validated.provider}' or set its environment variable.`,
            );
        }
        const nextAdapter = this.createAdapter(validated, apiKey);
        this.currentSettings = structuredClone(validated);
        this.currentAdapter = nextAdapter;
        return this.getSettings();
    }

    async runWithTaskSnapshot<T>(
        task: (snapshot: TaskProviderSnapshot) => Promise<T>,
    ): Promise<T> {
        if (this.activeTaskSnapshot) {
            return task(this.activeTaskSnapshot);
        }
        const snapshot: TaskProviderSnapshot = {
            settings: structuredClone(this.currentSettings),
            provider: this.currentAdapter,
        };
        this.activeTaskSnapshot = snapshot;
        try {
            return await task(snapshot);
        } finally {
            this.activeTaskSnapshot = null;
        }
    }

    /** Stable LLMProvider facade that routes every call to the locked task snapshot. */
    getProvider(): LLMProvider {
        return {
            generate: (
                messages,
                tools,
                systemInstruction,
                memorySearchInstruction,
                callbacks,
            ) => {
                const adapter =
                    this.activeTaskSnapshot?.provider ?? this.currentAdapter;
                return adapter.generate(
                    messages,
                    tools,
                    systemInstruction,
                    memorySearchInstruction,
                    callbacks,
                );
            },
            listModels: (signal) => {
                const adapter =
                    this.activeTaskSnapshot?.provider ?? this.currentAdapter;
                if (!adapter.listModels) {
                    throw new Error(
                        `Active provider ${this.getSettings().provider} does not support model discovery.`,
                    );
                }
                return adapter.listModels(signal);
            },
        };
    }
}
