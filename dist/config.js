import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
const CONFIG_DIR = join(homedir(), ".llmrouter");
const CONFIG_PATH = join(CONFIG_DIR, "config.json");
export const DEFAULT_CONFIG = {
    port: 8787,
    providers: {},
    settings: {
        fallbackEnabled: true,
        exposeNonChatModels: false,
    },
};
export function configPath() {
    return CONFIG_PATH;
}
export function loadConfig() {
    if (!existsSync(CONFIG_PATH))
        return structuredClone(DEFAULT_CONFIG);
    try {
        const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
        return {
            ...structuredClone(DEFAULT_CONFIG),
            ...raw,
            settings: { ...DEFAULT_CONFIG.settings, ...(raw.settings ?? {}) },
            providers: { ...(raw.providers ?? {}) },
        };
    }
    catch {
        return structuredClone(DEFAULT_CONFIG);
    }
}
export function saveConfig(cfg) {
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}
export function setProviderKey(providerId, apiKey) {
    const cfg = loadConfig();
    cfg.providers[providerId] = { apiKey, enabled: true };
    saveConfig(cfg);
}
export function getProviderKey(providerId) {
    const cfg = loadConfig();
    const p = cfg.providers[providerId];
    return p?.enabled ? p.apiKey : null;
}
