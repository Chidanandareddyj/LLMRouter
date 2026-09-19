import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
const CONFIG_DIR = join(homedir(), ".llmrouter");
const CONFIG_PATH = join(CONFIG_DIR, "config.json");
export const DEFAULT_CONFIG = {
    port: 8787,
    providers: {
        "aws-bedrock": { enabled: true, regions: ["us-east-1", "us-west-2"] },
    },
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
    cfg.providers[providerId] = { ...cfg.providers[providerId], apiKey, enabled: true };
    saveConfig(cfg);
}
export function updateProvider(providerId, patch) {
    const cfg = loadConfig();
    cfg.providers[providerId] = { ...(cfg.providers[providerId] ?? {}), ...patch, enabled: true };
    saveConfig(cfg);
}
export function setDefaultModel(model) {
    const cfg = loadConfig();
    cfg.settings.defaultModel = model;
    saveConfig(cfg);
}
export function addCompatProvider(prefix, baseUrl, apiKey) {
    const p = prefix.endsWith("/") ? prefix : prefix + "/";
    const cfg = loadConfig();
    cfg.compat = (cfg.compat ?? []).filter((c) => c.prefix !== p);
    cfg.compat.push({ prefix: p, baseUrl, apiKey, enabled: true });
    saveConfig(cfg);
}
export function removeCompatProvider(prefix) {
    const p = prefix.endsWith("/") ? prefix : prefix + "/";
    const cfg = loadConfig();
    const before = (cfg.compat ?? []).length;
    cfg.compat = (cfg.compat ?? []).filter((c) => c.prefix !== p);
    saveConfig(cfg);
    return (cfg.compat ?? []).length < before;
}
export function getProviderKey(providerId) {
    const p = loadConfig().providers[providerId];
    const key = p?.apiKey;
    return typeof key === "string" && key && p?.enabled !== false ? key : null;
}
export function getProviderField(providerId, field) {
    const v = loadConfig().providers[providerId]?.[field];
    return typeof v === "string" && v ? v : undefined;
}
