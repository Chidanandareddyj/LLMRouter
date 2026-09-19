import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { loadConfig } from "../config.js";
import { log } from "../logger.js";
const SETTINGS_PATH = join(homedir(), ".claude", "settings.json");
const BACKUP_SUFFIX = ".llmrouter-bak";
const CONFIG_DIR = join(homedir(), ".llmrouter");
const ROUTER_ENV_KEYS = [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
];
function readSettings() {
    return JSON.parse(readFileSync(SETTINGS_PATH, "utf8"));
}
export function claudeStatus() {
    if (!existsSync(SETTINGS_PATH))
        return "no ~/.claude/settings.json found";
    const s = readSettings();
    const env = s.env ?? {};
    const routed = env.ANTHROPIC_BASE_URL?.includes("127.0.0.1");
    const bedrock = !!env.CLAUDE_CODE_USE_BEDROCK;
    const lines = [
        `settings: ${SETTINGS_PATH}`,
        `mode: ${routed ? "ROUTED through llmrouter" : bedrock ? "Bedrock" : "direct Anthropic/other"}`,
        `model: ${s.model ?? "(default)"}`,
        `backup file: ${existsSync(SETTINGS_PATH + BACKUP_SUFFIX) ? "present" : "none"}`,
    ];
    return lines.join("\n");
}
/** Global toggle ON: back up settings, point Claude Code at llmrouter. */
export function enableClaudeRouting() {
    if (!existsSync(SETTINGS_PATH)) {
        console.error(`error: ${SETTINGS_PATH} not found. Install/run Claude Code once first.`);
        process.exit(1);
    }
    const bakPath = SETTINGS_PATH + BACKUP_SUFFIX;
    if (!existsSync(bakPath)) {
        copyFileSync(SETTINGS_PATH, bakPath);
        log.info(`backed up settings.json -> ${bakPath}`);
    }
    const cfg = loadConfig();
    const s = readSettings();
    s.env = { ...(s.env ?? {}) };
    // disable Bedrock while routed
    delete s.env.CLAUDE_CODE_USE_BEDROCK;
    s.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${cfg.port}`;
    s.env.ANTHROPIC_AUTH_TOKEN = "llmrouter-local";
    s.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = "1";
    // previous model was likely a Bedrock ARN; default to a free Zen model
    if (s.model && /arn:aws|anthropic\./.test(s.model)) {
        s.model = "mimo-v2.5-free";
    }
    writeFileSync(SETTINGS_PATH, JSON.stringify(s, null, 2));
    console.log("Claude Code is now ROUTED through llmrouter.");
    console.log(`Previous config saved at ${bakPath} (run \`llmrouter setup claude --disable\` to restore).`);
}
/** Global toggle OFF: restore original settings byte-identical. */
export function disableClaudeRouting() {
    const bakPath = SETTINGS_PATH + BACKUP_SUFFIX;
    if (!existsSync(bakPath)) {
        console.error("no llmrouter backup found; nothing to restore");
        process.exit(1);
    }
    copyFileSync(bakPath, SETTINGS_PATH);
    console.log(`Claude Code settings restored from ${bakPath}.`);
}
/**
 * Launcher: run Claude Code in this session only through llmrouter,
 * without touching settings.json. Uses --settings (highest precedence)
 * because user settings.json env vars would otherwise override process env.
 */
export function launchClaude(args) {
    const cfg = loadConfig();
    // Claude Code removed the -m short alias; translate it for convenience
    const claudeArgs = args.map((a, i) => (a === "-m" ? "--model" : a));
    const profilePath = join(CONFIG_DIR, "claude-profile.json");
    const profile = {
        // default model for routed sessions when the user doesn't pass --model
        // (user settings.json may hold a Bedrock ARN that can't route upstream)
        model: cfg.settings.defaultModel ?? "mimo-v2.5-free",
        env: {
            // explicitly disable Bedrock: --settings merges over user settings.json,
            // so we must override the flag rather than remove it
            CLAUDE_CODE_USE_BEDROCK: "",
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${cfg.port}`,
            ANTHROPIC_AUTH_TOKEN: "llmrouter-local",
            CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        },
    };
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(profilePath, JSON.stringify(profile, null, 2));
    const env = { ...process.env };
    delete env.CLAUDE_CODE_USE_BEDROCK;
    const child = spawn("claude", ["--settings", profilePath, ...claudeArgs], {
        env,
        stdio: "inherit",
    });
    child.on("error", (e) => {
        console.error(`failed to launch claude: ${e.message}`);
        process.exit(1);
    });
    child.on("exit", (code) => process.exit(code ?? 0));
}
