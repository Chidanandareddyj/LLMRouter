import { setProviderKey, loadConfig } from "../config.js";
import { log } from "../logger.js";
import { listProviderModels, validateKey } from "../providers/opencode-zen.js";
function sendJson(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
}
const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>llmrouter</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { font-family: ui-monospace, Consolas, monospace; background:#0d1117; color:#c9d1d9;
         max-width: 860px; margin: 0 auto; padding: 2rem 1rem; }
  h1 { font-size: 1.4rem; } h1 span { color:#58a6ff; }
  .card { background:#161b22; border:1px solid #30363d; border-radius:8px; padding:1.25rem; margin-bottom:1rem; }
  input[type=password], input[type=text] { width:100%; padding:.6rem; background:#0d1117; color:#c9d1d9;
         border:1px solid #30363d; border-radius:6px; font-family:inherit; font-size:.95rem; }
  button { padding:.55rem 1.1rem; background:#238636; color:#fff; border:none; border-radius:6px;
           cursor:pointer; font-family:inherit; margin-top:.6rem; }
  button:hover { background:#2ea043; }
  .status { margin-top:.6rem; font-size:.85rem; white-space:pre-wrap; }
  .ok { color:#3fb950; } .err { color:#f85149; }
  table { width:100%; border-collapse:collapse; font-size:.85rem; }
  th, td { text-align:left; padding:.35rem .5rem; border-bottom:1px solid #21262d; }
  .badge { display:inline-block; padding:.05rem .45rem; border-radius:10px; font-size:.72rem; }
  .free { background:#12351f; color:#3fb950; border:1px solid #238636; }
  .paid { background:#3a2a12; color:#d29922; border:1px solid #9e6a03; }
  .no { color:#f85149; }
  code { background:#21262d; padding:.1rem .35rem; border-radius:4px; font-size:.8rem; }
</style>
</head>
<body>
<h1><span>llmrouter</span> &mdash; local model gateway</h1>

<div class="card">
  <h3>OpenCode Zen API Key</h3>
  <input type="password" id="key" placeholder="sk-..." autocomplete="off">
  <br><button onclick="saveKey()">Save &amp; Validate</button>
  <div class="status" id="keystatus"></div>
</div>

<div class="card">
  <h3>Models <button style="margin:0 0 0 1rem; font-size:.75rem;" onclick="loadModels()">Refresh</button></h3>
  <table id="models"><thead><tr><th>Model ID</th><th>Cost</th><th>Routable</th></tr></thead><tbody></tbody></table>
</div>

<div class="card">
  <h3>Usage</h3>
  <p>Claude Code (routed session):<br><code>llmrouter claude</code> &nbsp;or&nbsp; <code>ANTHROPIC_BASE_URL=http://127.0.0.1:PORT claude -m &lt;model-id&gt;</code></p>
  <p>Enable the /model picker:<br><code>CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1</code> (set automatically by llmrouter)</p>
  <p>Codex CLI:<br><code>codex -m &lt;model-id&gt; -c model_provider=llmrouter</code> (run <code>llmrouter setup codex</code> once)</p>
</div>

<div class="card">
  <h3>Recent Log</h3>
  <div class="status" id="logs"></div>
</div>

<script>
async function saveKey() {
  const key = document.getElementById('key').value.trim();
  const el = document.getElementById('keystatus');
  if (!key) { el.className = 'status err'; el.textContent = 'enter a key first'; return; }
  el.className = 'status'; el.textContent = 'validating...';
  const r = await fetch('/admin/key', { method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ provider:'opencode-zen', key }) });
  const j = await r.json();
  el.className = 'status ' + (j.ok ? 'ok' : 'err');
  el.textContent = j.detail;
  if (j.ok) loadModels();
}
async function loadModels() {
  const r = await fetch('/admin/models');
  if (!r.ok) return;
  const j = await r.json();
  const tb = document.querySelector('#models tbody');
  tb.innerHTML = '';
  for (const m of j.models) {
    tb.innerHTML += '<tr><td>' + m.id + '</td><td><span class="badge ' + (m.free?'free':'paid') + '">' +
      (m.free?'FREE':'paid') + '</span></td><td>' + (m.supported?'yes':'<span class="no">no (non-chat API)</span>') + '</td></tr>';
  }
}
async function loadLogs() {
  try {
    const r = await fetch('/admin/logs');
    const j = await r.json();
    document.getElementById('logs').textContent = j.logs.slice(-15).map(l => '[' + l.ts.slice(11,19) + '] ' + l.level + ' ' + l.msg).join('\\n');
  } catch {}
}
loadModels(); loadLogs(); setInterval(loadLogs, 4000);
</script>
</body>
</html>`;
export async function handleAdminRequest(req, res, path) {
    if ((path === "/" || path === "/index.html") && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(PAGE);
        return;
    }
    if (path === "/admin/key" && req.method === "POST") {
        const chunks = [];
        for await (const c of req)
            chunks.push(c);
        let provider = "opencode-zen";
        let key = "";
        try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            provider = String(parsed.provider ?? provider);
            key = String(parsed.key ?? "");
        }
        catch {
            sendJson(res, 400, { ok: false, detail: "invalid JSON" });
            return;
        }
        if (!key) {
            sendJson(res, 400, { ok: false, detail: "missing key" });
            return;
        }
        if (provider !== "opencode-zen") {
            sendJson(res, 400, { ok: false, detail: `unknown provider "${provider}"` });
            return;
        }
        const v = await validateKey(key);
        if (v.ok) {
            setProviderKey(provider, key);
            log.info(`API key saved for ${provider}`);
        }
        sendJson(res, 200, v);
        return;
    }
    if (path === "/admin/models" && req.method === "GET") {
        const apiKey = loadConfig().providers["opencode-zen"]?.apiKey;
        if (!apiKey) {
            sendJson(res, 200, { models: [], configured: false });
            return;
        }
        try {
            const models = await listProviderModels(apiKey);
            sendJson(res, 200, { models, configured: true });
        }
        catch (e) {
            sendJson(res, 502, { models: [], configured: true, error: e.message });
        }
        return;
    }
    if (path === "/admin/logs" && req.method === "GET") {
        sendJson(res, 200, { logs: log.recent() });
        return;
    }
    if (path === "/admin/status" && req.method === "GET") {
        const cfg = loadConfig();
        sendJson(res, 200, {
            port: cfg.port,
            providers: Object.fromEntries(Object.entries(cfg.providers).map(([id, p]) => [id, { configured: !!p.apiKey, enabled: p.enabled }])),
            settings: cfg.settings,
        });
        return;
    }
    sendJson(res, 404, { error: "not found" });
}
