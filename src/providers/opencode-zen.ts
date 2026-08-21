import { log } from "../logger.js";
import type { ProviderModel, UpstreamProtocol, UpstreamTarget } from "./types.js";

const ZEN_BASE = "https://opencode.ai/zen/v1";
const ZEN_GO_BASE = "https://opencode.ai/zen/go/v1";

// Models currently free on Zen (verified live 2026-08-21). "-free" suffix is
// also treated as free. big-pickle / x-preview-f-free are stealth-free.
export const KNOWN_FREE_MODELS = new Set([
  "big-pickle",
  "x-preview-f-free",
  "mimo-v2.5-free",
  "hy3-free",
  "nemotron-3-ultra-free",
  "nemotron-3.5-lightning-free",
  "muse-spark-1.2-contributor-free",
  "laguna-s-2.1-free",
]);

// Preferred fallback order within the free tier (fast/strong first).
export const FREE_FALLBACK_CHAIN = [
  "mimo-v2.5-free",
  "big-pickle",
  "x-preview-f-free",
  "hy3-free",
  "nemotron-3-ultra-free",
  "nemotron-3.5-lightning-free",
];

// Which upstream protocol each model family speaks (from opencode.ai/docs/zen).
export function upstreamProtocol(modelId: string): UpstreamProtocol {
  if (/^gpt-|^grok-|^muse-spark/.test(modelId)) return "responses";
  if (/^claude-|^qwen/i.test(modelId)) return "messages";
  if (/^gemini-/i.test(modelId)) return "gemini";
  return "chat";
}

export function resolveUpstream(modelId: string): UpstreamTarget {
  const proto = upstreamProtocol(modelId);
  switch (proto) {
    case "chat":
      return { url: `${ZEN_BASE}/chat/completions`, protocol: "chat" };
    case "responses":
      return { url: `${ZEN_BASE}/responses`, protocol: "responses" };
    case "messages":
      return { url: `${ZEN_BASE}/messages`, protocol: "messages" };
    case "gemini":
      return { url: `${ZEN_BASE}/models/${modelId}`, protocol: "gemini" };
  }
}

export function isFreeModel(modelId: string): boolean {
  return modelId.endsWith("-free") || KNOWN_FREE_MODELS.has(modelId);
}

let modelCache: { ts: number; models: string[] } | null = null;
const CACHE_TTL_MS = 5 * 60 * 1000;

export async function fetchModelIds(apiKey: string): Promise<string[]> {
  if (modelCache && Date.now() - modelCache.ts < CACHE_TTL_MS) {
    return modelCache.models;
  }
  // NOTE: /models does not validate auth upstream; it is a public catalog.
  const res = await fetch(`${ZEN_BASE}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) throw new Error(`model list failed: HTTP ${res.status}`);
  const json = (await res.json()) as { data?: Array<{ id: string }> };
  const models = (json.data ?? []).map((m) => m.id).filter(Boolean);
  modelCache = { ts: Date.now(), models };
  return models;
}

export async function listProviderModels(apiKey: string): Promise<ProviderModel[]> {
  const ids = await fetchModelIds(apiKey);
  return ids.map((id) => ({
    id,
    free: isFreeModel(id),
    supported: upstreamProtocol(id) === "chat",
  }));
}

/**
 * Perform a chat completion against the Zen free/go lane.
 * IMPORTANT: must use undici/fetch (Node), not curl-like clients —
 * non-browser TLS stacks other than Node's get bot-blocked (HTTP 500).
 */
export async function chatCompletion(
  apiKey: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  const modelId = String(body.model ?? "");
  const target = resolveUpstream(modelId);
  if (target.protocol !== "chat") {
    throw new Error(
      `model "${modelId}" is not served via /chat/completions (protocol: ${target.protocol}); not supported in this version`,
    );
  }
  return fetch(target.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });
}

export async function validateKey(apiKey: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await chatCompletion(apiKey, {
      model: "mimo-v2.5-free",
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 8,
    });
    if (res.ok) return { ok: true, detail: "key validated (test completion succeeded)" };
    const text = await res.text();
    return { ok: false, detail: `HTTP ${res.status}: ${text.slice(0, 300)}` };
  } catch (e) {
    log.error(`key validation error: ${(e as Error).message}`);
    return { ok: false, detail: (e as Error).message };
  }
}
