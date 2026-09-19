import { loadConfig, getProviderKey } from "../config.js";
import { log } from "../logger.js";
import { NVIDIA_PREFIX } from "./nvidia-build.js";

const NVIDIA_BASE = "https://integrate.api.nvidia.com/v1";

export interface CompatTarget {
  prefix: string; // router-side model prefix, always ends with "/"
  baseUrl: string; // upstream OpenAI-compatible base, e.g. https://api.groq.com/openai/v1
  apiKey: string;
  label: string; // for logs
}

/** User-defined OpenAI-compatible providers from config (`compat` array). */
export function resolveCompat(model: string): CompatTarget | null {
  for (const p of loadConfig().compat ?? []) {
    if (p.enabled !== false && p.prefix && model.startsWith(p.prefix)) {
      return { prefix: p.prefix, baseUrl: p.baseUrl.replace(/\/$/, ""), apiKey: p.apiKey, label: p.prefix };
    }
  }
  return null;
}

/** True if the model routes to a compat provider (built-in nvidia or user-defined). */
export function isCompatModel(model: string): boolean {
  return model.startsWith(NVIDIA_PREFIX) || resolveCompat(model) != null;
}

/** Resolve any compat-routed model to a ready target, or null if its key is missing. */
export function resolveCompatTarget(model: string): CompatTarget | null {
  if (model.startsWith(NVIDIA_PREFIX)) {
    const apiKey = getProviderKey("nvidia-build");
    return apiKey ? { prefix: NVIDIA_PREFIX, baseUrl: NVIDIA_BASE, apiKey, label: "nvidia/" } : null;
  }
  return resolveCompat(model);
}

/**
 * Some gateways (notably NVIDIA) hang forever — not even response headers —
 * for models the key isn't entitled to. Abort if headers don't arrive in
 * time; once headers are in, the stream may take as long as it needs.
 */
const HEADERS_TIMEOUT_MS = 60_000;

export async function invokeCompatChat(
  target: CompatTarget,
  chatBody: Record<string, unknown>,
  rawModelId: string,
): Promise<Response> {
  const payload = JSON.stringify({ ...chatBody, model: rawModelId });
  log.info(`[${target.label}] POST /chat/completions (${rawModelId})`);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), HEADERS_TIMEOUT_MS);
  try {
    const res = await fetch(`${target.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${target.apiKey}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream, application/json",
      },
      body: payload,
      signal: ac.signal,
    });
    clearTimeout(timer);
    return res;
  } catch (e) {
    clearTimeout(timer);
    if (ac.signal.aborted) {
      throw new Error(
        `${target.label} sent no response within ${HEADERS_TIMEOUT_MS / 1000}s — "${rawModelId}" may be unavailable on this key/plan.`,
      );
    }
    throw e;
  }
}

export async function listCompatModels(target: CompatTarget): Promise<string[]> {
  const res = await fetch(`${target.baseUrl}/models`, {
    headers: { Authorization: `Bearer ${target.apiKey}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`model list failed: HTTP ${res.status}`);
  const json = (await res.json()) as { data?: Array<{ id: string }> };
  return (json.data ?? []).map((m) => m.id).filter(Boolean);
}
