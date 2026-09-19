import http from "node:http";
import { getProviderKey, loadConfig } from "./config.js";
import { log } from "./logger.js";
import { chatCompletion, responsesCompletion, messagesCompletion, upstreamProtocol, zenErrorHint, isFreeModel, listProviderModels, FREE_FALLBACK_CHAIN, } from "./providers/opencode-zen.js";
import { translateRequestToOpenAI } from "./translate/anthropic-to-openai.js";
import { StreamTranslator, translateResponseToAnthropic, } from "./translate/openai-to-anthropic.js";
import { translateResponsesToChat } from "./translate/responses-to-openai.js";
import { ResponsesStreamTranslator, translateChatToResponses, } from "./translate/openai-to-responses.js";
import { BEDROCK_PREFIX, bedrockRoute, invokeBedrockChat, invokeBedrockMessages, invokeBedrockResponses, listBedrockModels, } from "./providers/aws-bedrock.js";
import { translateChatToResponsesRequest, ResponsesToChatChunks } from "./translate/chat-to-responses.js";
import { isBedrockConfigured } from "./providers/aws-bedrock.js";
import { NVIDIA_PREFIX, listNvidiaModels, isNvidiaConfigured, } from "./providers/nvidia-build.js";
import { isCompatModel, resolveCompatTarget, invokeCompatChat, listCompatModels, } from "./providers/compat.js";
import { handleAdminRequest } from "./admin/ui.js";
const PROVIDER_ID = "opencode-zen";
function resolveProvider(model) {
    if (model.startsWith(BEDROCK_PREFIX))
        return "aws-bedrock";
    if (model.startsWith(NVIDIA_PREFIX))
        return "nvidia-build";
    return "opencode-zen";
}
function stripPrefix(model) {
    return model.startsWith(BEDROCK_PREFIX) ? model.slice(BEDROCK_PREFIX.length) : model;
}
/** Hint for NVIDIA per-account enablement wall. */
function nvidiaHintSuffix(status, bodyText) {
    if (/Not found for account|Function .* Not found/i.test(bodyText)) {
        return " This model isn't enabled for your key — open https://build.nvidia.com/<model> while logged in and generate a fresh API key from that page (keys carry per-model entitlements). If it persists, ask NVIDIA support for the \"Public API Endpoints\" permission on your org.";
    }
    if (status === 401 || status === 403) {
        return " NVIDIA rejected the key — check it at https://build.nvidia.com (Get API Key) and re-paste it in the admin UI.";
    }
    return "";
}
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
    // Only fall back within the same upstream protocol — cross-protocol
    // fallback (e.g. responses -> chat) would change tool schemas and confuse
    // clients. FREE_FALLBACK_CHAIN is chat-only, so responses-protocol free
    // models (muse-spark free) get no fallback.
    const proto = upstreamProtocol(requestedModel);
    const rest = FREE_FALLBACK_CHAIN.filter((m) => m !== requestedModel && upstreamProtocol(m) === proto);
    return [requestedModel, ...rest];
}
function zenHintSuffix(status, bodyText) {
    const hint = zenErrorHint(status, bodyText);
    return hint ? ` ${hint}` : "";
}
/**
 * Strip Codex-only Responses params that Zen rejects with
 * "[1210] Invalid API parameter", and normalize tools to the only shape
 * Zen accepts: `{ type: "function", name, description?, parameters? }`.
 * - drops: store, include, prompt_cache_key, client_metadata,
 *   parallel_tool_calls, reasoning:null, previous_response_id passthrough ok
 * - flattens `{ type: "namespace", tools: [...] }` into individual functions
 * - drops web_search/mcp/other non-function types
 * - ensures max_output_tokens has a sane default (Codex sometimes omits it)
 */
function sanitizeResponsesBody(body) {
    const out = { ...body };
    for (const k of [
        "store",
        "include",
        "prompt_cache_key",
        "client_metadata",
        "parallel_tool_calls",
        "previous_response_id",
    ]) {
        delete out[k];
    }
    if (out.reasoning == null)
        delete out.reasoning;
    const tools = out.tools;
    if (Array.isArray(tools)) {
        const flat = [];
        for (const t of tools) {
            if (!t || typeof t !== "object")
                continue;
            if (t.type === "function" && typeof t.name === "string") {
                flat.push(t);
            }
            else if (Array.isArray(t.tools)) {
                // namespace-style grouping: { type: "namespace", tools: [...] }
                for (const inner of t.tools) {
                    if (inner?.type === "function" && typeof inner.name === "string")
                        flat.push(inner);
                }
            }
            // else: web_search, mcp, computer_use etc. — dropped (Zen 1210)
        }
        if (flat.length)
            out.tools = flat;
        else
            delete out.tools;
    }
    if (out.max_output_tokens == null && out.max_tokens == null) {
        out.max_output_tokens = 4096;
    }
    return out;
}
// ---------------------------------------------------------------------------
// OpenAI-compatible providers (nvidia-build + user-defined compat entries)
// ---------------------------------------------------------------------------
/**
 * Unified handler for any OpenAI-compatible upstream. The client may speak
 * Anthropic Messages, OpenAI chat, or OpenAI Responses; the upstream always
 * speaks chat completions, so we translate in/out as needed.
 */
async function handleCompat(clientFormat, target, requestedModel, res, clientBody, wantsStream) {
    const rawId = requestedModel.slice(target.prefix.length);
    let chatBody;
    if (clientFormat === "messages") {
        chatBody = translateRequestToOpenAI(clientBody);
    }
    else if (clientFormat === "responses") {
        chatBody = translateResponsesToChat(clientBody);
    }
    else {
        chatBody = clientBody;
    }
    let upstream;
    try {
        upstream = await invokeCompatChat(target, { ...chatBody, model: rawId }, rawId);
    }
    catch (e) {
        sendJson(res, 502, errorPayload("api_error", `${target.label} error: ${e.message}`));
        return;
    }
    if (!upstream.ok || !upstream.body) {
        const text = await upstream.text().catch(() => "");
        log.warn(`[${target.label}${rawId}] HTTP ${upstream.status}: ${text.slice(0, 300)}`);
        const hint = target.prefix === NVIDIA_PREFIX ? nvidiaHintSuffix(upstream.status, text) : "";
        sendJson(res, upstream.status, errorPayload("api_error", `${text.slice(0, 800)}${hint}`));
        return;
    }
    // ---- chat client: pass through untouched ----
    if (clientFormat === "chat") {
        if (wantsStream) {
            sseHead(res);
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
            sendJson(res, 200, JSON.parse(await upstream.text()));
        }
        return;
    }
    // ---- Anthropic messages client ----
    if (clientFormat === "messages") {
        if (wantsStream) {
            await pipeStreaming(upstream, res, requestedModel, `${target.label}${rawId}`);
        }
        else {
            const json = (await upstream.json());
            const translated = translateResponseToAnthropic(json, requestedModel);
            log.info(`[${target.label}${rawId}] ok (${translated.usage.input_tokens}in/${translated.usage.output_tokens}out)`);
            sendJson(res, 200, translated);
        }
        return;
    }
    // ---- OpenAI Responses client (Codex) ----
    if (wantsStream) {
        sseHead(res);
        const translator = new ResponsesStreamTranslator(requestedModel);
        await readSSEFrames(upstream, (data) => {
            for (const ev of translator.ingestChunk(data))
                res.write(ev);
        });
        for (const ev of translator.end())
            res.write(ev);
        log.info(`[${target.label}${rawId}] responses stream done`);
        res.end();
    }
    else {
        const json = await upstream.json();
        sendJson(res, 200, translateChatToResponses(json, requestedModel));
    }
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
    // ---- provider dispatch ----
    if (resolveProvider(requestedModel) === "aws-bedrock") {
        await handleBedrock("messages", requestedModel, res, {
            anthropicReq,
            openAIBody: translateRequestToOpenAI(anthropicReq),
        }, wantsStream);
        return;
    }
    // ---- OpenAI-compatible providers (nvidia-build + user-defined compat) ----
    if (isCompatModel(requestedModel)) {
        const target = resolveCompatTarget(requestedModel);
        if (!target) {
            sendJson(res, 503, errorPayload("invalid_request_error", `provider for "${requestedModel}" is not configured. NVIDIA: paste your key in the admin UI. Others: llmrouter add-provider <prefix> <baseUrl> <apiKey>.`));
            return;
        }
        await handleCompat("messages", target, requestedModel, res, anthropicReq, wantsStream);
        return;
    }
    const proto = upstreamProtocol(requestedModel);
    if (proto === "gemini") {
        sendJson(res, 400, errorPayload("invalid_request_error", `model "${requestedModel}" uses Google Gemini protocol via Zen (/v1/models/<id>), not bridged in this router version. Use a chat, responses (gpt/grok/muse-spark), or messages (claude/qwen) model.`));
        return;
    }
    // ---- native messages passthrough (claude-*, qwen*) ----
    // Client already speaks Anthropic; upstream speaks Anthropic. No translation.
    if (proto === "messages") {
        const candidates = buildFallbackCandidates(requestedModel);
        let lastError = "";
        for (let i = 0; i < candidates.length; i++) {
            const candidate = candidates[i];
            let upstream;
            try {
                upstream = await messagesCompletion(apiKey, { ...anthropicReq, model: candidate });
            }
            catch (e) {
                lastError = `upstream connection error: ${e.message}`;
                log.warn(`[${candidate}] ${lastError}`);
                continue;
            }
            if (!upstream.ok) {
                const text = await upstream.text().catch(() => "");
                lastError = `HTTP ${upstream.status}: ${text.slice(0, 400)}${zenHintSuffix(upstream.status, text)}`;
                log.warn(`[${candidate}] upstream error ${lastError}`);
                if (!shouldTryNext(upstream.status, text))
                    break;
                continue;
            }
            if (i > 0)
                log.info(`fallback: "${requestedModel}" -> "${candidate}"`);
            if (wantsStream && upstream.body) {
                sseHead(res);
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
                log.info(`[${candidate}] messages stream done`);
            }
            else {
                const json = await upstream.json();
                sendJson(res, 200, json);
            }
            return;
        }
        sendJson(res, 502, errorPayload("api_error", `all upstream attempts failed. Last error: ${lastError}`));
        return;
    }
    // ---- responses-protocol bridge (gpt-*, grok-*, muse-spark-*) ----
    // Anthropic -> chat (existing) -> Responses request -> Zen /responses ->
    // Responses SSE -> chat chunks -> Anthropic SSE.
    if (proto === "responses") {
        const chatBody = translateRequestToOpenAI(anthropicReq);
        const responsesReq = translateChatToResponsesRequest({
            ...chatBody,
            model: requestedModel,
        });
        responsesReq.stream = true; // always stream upstream; aggregate if client didn't ask
        let upstream;
        try {
            upstream = await responsesCompletion(apiKey, { ...responsesReq, model: requestedModel });
        }
        catch (e) {
            sendJson(res, 502, errorPayload("api_error", `upstream connection error: ${e.message}`));
            return;
        }
        if (!upstream.ok || !upstream.body) {
            const text = await upstream.text().catch(() => "");
            sendJson(res, upstream.status, errorPayload("api_error", `${text.slice(0, 800)}${zenHintSuffix(upstream.status, text)}`));
            return;
        }
        const translator = new StreamTranslator(requestedModel);
        const bridge = new ResponsesToChatChunks(requestedModel);
        if (wantsStream) {
            sseHead(res);
            await readSSEFrames(upstream, (data) => {
                for (const synth of bridge.ingest(data)) {
                    for (const ev of translator.ingestChunk(synth))
                        res.write(ev);
                }
            }, () => bridge.isCompleted());
            for (const ev of translator.end())
                res.write(ev);
            const u = translator.getUsage();
            log.info(`[${requestedModel}] responses->messages stream done (${u.input_tokens}in/${u.output_tokens}out)`);
            res.end();
        }
        else {
            const agg = new ChatChunkAggregator(requestedModel);
            await readSSEFrames(upstream, (data) => {
                for (const synth of bridge.ingest(data))
                    agg.ingest(synth);
            }, () => bridge.isCompleted());
            const translated = translateResponseToAnthropic(agg.result(), requestedModel);
            sendJson(res, 200, translated);
        }
        return;
    }
    // ---- chat protocol (deepseek/glm/kimi/minimax/mimo/...) ----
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
            lastError = `HTTP ${upstream.status}: ${text.slice(0, 400)}${zenHintSuffix(upstream.status, text)}`;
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
// Bedrock provider handling
// ---------------------------------------------------------------------------
/** Shared SSE frame parser: feeds every `data:` payload to onFrame.
 *  shouldStop() lets the caller end early (e.g. upstream never closes the stream). */
async function readSSEFrames(upstream, onFrame, shouldStop) {
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
        for (;;) {
            if (shouldStop?.()) {
                reader.cancel().catch(() => { });
                return;
            }
            const { done, value } = await reader.read();
            if (done)
                return;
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
                    onFrame(data);
                }
            }
        }
    }
    catch {
        /* aborted/cancelled */
    }
}
/** Aggregates synthetic chat chunks into a full completion (non-stream path). */
class ChatChunkAggregator {
    text = "";
    reasoning = "";
    tools = new Map();
    finish = null;
    usage = null;
    model;
    constructor(model) {
        this.model = model;
    }
    ingest(chunkJson) {
        let chunk;
        try {
            chunk = JSON.parse(chunkJson);
        }
        catch {
            return;
        }
        if (chunk.usage && (!chunk.choices || chunk.choices.length === 0)) {
            this.usage = chunk.usage;
            return;
        }
        const choice = chunk.choices?.[0];
        if (!choice)
            return;
        const d = choice.delta ?? {};
        if (typeof d.content === "string")
            this.text += d.content;
        if (typeof d.reasoning === "string")
            this.reasoning += d.reasoning;
        for (const tc of d.tool_calls ?? []) {
            const idx = tc.index ?? 0;
            const cur = this.tools.get(idx) ?? { id: "", name: "", args: "" };
            if (tc.id)
                cur.id = tc.id;
            if (tc.function?.name)
                cur.name += tc.function.name;
            if (tc.function?.arguments)
                cur.args += tc.function.arguments;
            this.tools.set(idx, cur);
        }
        if (choice.finish_reason)
            this.finish = choice.finish_reason;
    }
    result() {
        const message = { role: "assistant", content: this.text || null };
        if (this.reasoning)
            message.reasoning_content = this.reasoning;
        if (this.tools.size) {
            message.tool_calls = [...this.tools.values()].map((t, i) => ({
                index: i,
                id: t.id,
                type: "function",
                function: { name: t.name, arguments: t.args },
            }));
        }
        return {
            object: "chat.completion",
            model: this.model,
            choices: [{ index: 0, message, finish_reason: this.finish ?? "stop" }],
            usage: this.usage ?? {},
        };
    }
}
function sseHead(res) {
    res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
    });
}
/**
 * Unified Bedrock request handler.
 * clientFormat: which protocol the CLIENT spoke; upstream routing is decided
 * per-model family (claude -> Messages, grok -> Responses, rest -> Chat).
 */
async function handleBedrock(clientFormat, requestedModel, res, payload, wantsStream) {
    if (!isBedrockConfigured()) {
        sendJson(res, 503, errorPayload("invalid_request_error", "aws-bedrock provider not configured. Open the admin UI and paste your Bedrock API key."));
        return;
    }
    const rawId = stripPrefix(requestedModel);
    const route = bedrockRoute(rawId);
    try {
        // ---- Claude family: native Anthropic passthrough ----
        if (route === "messages") {
            if (clientFormat !== "messages" || !payload.anthropicReq) {
                sendJson(res, 400, errorPayload("invalid_request_error", `Bedrock Claude models are only available via /v1/messages (Claude Code). Requested via ${clientFormat}.`));
                return;
            }
            const upstream = await invokeBedrockMessages(payload.anthropicReq, rawId);
            if (!upstream.ok) {
                const text = await upstream.text().catch(() => "");
                log.warn(`[bedrock ${rawId}] HTTP ${upstream.status}: ${text.slice(0, 300)}`);
                sendJson(res, upstream.status, errorPayload("api_error", text.slice(0, 800)));
                return;
            }
            if (wantsStream && upstream.body) {
                sseHead(res);
                const reader = upstream.body.getReader();
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    res.write(value); // native Anthropic SSE — pass through untouched
                }
                res.end();
            }
            else {
                sendJson(res, 200, JSON.parse(await upstream.json().then((j) => JSON.stringify(j))));
            }
            return;
        }
        // ---- GPT/DeepSeek/GLM/etc -> chat route ; Grok -> responses route ----
        if (!payload.openAIBody) {
            sendJson(res, 400, errorPayload("invalid_request_error", "missing translated body"));
            return;
        }
        const internalChat = { ...payload.openAIBody, model: rawId };
        let upstream;
        let bridge = null;
        if (route === "responses") {
            const reqBody = translateChatToResponsesRequest(internalChat);
            upstream = await invokeBedrockResponses(reqBody, rawId);
            bridge = new ResponsesToChatChunks(requestedModel);
        }
        else {
            upstream = await invokeBedrockChat(internalChat, rawId);
        }
        if (!upstream.ok) {
            const text = await upstream.text().catch(() => "");
            log.warn(`[bedrock ${rawId}] HTTP ${upstream.status}: ${text.slice(0, 300)}`);
            sendJson(res, upstream.status, errorPayload("api_error", text.slice(0, 800)));
            return;
        }
        /** Feed upstream SSE into synthetic chat chunks (bridged when needed). */
        const pumpChunks = async (onChunk) => {
            await readSSEFrames(upstream, (data) => {
                if (bridge) {
                    for (const synth of bridge.ingest(data))
                        onChunk(synth);
                }
                else {
                    onChunk(data);
                }
            }, bridge ? () => bridge.isCompleted() : undefined);
        };
        if (clientFormat === "messages") {
            const translator = new StreamTranslator(requestedModel);
            if (wantsStream && upstream.body) {
                sseHead(res);
                await pumpChunks((c) => {
                    for (const ev of translator.ingestChunk(c))
                        res.write(ev);
                });
                for (const ev of translator.end())
                    res.write(ev);
                const u = translator.getUsage();
                log.info(`[bedrock ${rawId}] stream done (${u.input_tokens}in/${u.output_tokens}out)`);
                res.end();
            }
            else {
                if (bridge) {
                    // upstream spoke Responses-SSE; aggregate synthetic chunks
                    const agg = new ChatChunkAggregator(requestedModel);
                    await pumpChunks((c) => agg.ingest(c));
                    const translated = translateResponseToAnthropic(agg.result(), requestedModel);
                    sendJson(res, 200, translated);
                }
                else {
                    // native chat JSON completion
                    const json = await upstream.json();
                    sendJson(res, 200, translateResponseToAnthropic(json, requestedModel));
                }
            }
            return;
        }
        if (clientFormat === "responses") {
            const translator = new ResponsesStreamTranslator(requestedModel);
            if (wantsStream && upstream.body) {
                sseHead(res);
                await pumpChunks((c) => {
                    for (const ev of translator.ingestChunk(c))
                        res.write(ev);
                });
                for (const ev of translator.end())
                    res.write(ev);
                log.info(`[bedrock ${rawId}] responses stream done`);
                res.end();
            }
            else if (bridge) {
                const agg = new ChatChunkAggregator(requestedModel);
                await pumpChunks((c) => agg.ingest(c));
                sendJson(res, 200, translateChatToResponses(agg.result(), requestedModel));
            }
            else {
                const json = await upstream.json();
                sendJson(res, 200, translateChatToResponses(json, requestedModel));
            }
            return;
        }
        // clientFormat === "chat"
        if (wantsStream && upstream.body && !bridge) {
            sseHead(res);
            const reader = upstream.body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                res.write(value); // native OpenAI SSE
            }
            res.end();
        }
        else if (wantsStream && upstream.body && bridge) {
            sseHead(res);
            await pumpChunks((c) => res.write(`data: ${c}\n\n`));
            res.write("data: [DONE]\n\n");
            res.end();
        }
        else {
            if (bridge) {
                const agg = new ChatChunkAggregator(requestedModel);
                await pumpChunks((c) => agg.ingest(c));
                sendJson(res, 200, agg.result());
            }
            else {
                sendJson(res, 200, JSON.parse(await upstream.text()));
            }
        }
    }
    catch (e) {
        log.error(`[bedrock] ${e.message}`);
        if (!res.headersSent) {
            sendJson(res, 502, errorPayload("api_error", `bedrock error: ${e.message}`));
        }
        else {
            res.end();
        }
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
    if (!apiKey && !isBedrockConfigured() && !isNvidiaConfigured()) {
        sendJson(res, 503, errorPayload("not_found_error", "no provider key configured"));
        return;
    }
    try {
        const models = apiKey ? await listProviderModels(apiKey) : [];
        const cfg = loadConfig();
        const visible = models.filter((m) => m.supported || cfg.settings.exposeNonChatModels);
        const now = new Date().toISOString();
        const data = visible.map((m) => ({
            id: m.id,
            object: "model",
            created: Math.floor(Date.now() / 1000),
            owned_by: PROVIDER_ID,
            type: "model",
            display_name: `${m.id}${m.free ? " (free)" : ""}`,
            created_at: now,
            llmrouter_free: m.free,
            llmrouter_supported: m.supported,
        }));
        // merge AWS Bedrock catalog when configured
        if (isBedrockConfigured()) {
            try {
                for (const m of await listBedrockModels()) {
                    data.push({
                        id: m.id,
                        object: "model",
                        created: Math.floor(Date.now() / 1000),
                        owned_by: "aws-bedrock",
                        type: "model",
                        display_name: m.id,
                        created_at: now,
                        llmrouter_free: false,
                        llmrouter_supported: true,
                        llmrouter_region: m.region,
                        llmrouter_route: m.route,
                    });
                }
            }
            catch (e) {
                log.warn(`bedrock model merge failed: ${e.message}`);
            }
        }
        // merge NVIDIA Build catalog when configured
        if (isNvidiaConfigured()) {
            try {
                for (const m of await listNvidiaModels()) {
                    data.push({
                        id: m.id,
                        object: "model",
                        created: Math.floor(Date.now() / 1000),
                        owned_by: "nvidia-build",
                        type: "model",
                        display_name: m.id,
                        created_at: now,
                        llmrouter_free: false,
                        llmrouter_supported: true,
                        llmrouter_route: "chat",
                    });
                }
            }
            catch (e) {
                log.warn(`nvidia model merge failed: ${e.message}`);
            }
        }
        // merge user-defined OpenAI-compatible providers
        for (const p of loadConfig().compat ?? []) {
            if (p.enabled === false)
                continue;
            try {
                const ids = await listCompatModels({
                    prefix: p.prefix,
                    baseUrl: p.baseUrl.replace(/\/$/, ""),
                    apiKey: p.apiKey,
                    label: p.prefix,
                });
                for (const id of ids) {
                    data.push({
                        id: p.prefix + id,
                        object: "model",
                        created: Math.floor(Date.now() / 1000),
                        owned_by: p.prefix.replace(/\/$/, ""),
                        type: "model",
                        display_name: p.prefix + id,
                        created_at: now,
                        llmrouter_free: false,
                        llmrouter_supported: true,
                        llmrouter_route: "chat",
                    });
                }
            }
            catch (e) {
                log.warn(`compat model merge failed for ${p.prefix}: ${e.message}`);
            }
        }
        // `data` = OpenAI standard; `models` alias = Codex v0.155+ manager
        // expects a top-level `models` field and errors otherwise (non-fatal,
        // falls back to default metadata, but noisy).
        sendJson(res, 200, { object: "list", data, models: data, has_more: false });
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
    if (!requestedModel) {
        sendJson(res, 400, errorPayload("invalid_request_error", "missing model"));
        return;
    }
    const wantsStream = body.stream === true;
    const proto = upstreamProtocol(requestedModel);
    // ---- provider dispatch ----
    if (resolveProvider(requestedModel) === "aws-bedrock") {
        await handleBedrock("chat", requestedModel, res, { openAIBody: body }, wantsStream);
        return;
    }
    // ---- OpenAI-compatible providers (nvidia-build + user-defined compat) ----
    if (isCompatModel(requestedModel)) {
        const target = resolveCompatTarget(requestedModel);
        if (!target) {
            sendJson(res, 503, errorPayload("invalid_request_error", `provider for "${requestedModel}" is not configured. NVIDIA: admin UI. Others: llmrouter add-provider <prefix> <baseUrl> <apiKey>.`));
            return;
        }
        await handleCompat("chat", target, requestedModel, res, body, wantsStream);
        return;
    }
    if (proto === "gemini") {
        sendJson(res, 400, errorPayload("invalid_request_error", `model "${requestedModel}" uses Google Gemini protocol via Zen, not bridged in this version. Use a chat (deepseek/glm/kimi/minimax), responses (gpt/grok/muse-spark), or messages (claude/qwen) model.`));
        return;
    }
    // ---- responses-protocol bridge (gpt/grok/muse-spark via chat client) ----
    if (proto === "responses") {
        const responsesReq = translateChatToResponsesRequest(body);
        responsesReq.stream = true; // always stream upstream; aggregate for non-stream clients
        let upstream;
        try {
            upstream = await responsesCompletion(apiKey, { ...responsesReq, model: requestedModel });
        }
        catch (e) {
            sendJson(res, 502, errorPayload("api_error", `upstream connection error: ${e.message}`));
            return;
        }
        if (!upstream.ok || !upstream.body) {
            const text = await upstream.text().catch(() => "");
            sendJson(res, upstream.status, errorPayload("api_error", `${text.slice(0, 800)}${zenHintSuffix(upstream.status, text)}`));
            return;
        }
        const bridge = new ResponsesToChatChunks(requestedModel);
        if (wantsStream) {
            sseHead(res);
            await readSSEFrames(upstream, (data) => {
                for (const synth of bridge.ingest(data))
                    res.write(`data: ${synth}\n\n`);
            }, () => bridge.isCompleted());
            res.write("data: [DONE]\n\n");
            res.end();
            log.info(`[${requestedModel}] responses->chat stream done`);
        }
        else {
            const agg = new ChatChunkAggregator(requestedModel);
            await readSSEFrames(upstream, (data) => {
                for (const synth of bridge.ingest(data))
                    agg.ingest(synth);
            }, () => bridge.isCompleted());
            sendJson(res, 200, agg.result());
        }
        return;
    }
    // ---- messages-protocol via chat client: not bridged yet ----
    if (proto === "messages") {
        sendJson(res, 400, errorPayload("invalid_request_error", `model "${requestedModel}" speaks Anthropic Messages upstream. Call it via Claude Code (/v1/messages), not /v1/chat/completions. Or pick a chat-protocol model (deepseek/glm/kimi/minimax/mimo) for this endpoint.`));
        return;
    }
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
                sendJson(res, upstream.status, errorPayload("api_error", `${text.slice(0, 800)}${zenHintSuffix(upstream.status, text)}`));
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
    if (!requestedModel) {
        sendJson(res, 400, errorPayload("invalid_request_error", "missing model"));
        return;
    }
    const wantsStream = body.stream === true;
    const proto = upstreamProtocol(requestedModel);
    const cleanBody = sanitizeResponsesBody(body);
    // ---- provider dispatch ----
    if (resolveProvider(requestedModel) === "aws-bedrock") {
        const chatBody = translateResponsesToChat(cleanBody);
        await handleBedrock("responses", requestedModel, res, { openAIBody: chatBody }, wantsStream);
        return;
    }
    // ---- OpenAI-compatible providers via chat bridge (Codex speaks Responses, upstream speaks chat) ----
    if (isCompatModel(requestedModel)) {
        const target = resolveCompatTarget(requestedModel);
        if (!target) {
            sendJson(res, 503, errorPayload("invalid_request_error", `provider for "${requestedModel}" is not configured. NVIDIA: admin UI. Others: llmrouter add-provider <prefix> <baseUrl> <apiKey>.`));
            return;
        }
        await handleCompat("responses", target, requestedModel, res, cleanBody, wantsStream);
        return;
    }
    if (proto === "gemini") {
        sendJson(res, 400, errorPayload("invalid_request_error", `model "${requestedModel}" uses Google Gemini protocol via Zen, not bridged in this version. Pick a responses (gpt/grok/muse-spark), chat (deepseek/glm/kimi), or messages (claude/qwen via Claude Code) model.`));
        return;
    }
    // ---- native responses passthrough (gpt-*, grok-*, muse-spark-*) ----
    // Codex speaks Responses; upstream speaks Responses. Sanitize Codex-only
    // params/tools first (Zen rejects store/include/namespace/web_search).
    if (proto === "responses") {
        const candidates = buildFallbackCandidates(requestedModel);
        let lastError = "";
        for (let i = 0; i < candidates.length; i++) {
            const candidate = candidates[i];
            let upstream;
            try {
                upstream = await responsesCompletion(apiKey, { ...cleanBody, model: candidate });
            }
            catch (e) {
                lastError = `upstream connection error: ${e.message}`;
                log.warn(`[${candidate}] ${lastError}`);
                continue;
            }
            if (!upstream.ok) {
                const text = await upstream.text().catch(() => "");
                lastError = `HTTP ${upstream.status}: ${text.slice(0, 400)}${zenHintSuffix(upstream.status, text)}`;
                log.warn(`[${candidate}] upstream error ${lastError}`);
                if (!shouldTryNext(upstream.status, text)) {
                    sendJson(res, upstream.status, errorPayload("api_error", `${text.slice(0, 800)}${zenHintSuffix(upstream.status, text)}`));
                    return;
                }
                continue;
            }
            if (i > 0)
                log.info(`fallback: "${requestedModel}" -> "${candidate}"`);
            if (wantsStream && upstream.body) {
                // Zen omits some events Codex expects (created/added/done); our
                // ResponsesStreamTranslator path normalizes, but native passthrough
                // preserves upstream timing. Pass through untouched — Codex tolerates
                // missing created events when the delta/completed sequence is intact.
                sseHead(res);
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
                log.info(`[${candidate}] responses stream done`);
            }
            else {
                sendJson(res, 200, JSON.parse(await upstream.text()));
            }
            return;
        }
        sendJson(res, 502, errorPayload("api_error", `all upstream attempts failed. Last error: ${lastError}`));
        return;
    }
    // ---- messages-protocol via Codex: not bridged yet ----
    if (proto === "messages") {
        sendJson(res, 400, errorPayload("invalid_request_error", `model "${requestedModel}" speaks Anthropic Messages upstream. Use it via Claude Code (llmrouter claude -m ${requestedModel}), not Codex. For Codex pick a responses model (gpt-*/grok-*/muse-spark-*) or chat model (deepseek/glm/kimi/minimax).`));
        return;
    }
    // ---- chat protocol bridge (existing path) ----
    const chatBody = translateResponsesToChat(cleanBody);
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
                sendJson(res, upstream.status, errorPayload("api_error", `${text.slice(0, 800)}${zenHintSuffix(upstream.status, text)}`));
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
