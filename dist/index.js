#!/usr/bin/env node
import { startServer } from "./server.js";
import { loadConfig, configPath } from "./config.js";
import { log } from "./logger.js";
import { enableClaudeRouting, disableClaudeRouting, claudeStatus, launchClaude, } from "./setup/claude.js";
import { setupCodex, launchCodex } from "./setup/codex.js";
import { initShell } from "./setup/shell.js";
import { getProviderKey, setDefaultModel, addCompatProvider, removeCompatProvider } from "./config.js";
import { listProviderModels } from "./providers/opencode-zen.js";
import { listNvidiaModels, isNvidiaConfigured, NVIDIA_PREFIX } from "./providers/nvidia-build.js";
import { listBedrockModels, isBedrockConfigured, BEDROCK_PREFIX } from "./providers/aws-bedrock.js";
import { resolveCompat, listCompatModels } from "./providers/compat.js";
import { writePid, clearPid, getRunningPid, isGatewayUp } from "./pid.js";
const HELP = `
llmrouter - local model gateway (OpenCode Zen -> Claude Code / Codex)

The gateway only runs while YOU keep it running. Nothing starts at boot.

Usage:
  llmrouter start [--port N]        Start the gateway in this terminal (Ctrl+C to stop)
  llmrouter stop                    Stop a gateway running in another terminal
  llmrouter status                  Show whether the gateway is running
  llmrouter claude [args...]        Launch Claude Code routed through the gateway
                                    (session-only; settings.json untouched)
  llmrouter codex [args...]         Launch Codex CLI routed through the gateway
  llmrouter setup claude --enable   Globally route Claude Code (backs up settings)
  llmrouter setup claude --disable  Restore original Claude Code settings
  llmrouter setup claude --status   Show current Claude Code routing mode
  llmrouter setup codex             Add llmrouter provider to ~/.codex/config.toml
  llmrouter init-shell              Make plain claude/codex commands route transparently
                                    (adds functions to your PowerShell profile)
  llmrouter use <model>             Set the default model for claude/codex launches
                                    e.g. llmrouter use groq/llama-3.3-70b-versatile
  llmrouter models [provider]       List models: zen (default), nvidia, bedrock,
                                    or any added provider prefix (groq, gemini, ...)
  llmrouter add-provider <prefix> <baseUrl> <apiKey>
                                    Add any OpenAI-compatible provider, e.g.
                                      llmrouter add-provider groq https://api.groq.com/openai/v1 gsk_...
                                      llmrouter add-provider gemini https://generativelanguage.googleapis.com/v1beta/openai AIza...
                                      llmrouter add-provider github https://models.github.ai/inference ghp_...
                                      llmrouter add-provider local http://127.0.0.1:11434/v1 ollama
  llmrouter remove-provider <prefix>   Remove a provider added with add-provider
  llmrouter providers               List configured providers
  llmrouter help                    This help

Admin UI: http://127.0.0.1:<port>/  (paste your OpenCode Zen API key there)
`;
async function main() {
    const argv = process.argv.slice(2);
    const command = argv[0] ?? "start";
    switch (command) {
        case "start": {
            let port;
            const portIdx = argv.indexOf("--port");
            if (portIdx !== -1 && argv[portIdx + 1])
                port = parseInt(argv[portIdx + 1], 10);
            const cfg = loadConfig();
            const listenPort = port ?? cfg.port;
            if (await isGatewayUp(listenPort)) {
                console.error(`gateway already running on http://127.0.0.1:${listenPort} (pid ${getRunningPid() ?? "?"})`);
                process.exit(1);
            }
            if (!getProviderKey("opencode-zen")) {
                log.warn("No OpenCode Zen API key configured yet.");
                console.log(`  -> open http://127.0.0.1:${listenPort}/ and paste your key`);
            }
            writePid(process.pid);
            const server = startServer(listenPort);
            const shutdown = () => {
                clearPid();
                server.close(() => process.exit(0));
                setTimeout(() => process.exit(0), 1500).unref();
            };
            process.on("SIGINT", shutdown);
            process.on("SIGTERM", shutdown);
            process.on("exit", clearPid);
            break;
        }
        case "stop": {
            const pid = getRunningPid();
            if (!pid) {
                console.log("gateway is not running");
                break;
            }
            try {
                process.kill(pid);
                console.log(`stopped gateway (pid ${pid})`);
            }
            catch (e) {
                console.error(`failed to stop pid ${pid}: ${e.message}`);
            }
            clearPid();
            break;
        }
        case "status": {
            const cfg = loadConfig();
            const pid = getRunningPid();
            const up = await isGatewayUp(cfg.port);
            if (pid && up)
                console.log(`running: pid ${pid}, http://127.0.0.1:${cfg.port}`);
            else if (up)
                console.log(`running on http://127.0.0.1:${cfg.port} (started outside llmrouter)`);
            else
                console.log("not running");
            break;
        }
        case "claude": {
            const cfg = loadConfig();
            if (!(await isGatewayUp(cfg.port))) {
                console.error(`gateway is not running. Start it first:  node dist/index.js start`);
                process.exit(1);
            }
            launchClaude(argv.slice(1));
            break;
        }
        case "codex": {
            const cfg = loadConfig();
            if (!(await isGatewayUp(cfg.port))) {
                console.error(`gateway is not running. Start it first:  node dist/index.js start`);
                process.exit(1);
            }
            launchCodex(argv.slice(1), cfg.port);
            break;
        }
        case "setup": {
            const sub = argv[1];
            if (sub === "claude") {
                const flag = argv[2];
                if (flag === "--enable")
                    enableClaudeRouting();
                else if (flag === "--disable")
                    disableClaudeRouting();
                else
                    console.log(claudeStatus());
            }
            else if (sub === "codex") {
                setupCodex();
            }
            else {
                console.log("usage: llmrouter setup <claude|codex> [--enable|--disable|--status]");
                process.exit(1);
            }
            break;
        }
        case "init-shell":
            initShell();
            break;
        case "use": {
            const model = argv[1];
            if (!model) {
                const cur = loadConfig().settings.defaultModel;
                console.log(cur ? `default model: ${cur}` : "no default model set. Usage: llmrouter use <model>");
                break;
            }
            // fail fast if the target provider has no key
            if (model.startsWith(NVIDIA_PREFIX) && !isNvidiaConfigured()) {
                console.error("nvidia-build has no API key. Open the admin UI and paste your key from https://build.nvidia.com first.");
                process.exit(1);
            }
            if (model.startsWith(BEDROCK_PREFIX) && !isBedrockConfigured()) {
                console.error("aws-bedrock is not configured. Open the admin UI first.");
                process.exit(1);
            }
            // zen models are unprefixed; any other prefix must be a configured provider
            if (!model.startsWith(NVIDIA_PREFIX) && !model.startsWith(BEDROCK_PREFIX) && model.includes("/") && !resolveCompat(model)) {
                const prefix = model.split("/")[0];
                console.error(`no provider with prefix "${prefix}/". Add one: llmrouter add-provider ${prefix} <baseUrl> <apiKey>`);
                process.exit(1);
            }
            setDefaultModel(model);
            console.log(`default model set to ${model}`);
            console.log(`  llmrouter claude   -> uses ${model}`);
            console.log(`  llmrouter codex    -> uses ${model}`);
            break;
        }
        case "add-provider": {
            const [, prefix, baseUrl, apiKey] = argv;
            if (!prefix || !baseUrl || !apiKey) {
                console.error("usage: llmrouter add-provider <prefix> <baseUrl> <apiKey>");
                console.error("  e.g. llmrouter add-provider groq https://api.groq.com/openai/v1 gsk_...");
                process.exit(1);
            }
            if (["nvidia", "bedrock", "zen"].includes(prefix.replace(/\/$/, ""))) {
                console.error(`prefix "${prefix}" is reserved for a built-in provider`);
                process.exit(1);
            }
            addCompatProvider(prefix, baseUrl, apiKey);
            const p = prefix.endsWith("/") ? prefix : prefix + "/";
            console.log(`added provider "${p}" -> ${baseUrl}`);
            console.log(`  list models : llmrouter models ${p.replace(/\/$/, "")}`);
            console.log(`  use a model : llmrouter use ${p}<model-id>`);
            break;
        }
        case "remove-provider": {
            const prefix = argv[1];
            if (!prefix) {
                console.error("usage: llmrouter remove-provider <prefix>");
                process.exit(1);
            }
            console.log(removeCompatProvider(prefix) ? `removed "${prefix}"` : `no provider with prefix "${prefix}"`);
            break;
        }
        case "providers": {
            const cfg = loadConfig();
            console.log("built-in:");
            console.log(`  zen/      (opencode-zen)  ${getProviderKey("opencode-zen") ? "key set" : "NO KEY"}`);
            console.log(`  nvidia/   (nvidia-build)  ${isNvidiaConfigured() ? "key set" : "NO KEY"}`);
            console.log(`  bedrock/  (aws-bedrock)   ${isBedrockConfigured() ? "key set" : "NO KEY"}`);
            const compat = cfg.compat ?? [];
            console.log(compat.length ? "custom (OpenAI-compatible):" : "custom: none — add with: llmrouter add-provider <prefix> <baseUrl> <apiKey>");
            for (const p of compat) {
                console.log(`  ${p.prefix.padEnd(10)} ${p.baseUrl}  ${p.enabled === false ? "(disabled)" : ""}`);
            }
            break;
        }
        case "models": {
            const which = argv[1] ?? "zen";
            try {
                const compatEntry = (loadConfig().compat ?? []).find((c) => c.prefix === which || c.prefix === which + "/");
                if (compatEntry) {
                    const ids = await listCompatModels({
                        prefix: compatEntry.prefix,
                        baseUrl: compatEntry.baseUrl.replace(/\/$/, ""),
                        apiKey: compatEntry.apiKey,
                        label: compatEntry.prefix,
                    });
                    for (const id of ids)
                        console.log(`  ${compatEntry.prefix}${id}`);
                }
                else if (which === "nvidia") {
                    if (!isNvidiaConfigured()) {
                        console.error("nvidia-build has no API key. Open the admin UI first.");
                        process.exit(1);
                    }
                    for (const m of await listNvidiaModels())
                        console.log(`  ${m.id}`);
                    console.log("\nnote: catalog includes models your account can't invoke; a request that hangs means the model isn't enabled at https://build.nvidia.com");
                }
                else if (which === "bedrock") {
                    if (!isBedrockConfigured()) {
                        console.error("aws-bedrock is not configured. Open the admin UI first.");
                        process.exit(1);
                    }
                    for (const m of await listBedrockModels())
                        console.log(`  ${m.id.padEnd(60)} ${m.route}`);
                }
                else {
                    const apiKey = getProviderKey("opencode-zen");
                    if (!apiKey) {
                        console.error("no opencode-zen key configured. Use the admin UI first.");
                        process.exit(1);
                    }
                    const models = await listProviderModels(apiKey);
                    for (const m of models) {
                        const tag = m.free ? "FREE" : "paid";
                        const ok = m.supported ? "" : "  [not routable in this version]";
                        console.log(`  ${m.id.padEnd(36)} ${tag.padEnd(5)}${ok}`);
                    }
                }
            }
            catch (e) {
                console.error(`failed: ${e.message}`);
                process.exit(1);
            }
            break;
        }
        case "config":
            console.log(configPath());
            break;
        case "help":
        case "--help":
        case "-h":
            console.log(HELP);
            break;
        default:
            console.log(HELP);
            process.exit(1);
    }
}
main().catch((e) => {
    console.error(e);
    process.exit(1);
});
