import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
const PID_PATH = join(homedir(), ".llmrouter", "router.pid");
export function writePid(pid) {
    writeFileSync(PID_PATH, String(pid));
}
export function clearPid() {
    try {
        unlinkSync(PID_PATH);
    }
    catch {
        /* ignore */
    }
}
export function getRunningPid() {
    if (!existsSync(PID_PATH))
        return null;
    const pid = parseInt(readFileSync(PID_PATH, "utf8").trim(), 10);
    if (Number.isNaN(pid))
        return null;
    try {
        process.kill(pid, 0); // signal 0 = liveness probe
        return pid;
    }
    catch {
        clearPid();
        return null;
    }
}
export async function isGatewayUp(port) {
    try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
            signal: AbortSignal.timeout(1500),
        });
        return res.ok;
    }
    catch {
        return false;
    }
}
