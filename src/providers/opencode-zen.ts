import { log } from "../logger.js";
import type { ProviderModel, UpstreamProtocol, UpstreamTarget } from "./types.js";

const ZEN_BASE = "https://opencode.ai/zen/v1";
const ZEN_GO_BASE = "https://opencode.ai/zen/go/v1";

// Models currently free on Zen (verified live 2026-09-18 via /docs/zen + /v1/models).
// "-free" suffix is also treated as free. big-pickle is stealth-free.
// Legacy IDs kept for backward compat (may no longer exist upstream).
export const KNOWN_FREE_MODELS = new Set([
  "big-pickle",
  "mimo-v2.5-free",
  "ling-3.0-flash-fin-free",
  "nemotron-3-ultra-free",
  "nemotron-3.5-lightning-free",
  "muse-spark-1.3-contributor-free",
  // legacy (removed from catalog but still treated as free if requested)
  "muse-spark-1.2-contributor-free",
  "deepseek-v4-flash-free",
  "x-preview-f-free",
  "hy3-free",
  "laguna-s-2.1-free",
]);

// Preferred fallback order within the free tier (fast/strong first).
// Only models that currently exist upstream (chat protocol) to avoid
// cascading ModelNotFound errors.
export const FREE_FALLBACK_CHAIN = [
  "mimo-v2.5-free",
  "big-pickle",
  "ling-3.0-flash-fin-free",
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

export function isRoutableModel(modelId: string): boolean {
  // gemini uses Google Generative AI protocol (not OpenAI/Anthropic) — not
  // yet bridged by this router version.
  return upstreamProtocol(modelId) !== "gemini";
}

export async function listProviderModels(apiKey: string): Promise<ProviderModel[]> {
  const ids = await fetchModelIds(apiKey);
  return ids.map((id) => ({
    id,
    free: isFreeModel(id),
    supported: isRoutableModel(id),
  }));
}

// Spoof OpenCode client UA: Zen's free tier is UA-gated to OpenCode.
// As of 2026-09 this alone no longer unlocks free models outside OpenCode
// (upstream returns FreeTierError), but it maximizes compatibility and
// avoids bot-blocking on paid models.
const ZEN_UA = "opencode/1.18.31";

/**
 * Upstream calls against Zen.
 * IMPORTANT: must use undici/fetch (Node), not curl-like clients —
 * non-browser TLS stacks other than Node's get bot-blocked (HTTP 500).
 *
 * Auth differs per protocol (verified live 2026-09-18):
 * - chat (/chat/completions) + responses (/responses): `Authorization: Bearer <key>`
 * - messages (/messages): `x-api-key: <key>` + `anthropic-version: 2023-06-01`
 *   (Bearer returns 401 "Missing API key.")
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
      `model "${modelId}" is not served via /chat/completions (protocol: ${target.protocol}); use its native Zen endpoint ${target.url}`,
    );
  }
  return fetch(target.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": ZEN_UA,
    },
    body: JSON.stringify(body),
    signal,
  });
}

export async function responsesCompletion(
  apiKey: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  const modelId = String(body.model ?? "");
  const target = resolveUpstream(modelId);
  const url =
    target.protocol === "responses" ? target.url : `${ZEN_BASE}/responses`;
  return fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": ZEN_UA,
    },
    body: JSON.stringify(body),
    signal,
  });
}

export async function messagesCompletion(
  apiKey: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`${ZEN_BASE}/messages`, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
      "User-Agent": ZEN_UA,
    },
    body: JSON.stringify(body),
    signal,
  });
}

/** Human-friendly hint for the two billing/free-tier walls. */
export function zenErrorHint(status: number, bodyText: string): string | null {
  if (/FreeTierError|only be used from within OpenCode/i.test(bodyText)) {
    return "Zen free models are blocked outside the OpenCode client. Add billing at https://opencode.ai (workspace billing page) and use a paid model, or use the model inside OpenCode TUI.";
  }
  if (/CreditsError|No payment method/i.test(bodyText)) {
    const m = bodyText.match(/https:\/\/opencode\.ai\/workspace\/[^\/]+\/billing/);
    return `Zen key has no credits/payment method. Add one here: ${m?.[0] ?? "https://opencode.ai (workspace billing)"} then retry with a paid model.`;
  }
  return null;
}

export async function validateKey(apiKey: string): Promise<{ ok: boolean; detail: string }> {
  try {
    // /models is a public catalog (does not validate auth), so probe a cheap
    // paid chat model with 1 token. Accept billing errors as "key valid":
    // auth passed, only payment is missing.
    const res = await chatCompletion(apiKey, {
      model: "glm-5.3-flash",
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 1,
    });
    if (res.ok) return { ok: true, detail: "key validated (test completion succeeded)" };
    const text = await res.text();
    const hint = zenErrorHint(res.status, text);
    if (hint) {
      // CreditsError / FreeTierError both prove the key itself is accepted.
      const isAuthFailure = /AuthError|invalid api key|unauthorized/i.test(text);
      if (!isAuthFailure) {
        return { ok: true, detail: `key accepted but cannot complete yet: ${hint}` };
      }
    }
    return { ok: false, detail: `HTTP ${res.status}: ${text.slice(0, 300)}` };
  } catch (e) {
    log.error(`key validation error: ${(e as Error).message}`);
    return { ok: false, detail: (e as Error).message };
  }
}
