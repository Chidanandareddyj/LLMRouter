interface LogEntry {
  ts: string;
  level: "info" | "warn" | "error";
  msg: string;
}

const ring: LogEntry[] = [];
const RING_MAX = 200;

function push(level: LogEntry["level"], msg: string): void {
  const entry = { ts: new Date().toISOString(), level, msg };
  ring.push(entry);
  if (ring.length > RING_MAX) ring.shift();
  const line = `[${entry.ts}] ${level.toUpperCase()} ${msg}`;
  if (level === "error") console.error(line);
  else console.log(line);
}

export const log = {
  info: (msg: string) => push("info", msg),
  warn: (msg: string) => push("warn", msg),
  error: (msg: string) => push("error", msg),
  recent: (): LogEntry[] => [...ring],
};
