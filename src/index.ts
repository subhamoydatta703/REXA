#!/usr/bin/env bun
import { Command } from "commander";
import { Agent } from "./agent/Agent";
import { CLI } from "./cli/AgentCLI";
import { AgentUI } from "./cli/AgentUI";
import { ProviderManager } from "./providers/ProviderManager";
import { codeTool, codingContextTool } from "./tools/CodingTools";
import { defaultExecutionTools } from "./tools/executeTools";
import { sandboxManager } from "./tools/ExecutionManager";
import { getProjectTree } from "./tools/FileTools";
import { gitCommand } from "./tools/GitTools";
import { search } from "./tools/SearchTool";
import { readUrl } from "./tools/ReadUrlTool";
import { Orchestrator } from "./orchestration/Orchestrator";
import { Supervisor } from "./orchestration/Supervisor";
import { ResearchAgent } from "./agent/ResearchAgent";
import { InputGuardrails } from "./guardrails/input/InputGuardrails";

import { saveMemory, searchMemory } from "./tools/MemoryTools";
import { ToolRegistry } from "./tools/ToolRegistry";
import { repositoryTools } from "./tools/RepositoryTools";
import { editor } from "./tools/SafeEditor";
import { SessionStore } from "./sessions/SessionStore";
import { LocalCommands } from "./cli/LocalCommands";
import { PermissionService, setPermissions } from "./tools/PermissionService";
import { ConfigManager } from "./config/ConfigManager";
import { runOptionalApiSetup } from "./cli/OptionalApiSetup";
import { ProviderSetup } from "./cli/ProviderSetup";
import {
    ProviderCommands,
    resolveStartupSelection,
} from "./cli/ProviderCommands";
import { parseProviderId } from "./providers/ProviderSettings";
import { DEFAULT_GEMINI_MODEL } from "./providers/gemini/GeminiProtocol";
import { ModelCatalog } from "./providers/ModelCatalog";
import { EvaluationStore } from "./evaluation/EvaluationStore";
import { EvaluationTracker } from "./evaluation/EvaluationTracker";
import { EvaluationCommands } from "./evaluation/EvaluationCommands";

import { password } from "@inquirer/prompts";
import chalk from "chalk";
import packageJson from "../package.json";

async function main() {
    const program = new Command();

    program
        .name("rexa")
        .description("REXA v3 · COSMOS — Multi-Model Autonomous Engine")
        .version(packageJson.version)
        .enablePositionalOptions()
        .option(
            "--continue",
            "Resume the latest saved conversation in this project",
        )
        .option("--resume <id>", "Resume a saved conversation by ID")
        .option("-m, --max-steps <number>", "Max steps per task", "60")
        .option("-n, --name <string>", "Agent name", "REXA")
        .option(
            "--provider <provider>",
            "Override active LLM provider for this run (gemini, openai, anthropic, claude)",
        )
        .option("--model <id>", "Override active model ID for this run")
        .option(
            "--reasoning <level>",
            "Override reasoning effort for this run (or default)",
        )
        .option(
            "-k, --set-key [string]",
            "Set or update Gemini API key (masked input if omitted)",
        )
        .option(
            "-t, --set-tavily-key [string]",
            "Set or update optional Tavily Search API key (masked input if omitted)",
        );

    // Subcommand: rexa config set-key [key]
    const configCmd = program
        .command("config")
        .description("Manage REXA CLI configuration");

    configCmd
        .command("set-provider-key <provider>")
        .description(
            "Save a Gemini, OpenAI, or Anthropic API key using masked input",
        )
        .action(async (providerName: string) => {
            const provider = parseProviderId(providerName);
            if (!process.stdin.isTTY || !process.stdout.isTTY) {
                throw new Error(
                    "Use an interactive terminal for masked key entry, or set the provider API key environment variable.",
                );
            }
            let key: string;
            try {
                key = await password({
                    message: `Enter your ${provider} API key:`,
                    mask: "*",
                });
            } catch {
                return;
            }
            if (key.trim()) {
                await ConfigManager.setProviderApiKey(provider, key);
            }
        });

    configCmd
        .command("set-provider <provider>")
        .description(
            "Save provider/model/reasoning preferences (requires an available runtime adapter to run)",
        )
        .option("--model <id>", "Exact supported model ID")
        .option("--reasoning <level>", "Supported effort level, or default")
        .action(
            async (
                providerName: string,
                options: { model?: string; reasoning?: string },
            ) => {
                const setup = new ProviderSetup({
                    interactive: Boolean(
                        process.stdin.isTTY && process.stdout.isTTY,
                    ),
                    getPreferences: () =>
                        ConfigManager.getProviderPreferences(),
                    getKey: (provider) =>
                        ConfigManager.getProviderApiKey(provider),
                    readKey: (provider) =>
                        password({
                            message: `Enter your ${provider} API key:`,
                            mask: "*",
                        }),
                    saveKey: (provider, key) =>
                        ConfigManager.setProviderApiKey(provider, key),
                    saveSettings: (settings) =>
                        ConfigManager.setProviderSettings(settings),
                });
                const result = await setup.configure(providerName, options);
                if (result.status === "saved") {
                    console.log(
                        `Saved provider: ${result.settings.provider}; model: ${result.settings.model}; reasoning: ${result.settings.reasoning}.`,
                    );
                }
            },
        );

    configCmd
        .command("show-provider")
        .description("Show saved provider preferences without credentials")
        .action(async () => {
            const preferences = await ConfigManager.getProviderPreferences();
            console.log(JSON.stringify(preferences, null, 2));
        });
    configCmd
        .command("set-key [key]")
        .description("Set or update your Gemini API key securely")
        .action(async (key?: string) => {
            if (!key || typeof key !== "string" || !key.trim()) {
                try {
                    key = await password({
                        message: chalk.bold.yellow(
                            "  ❯ Enter your Gemini API Key:",
                        ),
                        mask: "*",
                    });
                } catch {
                    process.exit(0);
                }
            }
            if (key) {
                await ConfigManager.setGeminiApiKey(key);
            }
            process.exit(0);
        });

    program
        .command("login")
        .description("Sign in with a CLI token from the REXA website")
        .action(async () => {
            await ConfigManager.clearCliAuthToken({ silent: true });
            await ConfigManager.ensureCliAuth();
            process.exit(0);
        });

    program
        .command("logout")
        .description("Remove the saved REXA website auth token")
        .action(async () => {
            await ConfigManager.clearCliAuthToken();
            process.exit(0);
        });

    configCmd
        .command("set-tavily-key [key]")
        .description("Set or update optional Tavily Search API key securely")
        .action(async (key?: string) => {
            if (!key || typeof key !== "string" || !key.trim()) {
                try {
                    key = await password({
                        message: chalk.bold.yellow(
                            "  ❯ Enter your Tavily Search API Key:",
                        ),
                        mask: "*",
                    });
                } catch {
                    process.exit(0);
                }
            }
            if (key) {
                await ConfigManager.setTavilyApiKey(key);
            }
            process.exit(0);
        });

    configCmd
        .command("set-brightdata-key")
        .description(
            "Save the optional Bright Data API key for LinkedIn profile extraction",
        )
        .action(async () => {
            let key: string;
            try {
                key = await password({
                    message: "Enter your Bright Data API key:",
                    mask: "*",
                });
            } catch {
                process.exit(0);
            }
            await ConfigManager.setBrightDataApiKey(key);
            process.exit(0);
        });

    // Default action when running 'rexa' (starting the interactive CLI agent)
    program.action(async (options) => {
        if (options.setKey) {
            let key =
                typeof options.setKey === "string" ? options.setKey : undefined;
            if (!key) {
                try {
                    key = await password({
                        message: chalk.bold.yellow(
                            "  ❯ Enter your Gemini API Key:",
                        ),
                        mask: "*",
                    });
                } catch {
                    process.exit(0);
                }
            }
            if (key) {
                await ConfigManager.setGeminiApiKey(key);
            }
            process.exit(0);
        }

        if (options.setTavilyKey) {
            let key =
                typeof options.setTavilyKey === "string"
                    ? options.setTavilyKey
                    : undefined;
            if (!key) {
                try {
                    key = await password({
                        message: chalk.bold.yellow(
                            "  ❯ Enter your Tavily Search API Key:",
                        ),
                        mask: "*",
                    });
                } catch {
                    process.exit(0);
                }
            }
            if (key) {
                await ConfigManager.setTavilyApiKey(key);
            }
            process.exit(0);
        }

        const sessionStore = new SessionStore();
        let resumedSelection:
            | Awaited<ReturnType<SessionStore["load"]>>["providerSelection"]
            | undefined;
        if (options.continue || options.resume) {
            const targetSession = options.resume
                ? await sessionStore.load(options.resume)
                : (await sessionStore.list())[0];
            resumedSelection = targetSession?.providerSelection;
        }

        const savedPreferences = await ConfigManager.getProviderPreferences();
        const activeSelection = resolveStartupSelection(
            {
                provider: options.provider,
                model: options.model,
                reasoning: options.reasoning,
            },
            savedPreferences,
            new ModelCatalog(),
            resumedSelection,
        );

        await ConfigManager.ensureCliAuth();

        // Resolve only the selected provider's credential; non-Gemini setups never prompt for a Gemini key.
        const selectedApiKey =
            activeSelection.provider === "gemini"
                ? await ConfigManager.ensureApiKey()
                : await ConfigManager.getProviderApiKey(
                      activeSelection.provider,
                  );
        if (!selectedApiKey || !selectedApiKey.trim()) {
            throw new Error(
                `No API key configured for ${activeSelection.provider}. Run 'rexa config set-provider-key ${activeSelection.provider}' or set its environment variable.`,
            );
        }
        if (activeSelection.provider === "gemini") {
            process.env.GEMINI_API_KEY = selectedApiKey;
        }
        await runOptionalApiSetup();

        const providerManager = await ProviderManager.create(activeSelection, {
            getApiKey: async (provider) =>
                provider === activeSelection.provider
                    ? selectedApiKey
                    : ConfigManager.getProviderApiKey(provider),
        });
        AgentUI.setActiveSettings(activeSelection);

        // Initialize Agent
        const evaluations = new EvaluationTracker(
            new EvaluationStore(),
            undefined,
            undefined,
            () => providerManager.getSettings(),
        );
        const llm = evaluations.observeProvider(providerManager.getProvider());
        const toolRegistry = new ToolRegistry();
        setPermissions(await PermissionService.load());
        toolRegistry.registerTool(gitCommand);
        for (const tool of repositoryTools()) toolRegistry.registerTool(tool);
        await editor.checkpoints.recover();
        toolRegistry.registerTool(editor.tool());
        for (const tool of defaultExecutionTools)
            toolRegistry.registerTool(tool);
        toolRegistry.registerTool(search);
        toolRegistry.registerTool(readUrl);
        toolRegistry.registerTool(saveMemory);
        toolRegistry.registerTool(searchMemory);

        const agent = new Agent(
            llm,
            toolRegistry,
            parseInt(options.maxSteps, 10),
            options.name,
            undefined,
            llm,
        );

        const researchAgent = new ResearchAgent(
            llm,
            toolRegistry,
            parseInt(options.maxSteps, 10),
            "ResearchAgent",
            undefined,
            llm,
        );
        agent.setProviderSettingsSource(() => providerManager.getSettings());
        agent.enableSessions(sessionStore);
        agent.enableVerification(editor.ws);
        let initialMode: "plan" | "act" = "act";
        if (options.continue || options.resume)
            initialMode = (await agent.resumeSession(options.resume)).mode;
        const orchestrator = new Orchestrator(
            new Supervisor(llm),
            researchAgent,
            agent,
            new InputGuardrails(llm),
        );

        const cli = new CLI(
            {
                run: (content, mode, callbacks) =>
                    providerManager.runWithTaskSnapshot(() =>
                        evaluations.run(orchestrator, content, mode, callbacks),
                    ),
            },
            new LocalCommands(
                agent,
                editor.checkpoints,
                undefined,
                undefined,
                new EvaluationCommands(evaluations, sessionStore),
                new ProviderCommands({
                    providerManager,
                    interactive: Boolean(
                        process.stdin.isTTY && process.stdout.isTTY,
                    ),
                    getPreferences: () =>
                        ConfigManager.getProviderPreferences(),
                    getKey: (provider) =>
                        ConfigManager.getProviderApiKey(provider),
                    saveKey: (provider, key) =>
                        ConfigManager.setProviderApiKey(provider, key),
                    saveSettings: (settings) =>
                        ConfigManager.setProviderSettings(settings),
                    onSettingsChanged: (settings) =>
                        AgentUI.setActiveSettings(settings),
                }),
            ),
            initialMode,
        );
        try {
            await cli.start();
        } finally {
            await sandboxManager.stop();
            await agent.closeSession();
        }
    });

    await program.parseAsync(process.argv);
}

main().catch((err) => {
    console.error("Fatal initialization error:", err);
    process.exit(1);
});
