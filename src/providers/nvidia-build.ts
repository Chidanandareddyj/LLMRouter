import { log } from "../logger.js";
import { getProviderKey } from "../config.js";

export const NVIDIA_PREFIX = "nvidia/";
export const NVIDIA_PROVIDER_ID = "nvidia-build";

const NVIDIA_BASE = "https://integrate.api.nvidia.com/v1";

export interface NvidiaModelInfo {
  id: string; // full router id, e.g. "nvidia/moonshotai/kimi-k3"
  rawId: string; // e.g. "moonshotai/kimi-k3"
}

let cache: { ts: number; ids: string[] } | null = null;
const CACHE_TTL_MS = 5 * 60 * 1000;

export function isNvidiaConfigured(): boolean {
  return getProviderKey(NVIDIA_PROVIDER_ID) != null;
}

/** Strip the `nvidia/` router prefix to the upstream model id. */
export function stripNvidiaPrefix(model: string): string {
  return model.startsWith(NVIDIA_PREFIX) ? model.slice(NVIDIA_PREFIX.length) : model;
}

export async function fetchNvidiaModelIds(): Promise<string[]> {
  if (cache && Date.now() - cache.ts < CACHE_TTL_MS) return cache.ids;
  const apiKey = getProviderKey(NVIDIA_PROVIDER_ID);
  if (!apiKey) throw new Error("nvidia-build provider is not configured");
  const res = await fetch(`${NVIDIA_BASE}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`nvidia model list failed: HTTP ${res.status}`);
  const json = (await res.json()) as { data?: Array<{ id: string }> };
  const ids = (json.data ?? []).map((m) => m.id).filter(Boolean);
  cache = { ts: Date.now(), ids };
  return ids;
}

export async function listNvidiaModels(): Promise<NvidiaModelInfo[]> {
  const ids = await fetchNvidiaModelIds();
  return ids.map((rawId) => ({ id: NVIDIA_PREFIX + rawId, rawId }));
}

/**
 * NVIDIA Build is OpenAI-compatible (chat completions only).
 * Returns the upstream Response untouched so callers can stream or parse.
 * Timeout/hang handling lives in compat.ts (shared with user-defined providers).
 */
export async function invokeNvidiaChat(
  chatBody: Record<string, unknown>,
  rawModelId: string,
): Promise<Response> {
  const apiKey = getProviderKey(NVIDIA_PROVIDER_ID);
  if (!apiKey) throw new Error("nvidia-build provider is not configured");
  const { invokeCompatChat } = await import("./compat.js");
  return invokeCompatChat(
    { prefix: NVIDIA_PREFIX, baseUrl: NVIDIA_BASE, apiKey, label: "nvidia/" },
    chatBody,
    rawModelId,
  );
}

export async function validateNvidia(): Promise<{ ok: boolean; detail: string }> {
  try {
    const ids = await fetchNvidiaModelIds();
    if (!isNvidiaConfigured()) return { ok: false, detail: "no API key set" };
    return {
      ok: true,
      detail: `key validated — ${ids.length} models in catalog (note: catalog lists models your account can't invoke; a hanging request means the model isn't enabled — see https://build.nvidia.com)`,
    };
  } catch (e) {
    log.error(`nvidia validation error: ${(e as Error).message}`);
    return { ok: false, detail: (e as Error).message };
  }
}
