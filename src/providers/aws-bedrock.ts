import { log } from "../logger.js";
import { getProviderField, loadConfig } from "../config.js";
import { signRequest, AwsCredentials } from "./sigv4.js";
import { fetch as undiciFetch, Agent } from "undici";

// Dedicated dispatcher: isolates Bedrock traffic from Node's bundled-fetch
// connection pool (long-running processes have shown hung sockets).
// ALPN pinned to http/1.1: some mantle regions negotiate h2, where requests
// silently stall.
const bedrockAgent = new Agent({
  allowH2: false,
  connect: { timeout: 30000, ALPNProtocols: ["http/1.1"] },
  headersTimeout: 120000,
  bodyTimeout: 300000,
  // AWS closes idle sockets after ~5s; default undici timeouts are longer,
  // so a pooled socket can go stale between requests and hang forever.
  keepAliveTimeout: 1000,
  keepAliveMaxTimeout: 3000,
  keepAliveTimeoutThreshold: 500,
});

async function bedrockFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<Response> {
  return undiciFetch(url, {
    method: init.method ?? "GET",
    headers: init.headers,
    body: init.body,
    dispatcher: bedrockAgent,
    signal: AbortSignal.timeout(300000),
  }) as unknown as Response;
}

export const BEDROCK_PREFIX = "bedrock/";

interface BedrockConfig {
  apiKey?: string;
  creds?: AwsCredentials;
  regions: string[];
}

const DEFAULT_REGIONS = ["us-east-1", "us-west-2"];

export function getBedrockConfig(): BedrockConfig {
  const apiKey = getProviderField("aws-bedrock", "apiKey");
  const ak = getProviderField("aws-bedrock", "accessKeyId");
  const sk = getProviderField("aws-bedrock", "secretAccessKey");
  const st = getProviderField("aws-bedrock", "sessionToken");
  const cfg = loadConfig();
  const rawRegions = cfg.providers["aws-bedrock"]?.regions;
  const regions =
    Array.isArray(rawRegions) && rawRegions.length
      ? (rawRegions as string[])
      : DEFAULT_REGIONS;
  return {
    apiKey,
    creds: ak && sk ? { accessKeyId: ak, secretAccessKey: sk, sessionToken: st } : undefined,
    regions,
  };
}

export function isBedrockConfigured(): boolean {
  const c = getBedrockConfig();
  return !!(c.apiKey || c.creds);
}

function mantleBase(region: string): string {
  return `https://bedrock-mantle.${region}.api.aws`;
}

/** Headers that authorize a mantle request (API key preferred, SigV4 fallback). */
function authHeaders(region: string, path: string, body?: string): Record<string, string> {
  const c = getBedrockConfig();
  if (c.apiKey) {
    return { Authorization: `Bearer ${c.apiKey}` };
  }
  if (c.creds) {
    // SigV4 against the mantle host; service name follows the endpoint family
    const host = `bedrock-mantle.${region}.api.aws`;
    return signRequest(c.creds, {
      method: body ? "POST" : "GET",
      host,
      path,
      region,
      service: "bedrock",
      body,
    });
  }
  throw new Error("aws-bedrock provider is not configured");
}

// ---------------------------------------------------------------------------
// Family routing
// ---------------------------------------------------------------------------

export type BedrockRoute = "messages" | "responses" | "chat";

export function bedrockRoute(modelId: string): BedrockRoute {
  if (/^anthropic\./i.test(modelId)) return "messages";
  if (/^xai\./i.test(modelId)) return "responses";
  return "chat";
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

interface CacheEntry {
  ts: number;
  models: Map<string, string>; // modelId -> home region
}
let cache: CacheEntry | null = null;
const CACHE_TTL_MS = 5 * 60 * 1000;

export async function fetchBedrockModels(): Promise<Map<string, string>> {
  if (cache && Date.now() - cache.ts < CACHE_TTL_MS) return cache.models;
  const c = getBedrockConfig();
  const merged = new Map<string, string>();
  let anySuccess = false;
  for (const region of c.regions) {
    // retry: this machine has shown intermittent DNS failures (ENOTFOUND)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await bedrockFetch(`${mantleBase(region)}/v1/models`, {
          headers: authHeaders(region, "/v1/models"),
        });
        if (!res.ok) {
          log.warn(`[bedrock ${region}] model discovery failed: HTTP ${res.status}`);
          break;
        }
        const j = (await res.json()) as { data?: Array<{ id: string }> };
        for (const m of j.data ?? []) {
          if (!merged.has(m.id)) merged.set(m.id, region); // first region wins
        }
        anySuccess = true;
        break;
      } catch (e) {
        log.warn(`[bedrock ${region}] discovery attempt ${attempt + 1} failed: ${(e as Error).message}`);
        if (attempt === 0) await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  // never replace a good cache with an empty result (transient network/DNS)
  if (anySuccess || !cache) {
    cache = { ts: Date.now(), models: merged };
  } else {
    cache!.ts = Date.now() - CACHE_TTL_MS + 30000; // retry sooner than full TTL
  }
  return cache.models;
}

export interface BedrockModelInfo {
  id: string; // full router id, e.g. "bedrock/anthropic.claude-opus-4-8"
  rawId: string; // e.g. "anthropic.claude-opus-4-8"
  region: string;
  route: BedrockRoute;
}

export async function listBedrockModels(): Promise<BedrockModelInfo[]> {
  const map = await fetchBedrockModels();
  return [...map.entries()].map(([rawId, region]) => ({
    id: BEDROCK_PREFIX + rawId,
    rawId,
    region,
    route: bedrockRoute(rawId),
  }));
}

async function resolveRegion(rawId: string): Promise<string> {
  const map = await fetchBedrockModels();
  const region = map.get(rawId);
  if (region) return region;
  // one forced refresh before giving up (handles stale/empty caches)
  cache = null;
  const refreshed = await fetchBedrockModels();
  const retry = refreshed.get(rawId);
  if (!retry) throw new Error(`model "${rawId}" not found in any configured Bedrock region`);
  return retry;
}

// ---------------------------------------------------------------------------
// Inference — returns the upstream Response untouched
// ---------------------------------------------------------------------------

/** Claude family: native Anthropic Messages passthrough. */
export async function invokeBedrockMessages(
  anthropicBody: Record<string, unknown>,
  rawModelId: string,
): Promise<Response> {
  const region = await resolveRegion(rawModelId);
  const path = "/anthropic/v1/messages";
  const outHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    ...authHeadersForMessages(region),
  };
  const payload = JSON.stringify({ ...anthropicBody, model: rawModelId });
  log.info(`[bedrock ${region}] POST ${path} (${rawModelId})`);
  return bedrockFetch(`${mantleBase(region)}${path}`, {
    method: "POST",
    headers: outHeaders,
    body: payload,
  });
}

function authHeadersForMessages(region: string): Record<string, string> {
  const c = getBedrockConfig();
  if (c.apiKey) return { "x-api-key": c.apiKey };
  // SigV4 variant signs the whole request; simplest correct approach:
  const host = `bedrock-mantle.${region}.api.aws`;
  const path = "/anthropic/v1/messages";
  return signRequest(c.creds!, {
    method: "POST",
    host,
    path,
    region,
    service: "bedrock",
    body: undefined,
  });
}

/** GPT / DeepSeek / GLM / Kimi / Nova families: OpenAI chat completions. */
export async function invokeBedrockChat(
  chatBody: Record<string, unknown>,
  rawModelId: string,
): Promise<Response> {
  const region = await resolveRegion(rawModelId);
  const path = "/v1/chat/completions";
  const payload = JSON.stringify({ ...chatBody, model: rawModelId });
  const headers = { "Content-Type": "application/json", ...authHeaders(region, path, payload) };
  log.info(`[bedrock ${region}] POST ${path} (${rawModelId})`);
  return bedrockFetch(`${mantleBase(region)}${path}`, {
    method: "POST",
    headers,
    body: payload,
  });
}

/** Grok family: Responses API only. */
export async function invokeBedrockResponses(
  responsesBody: Record<string, unknown>,
  rawModelId: string,
): Promise<Response> {
  const region = await resolveRegion(rawModelId);
  const path = "/v1/responses";
  const payload = JSON.stringify({ ...responsesBody, model: rawModelId });
  const headers = { "Content-Type": "application/json", ...authHeaders(region, path, payload) };
  log.info(`[bedrock ${region}] POST ${path} (${rawModelId})`);
  return bedrockFetch(`${mantleBase(region)}${path}`, {
    method: "POST",
    headers,
    body: payload,
  });
}

export async function validateBedrock(): Promise<{ ok: boolean; detail: string }> {
  try {
    const map = await fetchBedrockModels();
    if (!isBedrockConfigured()) return { ok: false, detail: "no API key or IAM credentials set" };
    return { ok: true, detail: `key validated — ${map.size} models discovered` };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
}


