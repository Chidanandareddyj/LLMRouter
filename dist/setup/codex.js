import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, execSync } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";
import { loadConfig } from "../config.js";
const CODEX_DIR = join(homedir(), ".codex");
const CONFIG_PATH = join(CODEX_DIR, "config.toml");
/**
 * Launch Codex CLI routed through llmrouter.
 * Prepends `-c model_provider=llmrouter` unless the user already set one.
 */
export function launchCodex(args, port) {
    const hasProvider = args.some((a) => a === "model_provider=" || a.startsWith("model_provider="));
    let fullArgs = hasProvider ? args : ["-c", "model_provider=llmrouter", ...args];
    // inject configured default model unless the user picked one
    const hasModel = fullArgs.some((a) => a === "-m" || a === "--model" || a.startsWith("--model="));
    const defaultModel = loadConfig().settings.defaultModel;
    if (!hasModel && defaultModel)
        fullArgs = ["-m", defaultModel, ...fullArgs];
    // Prefer invoking the npm-installed codex.js directly with our own node:
    // avoids Windows .cmd shim issues and keeps argument quoting intact.
    let jsPath = null;
    try {
        const globalRoot = execSync("npm root -g", { encoding: "utf8" }).trim();
        const candidate = join(globalRoot, "@openai", "codex", "bin", "codex.js");
        if (existsSync(candidate))
            jsPath = candidate;
    }
    catch {
        /* fall through */
    }
    if (jsPath) {
        const child = spawn(process.execPath, [jsPath, ...fullArgs], { stdio: "inherit" });
        child.on("exit", (code) => process.exit(code ?? 0));
        child.on("error", (e) => {
            console.error(`failed to launch codex: ${e.message}`);
            process.exit(1);
        });
    }
    else {
        const child = spawn("codex", fullArgs, { stdio: "inherit", shell: true });
        child.on("exit", (code) => process.exit(code ?? 0));
        child.on("error", (e) => {
            console.error(`failed to launch codex: ${e.message}`);
            process.exit(1);
        });
    }
}
const PROVIDER_BLOCK = (port) => `
# --- added by llmrouter ---
[model_providers.llmrouter]
name = "llmrouter"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
`;
export function setupCodex() {
    const cfg = loadConfig();
    if (!existsSync(CONFIG_PATH)) {
        // Codex CLI creates config.toml lazily; don't fail — create a minimal one.
        mkdirSync(CODEX_DIR, { recursive: true });
        writeFileSync(CONFIG_PATH, `# Created by llmrouter\n${PROVIDER_BLOCK(cfg.port)}`);
        console.log(`Created ${CONFIG_PATH} with [model_providers.llmrouter].`);
        console.log("");
        console.log("Usage (per-session, your default provider is untouched):");
        console.log("  codex -m <model-id> -c model_provider=llmrouter");
        console.log("  e.g. codex -m gpt-5-nano -c model_provider=llmrouter   (responses-protocol)");
        console.log("  e.g. codex -m glm-5.3-flash -c model_provider=llmrouter (chat-protocol)");
        return;
    }
    let content = readFileSync(CONFIG_PATH, "utf8");
    if (/^\[model_providers\.llmrouter\]/m.test(content)) {
        // refresh base_url port and wire_api (older versions wrote "chat")
        content = content.replace(/(^\[model_providers\.llmrouter\][\s\S]*?^base_url\s*=\s*)"http:\/\/127\.0\.0\.1:\d+\/v1"/m, `$1"http://127.0.0.1:${cfg.port}/v1"`);
        content = content.replace(/(^\[model_providers\.llmrouter\][\s\S]*?^wire_api\s*=\s*)"[a-z]+"/m, '$1"responses"');
        writeFileSync(CONFIG_PATH, content);
        console.log("Codex provider entry refreshed (base_url + wire_api=responses).");
        console.log("");
        console.log("Usage:");
        console.log("  codex -m <model-id> -c model_provider=llmrouter");
        console.log("  e.g. codex -m gpt-5-nano -c model_provider=llmrouter   (responses-protocol)");
        console.log("  e.g. codex -m glm-5.3-flash -c model_provider=llmrouter (chat-protocol)");
        console.log("NOTE: Zen free models are blocked outside OpenCode; paid models need billing at opencode.ai.");
        return;
    }
    writeFileSync(CONFIG_PATH, content + PROVIDER_BLOCK(cfg.port));
    console.log(`Added [model_providers.llmrouter] to ${CONFIG_PATH}`);
    console.log("");
    console.log("Usage (per-session, your default provider is untouched):");
    console.log("  codex -m <model-id> -c model_provider=llmrouter");
    console.log("  e.g. codex -m gpt-5-nano -c model_provider=llmrouter   (responses-protocol)");
    console.log("  e.g. codex -m glm-5.3-flash -c model_provider=llmrouter (chat-protocol)");
}
