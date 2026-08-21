import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export interface ProviderConfig {
  apiKey: string;
  enabled: boolean;
}

export interface RouterConfig {
  port: number;
  providers: Record<string, ProviderConfig>;
  settings: {
    fallbackEnabled: boolean;
    exposeNonChatModels: boolean;
  };
}

const CONFIG_DIR = join(homedir(), ".llmrouter");
const CONFIG_PATH = join(CONFIG_DIR, "config.json");

export const DEFAULT_CONFIG: RouterConfig = {
  port: 8787,
  providers: {},
  settings: {
    fallbackEnabled: true,
    exposeNonChatModels: false,
  },
};

export function configPath(): string {
  return CONFIG_PATH;
}

export function loadConfig(): RouterConfig {
  if (!existsSync(CONFIG_PATH)) return structuredClone(DEFAULT_CONFIG);
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    return {
      ...structuredClone(DEFAULT_CONFIG),
      ...raw,
      settings: { ...DEFAULT_CONFIG.settings, ...(raw.settings ?? {}) },
      providers: { ...(raw.providers ?? {}) },
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

export function saveConfig(cfg: RouterConfig): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

export function setProviderKey(providerId: string, apiKey: string): void {
  const cfg = loadConfig();
  cfg.providers[providerId] = { apiKey, enabled: true };
  saveConfig(cfg);
}

export function getProviderKey(providerId: string): string | null {
  const cfg = loadConfig();
  const p = cfg.providers[providerId];
  return p?.enabled ? p.apiKey : null;
}
