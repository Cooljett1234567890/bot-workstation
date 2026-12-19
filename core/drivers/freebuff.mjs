// Freebuff native driver: drives the `freebuff` CLI through a real PTY, ported from
// the Python T3 adapter's `run_freebuff`. Freebuff has no one-shot prompt flag, so
// the driver opens its TUI, waits for it to settle, types the prompt, and reads the
// rendered terminal text back out (ANSI stripped, last 6000 chars).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { id, scrub } from "../util.mjs";

export const meta = {
  id: "freebuff",
  label: "Freebuff (PTY CLI)",
  kind: "adapter",
  description:
    "Native PTY wrapper around the installed `freebuff` CLI. No prompt flag exists, so it opens the TUI, sends the prompt after it settles, and returns the clean terminal reply.",
  requires: "`freebuff` CLI on PATH and signed in",
  acceptsModel: true,
};

const HOME = process.env.HOME || os.homedir();
export const FREEBUFF_MODELS = [
  { id: "deepseek-v4.1-flash-fast", name: "DeepSeek V4.1 Flash Fast" },
  { id: "deepseek-v4.1-flash-slow", name: "DeepSeek V4.1 Flash Slow" },
  { id: "beam", name: "Beam" },
  { id: "nemotron", name: "Nemotron" },
  { id: "glyph", name: "Glyph" },
  { id: "solar", name: "Solar" },
];
export const DEFAULT_MODEL = FREEBUFF_MODELS[0].id;
const NO_OUTPUT = "(freebuff produced no readable output)";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\r/g, "");
}

function cleanOutput(prompt, raw) {
  const txt = stripAnsi(raw);
  const needle = String(prompt || "").slice(0, 40);
  const i = needle ? txt.lastIndexOf(needle) : -1;
  const body = i >= 0 ? txt.slice(i + needle.length) : txt;
  return body.slice(-6000).trim() || NO_OUTPUT;
}

function killGroup(proc, signal) {
  if (!proc || !proc.pid) return;
  try {
    process.kill(-proc.pid, signal);
  } catch {
    try {
      proc.kill(signal);
    } catch {}
  }
}

async function runFreebuff(prompt, cwd, isCancelled, log, onProc) {
  let dir = cwd || "";
  if (!dir || path.resolve(dir) === path.resolve(HOME)) dir = path.join(HOME, "Projects");
  if (!fs.existsSync(dir)) throw new Error(`freebuff working directory does not exist: ${dir}`);
  if (typeof prompt !== "string" || !prompt.trim()) throw new Error("freebuff needs prompt text");
  const scriptBin = fs.existsSync("/usr/bin/script") ? "/usr/bin/script" : "/bin/script";
  if (!fs.existsSync(scriptBin)) throw new Error("freebuff driver needs util-linux `script` for a PTY");

  const line = ["freebuff", "--cwd", dir].map(shq).join(" ");
  const proc = spawn(scriptBin, ["-qfc", line, "/dev/null"], {
    cwd: dir,
    env: {
      ...process.env,
      // Keep Freebuff inside the bot's own workspace even when that workspace
      // lives inside a parent git checkout (data/ under the app repo). Without
      // this ceiling Freebuff shows a "subdirectory of a git repo" modal that
      // swallows the prompt; setting it to the workspace's parent still lets
      // the workspace itself be a git repo.
      GIT_CEILING_DIRECTORIES: [path.dirname(path.resolve(dir)), process.env.GIT_CEILING_DIRECTORIES]
        .filter(Boolean)
        .join(":"),
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      COLUMNS: "120",
      LINES: "40",
    },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  onProc?.(proc);

  let exited = false;
  let spawnErr = null;
  const chunks = [];
  let bytes = 0;
  const started = Date.now();
  let lastData = started;
  let sent = false;
  let blankEnter = false;
  let exitCode = null;

  const exitDone = new Promise((resolve) => {
    proc.on("exit", (code) => {
      exited = true;
      exitCode = code;
      resolve();
    });
    proc.on("error", (e) => {
      spawnErr = e;
      exited = true;
      resolve();
    });
  });
  const onData = (d) => {
    chunks.push(d);
    bytes += d.length;
    lastData = Date.now();
  };
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);
  proc.stdin.on("error", () => {});

  while (!exited) {
    if (isCancelled()) break;
    const now = Date.now();
    if (now - started > 240000) break;
    if (!sent && now - started > 20000) {
      try {
        proc.stdin.write(`${prompt}\r`);
      } catch {}
      sent = true;
      lastData = now;
    } else if (!sent && now - started > 6000 && !blankEnter) {
      try {
        proc.stdin.write("\r");
      } catch {}
      blankEnter = true;
    } else if (sent && now - lastData > 25000) {
      break;
    }
    await sleep(250);
  }

  if (!exited) {
    try {
      proc.stdin.end();
    } catch {}
    killGroup(proc, "SIGTERM");
    await Promise.race([exitDone, sleep(2000)]);
    if (!exited) {
      killGroup(proc, "SIGKILL");
      await Promise.race([exitDone, sleep(500)]);
    }
  }

  if (spawnErr) {
    throw new Error(
      spawnErr.code === "ENOENT"
        ? "freebuff CLI not found on PATH"
        : `freebuff spawn failed: ${spawnErr.message}`
    );
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  log?.(`freebuff done: ${bytes} bytes, sent=${sent}, code=${exitCode}, ${Date.now() - started}ms`);
  return cleanOutput(prompt, raw);
}

// ── driver instance -----------------------------------------------------------
export function create(ctx) {
  const { bot, paths, log } = ctx;
  let status = "idle";
  let cancelled = false;
  let active = null;
  let selectedModel =
    !bot.model || !FREEBUFF_MODELS.some((m) => m.id === bot.model) ? DEFAULT_MODEL : bot.model;

  const emit = (ev) => {
    try {
      ctx.emit(ev);
    } catch {}
  };
  const setStatus = (s, detail = "") => {
    status = s;
    emit({ type: "status", status: s, detail });
  };
  const notice = (text, level = "info") => emit({ type: "notice", text, level });

  return {
    meta,
    get status() {
      return status;
    },
    async send({ text }) {
      cancelled = false;
      setStatus("working");
      active = { proc: null };
      try {
        const reply = await runFreebuff(text, paths?.workspace || null, () => cancelled, log, (p) => { if (active) active.proc = p; });
        if (cancelled) {
          setStatus("idle");
          return { ok: false, error: "freebuff stopped" };
        }
        if (reply === NO_OUTPUT) {
          notice("freebuff exited without readable output", "warn");
        }
        setStatus("idle", reply === NO_OUTPUT ? "no readable output" : "");
        emit({
          type: "message",
          message: { id: id("m"), role: "assistant", text: reply, at: new Date().toISOString() },
        });
        return { ok: true, reply };
      } catch (e) {
        const error = scrub(String(e?.message || e));
        notice(error, "error");
        setStatus("error", error);
        return { ok: false, error };
      } finally {
        active = null;
      }
    },
    async stop() {
      cancelled = true;
      if (active?.proc) killGroup(active.proc, "SIGTERM");
      return { ok: true };
    },
    async listModels() {
      return FREEBUFF_MODELS.map((m) => ({ ...m }));
    },
    async setModel(model) {
      const wanted = String(model || "");
      if (!FREEBUFF_MODELS.some((m) => m.id === wanted)) {
        return {
          ok: false,
          error: `unknown Freebuff model ${wanted}; available: ${FREEBUFF_MODELS.map((m) => m.id).join(", ")}`,
        };
      }
      selectedModel = wanted;
      return { ok: true, model: wanted };
    },
    async introspect() {
      return {
        models: FREEBUFF_MODELS.map((m) => ({ ...m })),
        model: selectedModel,
        capabilities: { streaming: false, modelSwitch: false },
      };
    },
    dispose() {
      cancelled = true;
    },
  };
}
