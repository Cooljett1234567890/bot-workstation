// Terminal sessions for the right panel. A real PTY is handed to the browser through
// a WebSocket stream; xterm.js renders it. Used for generic terminal bots and for
// poking at a bot's workspace.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const sessions = new Map();
let n = 0;

// node-pty is optional. Without it we fall back to a pipe-based shell (no TTY
// semantics, but honest about it in the UI).
let pty = null;
try {
  pty = await import("node-pty").catch(() => null);
} catch {}

export function terminalOpen(client, { cwd, command, args, env, botId }) {
  const sid = `t${++n}`;
  const shell = command || process.env.SHELL || "/bin/bash";
  const shellArgs = args || (command ? [] : ["-l"]);
  const dir = cwd && fs.existsSync(cwd) ? cwd : process.env.HOME;
  if (pty?.spawn) {
    const p = pty.spawn(shell, shellArgs, {
      name: "xterm-256color",
      cols: 100,
      rows: 30,
      cwd: dir,
      env: { ...process.env, TERM: "xterm-256color", ...(env || {}) },
    });
    sessions.set(sid, { kind: "pty", p });
    p.onData((d) => client.send({ kind: "terminal-data", sessionId: sid, data: d }));
    p.onExit(({ exitCode }) => client.send({ kind: "terminal-exit", sessionId: sid, code: exitCode }));
  } else {
    const p = spawn(shell, shellArgs, {
      cwd: dir,
      env: { ...process.env, PS1: "\\w $ ", TERM: "dumb", ...(env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    sessions.set(sid, { kind: "pipe", p });
    p.stdout.on("data", (d) => client.send({ kind: "terminal-data", sessionId: sid, data: d.toString("utf8") }));
    p.stderr.on("data", (d) => client.send({ kind: "terminal-data", sessionId: sid, data: d.toString("utf8") }));
    p.on("exit", (code) => client.send({ kind: "terminal-exit", sessionId: sid, code }));
  }
  client.send({ kind: "terminal-open", sessionId: sid, shell, cwd: dir, tty: !!pty });
  return sid;
}

export function terminalWrite(sid, data) {
  const s = sessions.get(sid);
  if (!s) return;
  if (s.kind === "pty") s.p.write(data);
  else s.p.stdin.write(data);
}

export function terminalClose(sid) {
  const s = sessions.get(sid);
  if (!s) return;
  try {
    s.kind === "pty" ? s.p.kill() : s.p.kill("SIGTERM");
  } catch {}
  sessions.delete(sid);
}
