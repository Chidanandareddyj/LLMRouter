#!/usr/bin/env node
import { startServer } from "./server.js";
import { loadConfig, configPath } from "./config.js";
import { log } from "./logger.js";
import { enableClaudeRouting, disableClaudeRouting, claudeStatus, launchClaude, } from "./setup/claude.js";
import { setupCodex, launchCodex } from "./setup/codex.js";
import { initShell } from "./setup/shell.js";
import { getProviderKey } from "./config.js";
import { listProviderModels } from "./providers/opencode-zen.js";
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
  llmrouter models                  List available models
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
        case "models": {
            const apiKey = getProviderKey("opencode-zen");
            if (!apiKey) {
                console.error("no opencode-zen key configured. Use the admin UI first.");
                process.exit(1);
            }
            try {
                const models = await listProviderModels(apiKey);
                for (const m of models) {
                    const tag = m.free ? "FREE" : "paid";
                    const ok = m.supported ? "" : "  [not routable in this version]";
                    console.log(`  ${m.id.padEnd(36)} ${tag.padEnd(5)}${ok}`);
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
