import { execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "../config.js";
const MARK_START = "# >>> llmrouter >>>";
const MARK_END = "# <<< llmrouter <<<";
function resolveOnPath(name) {
    try {
        const out = execSync(`where.exe ${name}`, { encoding: "utf8" });
        const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
        // prefer executables PowerShell can run directly; skip bash shims
        const pick = lines.find((l) => /\.exe$/i.test(l)) ??
            lines.find((l) => /\.cmd$/i.test(l)) ??
            lines.find((l) => /\.bat$/i.test(l)) ??
            lines.find((l) => /\.ps1$/i.test(l));
        return pick ?? null;
    }
    catch {
        return null;
    }
}
function getProfilePath() {
    // ask PowerShell itself so we match whatever host the user runs
    return execSync("powershell.exe -NoProfile -Command \"echo $PROFILE\"", {
        encoding: "utf8",
    }).trim();
}
export function initShell() {
    const cfg = loadConfig();
    const claudePath = resolveOnPath("claude");
    const codexPath = resolveOnPath("codex");
    if (!claudePath && !codexPath) {
        console.error("could not locate claude or codex on PATH; nothing to do");
        process.exit(1);
    }
    const block = buildBlock(cfg.port, claudePath, codexPath);
    const profilePath = getProfilePath();
    mkdirSync(dirname(profilePath), { recursive: true });
    if (!existsSync(profilePath)) {
        writeFileSync(profilePath, "");
    }
    let content = readFileSync(profilePath, "utf8");
    const re = new RegExp(`${MARK_START.replace(/[>]/g, "\\$&")}[\\s\\S]*?${MARK_END.replace(/[<]/g, "\\$&")}\\n?`);
    if (re.test(content)) {
        content = content.replace(re, block);
        console.log("updated existing llmrouter block in PowerShell profile");
    }
    else {
        content = content.replace(/\s*$/, "\n\n") + block;
        console.log("appended llmrouter block to PowerShell profile");
    }
    writeFileSync(profilePath, content);
    console.log(`profile: ${profilePath}`);
    console.log(`claude -> ${claudePath ?? "(not found)"}`);
    console.log(`codex  -> ${codexPath ?? "(not found)"}`);
    console.log("");
    console.log("Behavior (after restarting your terminal or `. $PROFILE`):");
    console.log("  gateway running  -> plain `claude` routes through llmrouter (default: mimo-v2.5-free)");
    console.log("                      `codex -m <model>` routes; plain `codex` stays native");
    console.log("  gateway stopped  -> both commands behave exactly like today");
}
function buildBlock(port, claudePath, codexPath) {
    const ps = escapePs(claudePath ?? "");
    const cs = escapePs(codexPath ?? "");
    return `${MARK_START}
function Test-LlmRouterGateway {
  try {
    $null = Invoke-WebRequest -Uri "http://127.0.0.1:${port}/health" -TimeoutSec 1 -UseBasicParsing
    return $true
  } catch { return $false }
}
${claudePath ? `function claude {
  if (Test-LlmRouterGateway) { llmrouter claude @args }
  else { & "${ps}" @args }
}` : ""}
${codexPath ? `function codex {
  $hasModel = $false
  foreach ($a in $args) { if ($a -eq '-m' -or $a -eq '--model') { $hasModel = $true } }
  if (Test-LlmRouterGateway -and $hasModel) { llmrouter codex @args }
  else { & "${cs}" @args }
}` : ""}
${MARK_END}
`;
}
function escapePs(s) {
    return s.replace(/'/g, "''");
}
