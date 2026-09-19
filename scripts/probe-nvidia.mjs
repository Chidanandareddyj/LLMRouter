// Probe which NVIDIA catalog models actually respond for the configured key.
// Usage: node scripts/probe-nvidia.mjs [modelId ...]
// ponytail: 12s is enough — healthy models answer in ~2s; gated ones never answer.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const cfg = JSON.parse(readFileSync(join(homedir(), ".llmrouter", "config.json"), "utf8"));
const key = cfg.providers["nvidia-build"]?.apiKey;
if (!key) { console.error("no nvidia-build apiKey in config"); process.exit(1); }

const DEFAULT_SET = [
  "z-ai/glm-5.3-flash",
  "z-ai/glm-5.3",
  "deepseek-ai/deepseek-v4-flash-0731",
  "moonshotai/kimi-k3",
  "moonshotai/kimi-k2.6",
  "openai/gpt-oss-20b",
  "google/gemma-4-31b-it",
  "meta/muse-glimmer-30b",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
  "mistralai/mistral-large-2-instruct",
];

const models = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_SET;

async function probe(model) {
  const t0 = Date.now();
  try {
    const res = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 4,
        stream: false,
      }),
      signal: AbortSignal.timeout(12000),
    });
    const ms = Date.now() - t0;
    const text = await res.text();
    if (res.ok) return `${model.padEnd(45)} OK    (${ms}ms)`;
    const detail = text.slice(0, 90).replace(/\s+/g, " ");
    return `${model.padEnd(45)} ${String(res.status).padEnd(4)} (${ms}ms) ${detail}`;
  } catch {
    return `${model.padEnd(45)} HANG (>12s, no response — not enabled for this key)`;
  }
}

const results = await Promise.all(models.map(probe));
console.log(results.join("\n"));
