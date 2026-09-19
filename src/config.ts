import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export interface ProviderConfig {
  enabled: boolean;
  // opencode-zen uses apiKey; aws-bedrock may also carry accessKeyId,
  // secretAccessKey, sessionToken and regions[]
  [key: string]: unknown;
}

export interface CompatProvider {
  prefix: string; // model prefix, e.g. "groq/" — models are called as "groq/<model-id>"
  baseUrl: string; // OpenAI-compatible base, e.g. "https://api.groq.com/openai/v1"
  apiKey: string;
  enabled?: boolean;
}

export interface RouterConfig {
  port: number;
  providers: Record<string, ProviderConfig>;
  /** User-defined OpenAI-compatible providers (Groq, Gemini, GitHub Models, Ollama, ...) */
  compat?: CompatProvider[];
  settings: {
    fallbackEnabled: boolean;
    exposeNonChatModels: boolean;
    /** Model used by `llmrouter claude`/`llmrouter codex` when no -m/--model is passed. */
    defaultModel?: string;
  };
}

const CONFIG_DIR = join(homedir(), ".llmrouter");
const CONFIG_PATH = join(CONFIG_DIR, "config.json");

export const DEFAULT_CONFIG: RouterConfig = {
  port: 8787,
  providers: {
    "aws-bedrock": { enabled: true, regions: ["us-east-1", "us-west-2"] },
  },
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
  cfg.providers[providerId] = { ...cfg.providers[providerId], apiKey, enabled: true };
  saveConfig(cfg);
}

export function updateProvider(providerId: string, patch: Record<string, unknown>): void {
  const cfg = loadConfig();
  cfg.providers[providerId] = { ...(cfg.providers[providerId] ?? {}), ...patch, enabled: true };
  saveConfig(cfg);
}

export function setDefaultModel(model: string): void {
  const cfg = loadConfig();
  cfg.settings.defaultModel = model;
  saveConfig(cfg);
}

export function addCompatProvider(prefix: string, baseUrl: string, apiKey: string): void {
  const p = prefix.endsWith("/") ? prefix : prefix + "/";
  const cfg = loadConfig();
  cfg.compat = (cfg.compat ?? []).filter((c) => c.prefix !== p);
  cfg.compat.push({ prefix: p, baseUrl, apiKey, enabled: true });
  saveConfig(cfg);
}

export function removeCompatProvider(prefix: string): boolean {
  const p = prefix.endsWith("/") ? prefix : prefix + "/";
  const cfg = loadConfig();
  const before = (cfg.compat ?? []).length;
  cfg.compat = (cfg.compat ?? []).filter((c) => c.prefix !== p);
  saveConfig(cfg);
  return (cfg.compat ?? []).length < before;
}

export function getProviderKey(providerId: string): string | null {
  const p = loadConfig().providers[providerId];
  const key = p?.apiKey;
  return typeof key === "string" && key && p?.enabled !== false ? key : null;
}

export function getProviderField(providerId: string, field: string): string | undefined {
  const v = loadConfig().providers[providerId]?.[field];
  return typeof v === "string" && v ? v : undefined;
}
