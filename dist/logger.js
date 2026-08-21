const ring = [];
const RING_MAX = 200;
function push(level, msg) {
    const entry = { ts: new Date().toISOString(), level, msg };
    ring.push(entry);
    if (ring.length > RING_MAX)
        ring.shift();
    const line = `[${entry.ts}] ${level.toUpperCase()} ${msg}`;
    if (level === "error")
        console.error(line);
    else
        console.log(line);
}
export const log = {
    info: (msg) => push("info", msg),
    warn: (msg) => push("warn", msg),
    error: (msg) => push("error", msg),
    recent: () => [...ring],
};
