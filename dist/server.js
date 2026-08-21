import http from "node:http";
import { getProviderKey, loadConfig } from "./config.js";
import { log } from "./logger.js";
import { chatCompletion, isFreeModel, listProviderModels, FREE_FALLBACK_CHAIN, } from "./providers/opencode-zen.js";
import { translateRequestToOpenAI } from "./translate/anthropic-to-openai.js";
import { StreamTranslator, translateResponseToAnthropic, } from "./translate/openai-to-anthropic.js";
import { translateResponsesToChat } from "./translate/responses-to-openai.js";
import { ResponsesStreamTranslator, translateChatToResponses, } from "./translate/openai-to-responses.js";
import { handleAdminRequest } from "./admin/ui.js";
const PROVIDER_ID = "opencode-zen";
function sendJson(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
}
function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });
}
function errorPayload(type, message) {
    return { type: "error", error: { type, message } };
}
/**
 * Decide whether to try the next fallback candidate.
 * Retryable: 429, 5xx, and model-level errors (e.g. 401 + ModelError
 * "Free promotion has ended for X") — but NOT genuine auth failures,
 * which fail identically for every model.
 */
function shouldTryNext(status, bodyText) {
    if (status === 429 || status >= 500)
        return true;
    if (status === 401 || status === 403 || status === 400 || status === 404) {
        // ModelError = this specific model is unavailable; auth errors say otherwise
        if (/ModelNotFoundError|"type"\s*:\s*"ModelError"/.test(bodyText))
            return true;
        if (/invalid api key|unauthorized|authentication/i.test(bodyText))
            return false;
        return status !== 401 && status !== 403;
    }
    return false;
}
// ---------------------------------------------------------------------------
// Fallback chain
// ---------------------------------------------------------------------------
function buildFallbackCandidates(requestedModel) {
    const cfg = loadConfig();
    if (!cfg.settings.fallbackEnabled)
        return [requestedModel];
    if (!isFreeModel(requestedModel))
        return [requestedModel];
    const rest = FREE_FALLBACK_CHAIN.filter((m) => m !== requestedModel);
    return [requestedModel, ...rest];
}
// ---------------------------------------------------------------------------
// POST /v1/messages  (Anthropic Messages API -> OpenAI chat completions)
// ---------------------------------------------------------------------------
async function handleMessages(req, res) {
    const apiKey = getProviderKey(PROVIDER_ID);
    if (!apiKey) {
        sendJson(res, 503, errorPayload("invalid_request_error", "llmrouter has no OpenCode Zen API key configured. Open http://127.0.0.1:<port>/ and paste your key."));
        return;
    }
    let anthropicReq;
    try {
        anthropicReq = JSON.parse((await readBody(req)).toString("utf8"));
    }
    catch {
        sendJson(res, 400, errorPayload("invalid_request_error", "invalid JSON body"));
        return;
    }
    const requestedModel = String(anthropicReq.model ?? "");
    if (!requestedModel) {
        sendJson(res, 400, errorPayload("invalid_request_error", "missing model"));
        return;
    }
    const wantsStream = anthropicReq.stream === true;
    const openAIBody = translateRequestToOpenAI(anthropicReq);
    const candidates = buildFallbackCandidates(requestedModel);
    let lastError = "";
    for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        const attemptBody = { ...openAIBody, model: candidate };
        let upstream;
        try {
            upstream = await chatCompletion(apiKey, attemptBody);
        }
        catch (e) {
            lastError = `upstream connection error: ${e.message}`;
            log.warn(`[${candidate}] ${lastError}`);
            continue;
        }
        if (!upstream.ok) {
            const text = await upstream.text().catch(() => "");
            lastError = `HTTP ${upstream.status}: ${text.slice(0, 400)}`;
            log.warn(`[${candidate}] upstream error ${lastError}`);
            if (!shouldTryNext(upstream.status, text))
                break;
            continue;
        }
        if (i > 0) {
            log.info(`fallback: "${requestedModel}" -> "${candidate}"`);
        }
        if (wantsStream && upstream.body) {
            await pipeStreaming(upstream, res, requestedModel, candidate);
        }
        else {
            const json = (await upstream.json());
            const translated = translateResponseToAnthropic(json, requestedModel);
            log.info(`[${candidate}] ok (${translated.usage.input_tokens}in/${translated.usage.output_tokens}out)`);
            sendJson(res, 200, translated);
        }
        return;
    }
    sendJson(res, 502, errorPayload("api_error", `all upstream attempts failed. Last error: ${lastError}`));
}
async function pipeStreaming(upstream, res, requestedModel, servedBy) {
    res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
    });
    const translator = new StreamTranslator(requestedModel);
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const writeEvents = (events) => {
        for (const ev of events)
            res.write(ev);
    };
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            // SSE frames are separated by blank lines; ignore comments/keep-alives.
            let sep;
            while ((sep = buffer.indexOf("\n\n")) !== -1) {
                const frame = buffer.slice(0, sep);
                buffer = buffer.slice(sep + 2);
                for (const line of frame.split("\n")) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith("data:"))
                        continue;
                    const data = trimmed.slice(5).trim();
                    if (!data || data === "[DONE]")
                        continue;
                    writeEvents(translator.ingestChunk(data));
                }
            }
        }
        writeEvents(translator.end());
        const u = translator.getUsage();
        log.info(`[${servedBy}] stream done (${u.input_tokens}in/${u.output_tokens}out)`);
    }
    catch (e) {
        log.error(`stream error: ${e.message}`);
        try {
            writeEvents(translator.end());
        }
        catch {
            /* client may be gone */
        }
    }
    finally {
        res.end();
    }
}
// ---------------------------------------------------------------------------
// POST /v1/messages/count_tokens (rough estimate)
// ---------------------------------------------------------------------------
async function handleCountTokens(req, res) {
    const raw = (await readBody(req)).toString("utf8");
    let tokens = Math.ceil(raw.length / 4);
    try {
        const parsed = JSON.parse(raw);
        tokens = Math.ceil(JSON.stringify(parsed.messages ?? "").length / 4);
        if (parsed.system)
            tokens += Math.ceil(JSON.stringify(parsed.system).length / 4);
        if (parsed.tools)
            tokens += Math.ceil(JSON.stringify(parsed.tools).length / 4);
    }
    catch {
        /* keep raw estimate */
    }
    sendJson(res, 200, { input_tokens: tokens });
}
// ---------------------------------------------------------------------------
// GET /v1/models (merged Anthropic + OpenAI shape so both clients can discover)
// ---------------------------------------------------------------------------
async function handleModels(res) {
    const apiKey = getProviderKey(PROVIDER_ID);
    if (!apiKey) {
        sendJson(res, 503, errorPayload("not_found_error", "no provider key configured"));
        return;
    }
    try {
        const models = await listProviderModels(apiKey);
        const cfg = loadConfig();
        const visible = models.filter((m) => m.supported || cfg.settings.exposeNonChatModels);
        const now = new Date().toISOString();
        sendJson(res, 200, {
            object: "list",
            data: visible.map((m) => ({
                id: m.id,
                object: "model",
                created: Math.floor(Date.now() / 1000),
                owned_by: PROVIDER_ID,
                type: "model",
                display_name: `${m.id}${m.free ? " (free)" : ""}`,
                created_at: now,
                llmrouter_free: m.free,
                llmrouter_supported: m.supported,
            })),
            has_more: false,
        });
    }
    catch (e) {
        sendJson(res, 502, errorPayload("api_error", `model discovery failed: ${e.message}`));
    }
}
// ---------------------------------------------------------------------------
// POST /v1/chat/completions (OpenAI pass-through, for Codex & friends)
// ---------------------------------------------------------------------------
async function handleChatCompletions(req, res) {
    const apiKey = getProviderKey(PROVIDER_ID);
    if (!apiKey) {
        sendJson(res, 503, errorPayload("invalid_request_error", "no provider key configured"));
        return;
    }
    let body;
    try {
        body = JSON.parse((await readBody(req)).toString("utf8"));
    }
    catch {
        sendJson(res, 400, errorPayload("invalid_request_error", "invalid JSON body"));
        return;
    }
    const requestedModel = String(body.model ?? "");
    const wantsStream = body.stream === true;
    for (const candidate of buildFallbackCandidates(requestedModel)) {
        const upstream = await chatCompletion(apiKey, { ...body, model: candidate }).catch((e) => {
            log.warn(`[${candidate}] ${e.message}`);
            return null;
        });
        if (!upstream)
            continue;
        if (!upstream.ok) {
            const text = await upstream.text().catch(() => "");
            log.warn(`[${candidate}] upstream error HTTP ${upstream.status}: ${text.slice(0, 300)}`);
            if (!shouldTryNext(upstream.status, text)) {
                sendJson(res, upstream.status, errorPayload("api_error", text.slice(0, 800)));
                return;
            }
            continue;
        }
        if (candidate !== requestedModel)
            log.info(`fallback: "${requestedModel}" -> "${candidate}"`);
        if (wantsStream && upstream.body) {
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
            });
            const reader = upstream.body.getReader();
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    res.write(value);
                }
            }
            finally {
                res.end();
            }
        }
        else {
            const json = await upstream.json();
            sendJson(res, 200, json);
        }
        return;
    }
    sendJson(res, 502, errorPayload("api_error", "all upstream attempts failed"));
}
// ---------------------------------------------------------------------------
// POST /v1/responses (OpenAI Responses API, for Codex CLI)
// ---------------------------------------------------------------------------
async function handleResponses(req, res) {
    const apiKey = getProviderKey(PROVIDER_ID);
    if (!apiKey) {
        sendJson(res, 503, errorPayload("invalid_request_error", "no provider key configured"));
        return;
    }
    let body;
    try {
        body = JSON.parse((await readBody(req)).toString("utf8"));
    }
    catch {
        sendJson(res, 400, errorPayload("invalid_request_error", "invalid JSON body"));
        return;
    }
    const requestedModel = String(body.model ?? "");
    const wantsStream = body.stream === true;
    const chatBody = translateResponsesToChat(body);
    for (const candidate of buildFallbackCandidates(requestedModel)) {
        const upstream = await chatCompletion(apiKey, { ...chatBody, model: candidate }).catch((e) => {
            log.warn(`[${candidate}] ${e.message}`);
            return null;
        });
        if (!upstream)
            continue;
        if (!upstream.ok) {
            const text = await upstream.text().catch(() => "");
            log.warn(`[${candidate}] upstream error HTTP ${upstream.status}: ${text.slice(0, 300)}`);
            if (!shouldTryNext(upstream.status, text)) {
                sendJson(res, upstream.status, errorPayload("api_error", text.slice(0, 800)));
                return;
            }
            continue;
        }
        if (candidate !== requestedModel)
            log.info(`fallback: "${requestedModel}" -> "${candidate}"`);
        if (wantsStream && upstream.body) {
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
            });
            const translator = new ResponsesStreamTranslator(requestedModel);
            const reader = upstream.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    buffer += decoder.decode(value, { stream: true });
                    let sep;
                    while ((sep = buffer.indexOf("\n\n")) !== -1) {
                        const frame = buffer.slice(0, sep);
                        buffer = buffer.slice(sep + 2);
                        for (const line of frame.split("\n")) {
                            const trimmed = line.trim();
                            if (!trimmed.startsWith("data:"))
                                continue;
                            const data = trimmed.slice(5).trim();
                            if (!data || data === "[DONE]")
                                continue;
                            for (const ev of translator.ingestChunk(data))
                                res.write(ev);
                        }
                    }
                }
                for (const ev of translator.end())
                    res.write(ev);
                log.info(`[${candidate}] responses stream done`);
            }
            catch (e) {
                log.error(`responses stream error: ${e.message}`);
            }
            finally {
                res.end();
            }
        }
        else {
            const json = await upstream.json();
            sendJson(res, 200, translateChatToResponses(json, requestedModel));
        }
        return;
    }
    sendJson(res, 502, errorPayload("api_error", "all upstream attempts failed"));
}
// ---------------------------------------------------------------------------
// Server wiring
// ---------------------------------------------------------------------------
export function startServer(port) {
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const path = url.pathname;
        try {
            if (path.startsWith("/admin") || path === "/") {
                await handleAdminRequest(req, res, path);
                return;
            }
            if (req.method === "POST" && path === "/v1/messages") {
                await handleMessages(req, res);
                return;
            }
            if (req.method === "POST" && path === "/v1/messages/count_tokens") {
                await handleCountTokens(req, res);
                return;
            }
            if (req.method === "GET" && path === "/v1/models") {
                await handleModels(res);
                return;
            }
            if (req.method === "POST" && path === "/v1/chat/completions") {
                await handleChatCompletions(req, res);
                return;
            }
            if (req.method === "POST" && path === "/v1/responses") {
                await handleResponses(req, res);
                return;
            }
            if (req.method === "GET" && path === "/health") {
                sendJson(res, 200, { ok: true, providers: Object.keys(loadConfig().providers) });
                return;
            }
            sendJson(res, 404, errorPayload("not_found_error", `unknown route ${req.method} ${path}`));
        }
        catch (e) {
            log.error(`unhandled: ${e.stack}`);
            if (!res.headersSent) {
                sendJson(res, 500, errorPayload("api_error", "internal router error"));
            }
            else {
                res.end();
            }
        }
    });
    server.listen(port, "127.0.0.1", () => {
        log.info(`llmrouter listening on http://127.0.0.1:${port}`);
        log.info(`admin UI: http://127.0.0.1:${port}/`);
        console.log("");
        console.log("  Claude Code : ANTHROPIC_BASE_URL=http://127.0.0.1:" + port + " claude");
        console.log("  Codex       : codex --config model_providers.llmrouter.base_url=http://127.0.0.1:" + port + "/v1");
        console.log("");
    });
    return server;
}
