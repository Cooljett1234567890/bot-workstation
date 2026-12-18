// Terminal sessions for the right panel. A real PTY is handed to the browser through
// a WebSocket stream; xterm.js renders it. Used for generic terminal bots and for
// poking at a bot's workspace.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const sessions = new Map();
let n = 0;

// node-pty is optional. Without it we allocate a real PTY through util-linux
// `script -qfc <command> /dev/null`, so programs still see a tty (isatty true,
// /dev/pts/N, line editing, colours). Only if `script` is missing do we fall back
// to a plain pipe shell, and we say so in the open message.
let pty = null;
try {
  pty = await import("node-pty").catch(() => null);
} catch {}

function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

export function terminalOpen(client, { cwd, command, args, env, botId, stripEnv }) {
  const sid = `t${++n}`;
  const shell = command || process.env.SHELL || "/bin/bash";
  const shellArgs = args || (command ? [] : ["-l"]);
  const dir = cwd && fs.existsSync(cwd) ? cwd : process.env.HOME;
  const inherited = { ...process.env };
  const strip = new Set((stripEnv || []).map((k) => String(k).toUpperCase()));
  if (strip.size) {
    for (const k of Object.keys(inherited)) if (strip.has(k.toUpperCase())) delete inherited[k];
  }
  const baseEnv = { ...inherited, TERM: "xterm-256color", COLORTERM: "truecolor", COLUMNS: "100", LINES: "30", ...(env || {}), ...(botId ? { BOTWS_BOT_ID: botId } : {}) };
  const send = (obj) => {
    try {
      client.send(obj);
    } catch {}
  };
  let backend = "pipe";
  if (pty?.spawn) {
    backend = "pty";
    const p = pty.spawn(shell, shellArgs, {
      name: "xterm-256color",
      cols: 100,
      rows: 30,
      cwd: dir,
      env: baseEnv,
    });
    sessions.set(sid, { kind: backend, p });
    p.onData((d) => send({ kind: "terminal-data", sessionId: sid, data: d }));
    p.onExit(({ exitCode }) => {
      send({ kind: "terminal-exit", sessionId: sid, code: exitCode });
      sessions.delete(sid);
    });
  } else {
    const hasScript = fs.existsSync("/usr/bin/script") || fs.existsSync("/bin/script");
    let p;
    if (hasScript) {
      backend = "pty-script";
      const line = [shell, ...shellArgs].map(shq).join(" ");
      p = spawn("/usr/bin/script", ["-qfc", line, "/dev/null"], {
        cwd: dir,
        env: baseEnv,
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
    } else {
      p = spawn(shell, shellArgs, {
        cwd: dir,
        env: { ...baseEnv, PS1: "\\w $ ", TERM: "dumb" },
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
    }
    sessions.set(sid, { kind: backend, p });
    const out = (d) => send({ kind: "terminal-data", sessionId: sid, data: d.toString("utf8") });
    p.stdout.on("data", out);
    p.stderr.on("data", out);
    p.on("exit", (code) => {
      send({ kind: "terminal-exit", sessionId: sid, code });
      sessions.delete(sid);
    });
    p.on("error", (e) => {
      send({ kind: "terminal-data", sessionId: sid, data: `\r\n[terminal error: ${e.message}]\r\n` });
      send({ kind: "terminal-exit", sessionId: sid, code: 1 });
      sessions.delete(sid);
    });
  }
  send({ kind: "terminal-open", sessionId: sid, shell, cwd: dir, tty: backend !== "pipe", backend, cols: 100, rows: 30 });
  return sid;
}

export function terminalWrite(sid, data) {
  const s = sessions.get(sid);
  if (!s || s.p.stdin.destroyed) return;
  try {
    s.p.stdin.write(data);
  } catch {}
}

export function terminalClose(sid) {
  const s = sessions.get(sid);
  if (!s) return;
  try {
    if (s.kind === "pty") s.p.kill();
    else {
      try { process.kill(-s.p.pid, "SIGHUP"); } catch {}
      try { process.kill(-s.p.pid, "SIGTERM"); } catch {}
    }
  } catch {}
  sessions.delete(sid);
}

export function terminalSessions() {
  return [...sessions.keys()];
}
