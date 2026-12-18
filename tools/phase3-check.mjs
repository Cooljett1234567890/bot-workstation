#!/usr/bin/env node
// Phase 3 acceptance: Codex, Antigravity ACP and Claude Code ported from T3,
// verified live side by side, plus generic ACP/terminal bots.
// Usage: node tools/phase3-check.mjs [appPort] [outJson]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = process.argv[2] || "7787";
const OUT = process.argv[3] || "/tmp/phase3-check.json";
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, pass, detail = "") => {
  results.push({ name, pass: !!pass, detail: String(detail).slice(0, 700) });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? " — " + String(detail).slice(0, 240) : ""}`);
};
async function api(p, opts = {}) {
  const r = await fetch(BASE + p, {
    ...opts,
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== "string" ? JSON.stringify(opts.body) : opts.body,
    signal: AbortSignal.timeout(opts.timeoutMs || 30000),
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { text }; }
  if (!r.ok) throw new Error(`${p} ${r.status}: ${text.slice(0, 200)}`);
  return data;
}
const token = () => `m_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
const cleanup = { bots: [], dirs: [] };

async function watchEvents(botId, fn) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const events = [];
  ws.onmessage = (e) => {
    try {
      const m = JSON.parse(e.data);
      if (m.kind === "bot-event" && m.botId === botId) events.push(m);
    } catch {}
  };
  const result = await fn();
  await sleep(120);
  try { ws.close(); } catch {}
  return { result, events };
}

try {
  // 1. Driver catalog: all three T3-ported harnesses registered, Claude honest about its CLI.
  {
    const d = await api("/api/drivers");
    const ids = (d.drivers || []).map((x) => x.id);
    const claude = (d.drivers || []).find((x) => x.id === "claude-code");
    const ok =
      ids.includes("codex") && ids.includes("cli-acp") && ids.includes("claude-code") &&
      ids.includes("t3-adapter") && ids.includes("web") &&
      !!claude?.requires && /not installed/i.test(claude.requires);
    check("driver catalog lists Codex, CLI harness (ACP/terminal), Claude Code (install-required note)", ok, `ids=${ids.join(",")} claude.requires=${claude?.requires}`);
  }

  // 2-3. Codex live: app-server models + real prompt/reply.
  {
    const name = `Phase3 Codex ${token()}`;
    const created = await api("/api/bots", { method: "POST", body: { name, type: "codex", model: "gpt-6-luna" } });
    const bot = created.bot;
    cleanup.bots.push(bot.id);
    const models = await api(`/api/bots/${bot.id}/models`, { timeoutMs: 30000 });
    const list = models.models || [];
    const primary = list.find((m) => m.id === "gpt-6-luna") || list[0];
    const efforts = (primary?.raw?.reasoning || []).map((r) => r.reasoningEffort);
    check(
      "Codex app-server exposes T3 model catalog + reasoning efforts",
      list.length >= 2 && list.some((m) => m.id === "gpt-6-luna") && efforts.includes("low") && efforts.includes("high") && efforts.includes("max") && efforts.includes("xhigh"),
      `models=${list.map((m) => m.id).join(",")} efforts=${efforts.join("/")}`
    );
    const r = await api(`/api/bots/${bot.id}/test`, { method: "POST", body: { prompt: "Reply with exactly: P3CODEX" }, timeoutMs: 60000 });
    check(
      "Codex live prompt/reply through codex app-server",
      r.ok === true && /P3CODEX/.test(r.reply || "") && r.reply.trim() === "P3CODEX",
      `ok=${r.ok} ms=${r.ms} reply=${JSON.stringify(r.reply)} error=${r.error}`
    );
    const convs = await api(`/api/bots/${bot.id}/conversations`);
    const lastConv = convs.conversations?.[0];
    const msgs = lastConv ? await api(`/api/bots/${bot.id}/conversation/${lastConv.id}`) : { messages: [] };
    const persisted = (msgs.messages || []).some((m) => m.role === "assistant" && /P3CODEX/.test(m.text || ""));
    check("Codex conversation persisted (readable transcript with assistant reply)", persisted, `conversation=${lastConv?.id} messages=${(msgs.messages || []).length}`);
  }

  // 4-7. Antigravity ACP live: per-bot profile + models + prompt + notices + write methods.
  let agyBot = null;
  let agyTest = null;
  {
    const name = `Phase3 Antigravity ${token()}`;
    const created = await api("/api/bots", {
      method: "POST",
      body: { name, type: "cli-acp", model: "gemini-4-hydrogen", driver: { preset: "antigravity" } },
    });
    agyBot = created.bot;
    cleanup.bots.push(agyBot.id);
    // Creating the instance happens lazily on first use (/models or a prompt); provision first.
    const models = await api(`/api/bots/${agyBot.id}/models`, { timeoutMs: 60000 });
    const ids = (models.models || []).map((m) => m.id);
    const want = ["gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low"];
    check(
      "Antigravity ACP session advertises T3 model surface (4 hydrogen efforts)",
      want.every((w) => ids.includes(w)) && (models.models || []).every((m) => m.provider === "antigravity"),
      `models=${ids.join(",")}`
    );
    const harness = path.join(ROOT, "data/bots", agyBot.id, "harness/antigravity");
    const acpDir = path.join(harness, "antigravity-acp");
    const tokPath = path.join(acpDir, "antigravity-oauth-token");
    const settingsPath = path.join(acpDir, "settings.json");
    const cfgPath = path.join(harness, "config/config.json");
    let tokMode = 0, tokSize = 0, settings = null, cfg = null;
    try {
      const st = fs.statSync(tokPath);
      tokMode = st.mode & 0o777;
      tokSize = st.size;
      settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch {}
    // The profile must be inside the bot's own data dir, not T3's provider dir.
    const inBotDir = path.resolve(harness).startsWith(path.resolve(ROOT, "data/bots", agyBot.id));
    check(
      "Antigravity per-bot profile provisioned (oauth token 0600, oauth-personal, swarm config, isolated dir)",
      inBotDir && tokMode === 0o600 && tokSize > 0 && settings?.auth?.type === "oauth-personal" && cfg?.plugins?.swarm?.enabled === true,
      `path=${path.relative(ROOT, harness)} tokenMode=${tokMode.toString(8)} tokenSize=${tokSize} settings=${JSON.stringify(settings)} plugins=${JSON.stringify(cfg?.plugins)}`
    );
    const { result: r, events } = await watchEvents(agyBot.id, () =>
      api(`/api/bots/${agyBot.id}/test`, { method: "POST", body: { prompt: "Reply with exactly: P3AGY" }, timeoutMs: 90000 })
    );
    agyTest = r;
    const notice = events.find((e) => e.type === "notice" && /Antigravity ACP ready/.test(e.text || ""));
    const driverEv = events.find((e) => e.type === "driver");
    const reply = r.reply || "";
    const quotaBlocked = /quota/i.test(reply);
    check(
      "Antigravity ACP live prompt through `agy acp` with T3 env (protocol ok)",
      r.ok === true && reply.length > 0 && r.ms > 0,
      `ok=${r.ok} ms=${r.ms} verdict=${quotaBlocked ? "honest quota reply from Antigravity" : "model reply"} reply=${JSON.stringify(reply.slice(0, 120))}`
    );
    check(
      "Antigravity driver emits profile notice + driver event on ACP session",
      !!notice && /profile .*harness\/antigravity/.test(notice.text || "") && !!driverEv,
      `notice=${JSON.stringify(notice?.text)} driver=${JSON.stringify(driverEv?.driver)}`
    );
    // Live ACP write methods (set_model, set_config_option, set_mode) on a fresh session.
    const { createAcpClient } = await import(pathToFileURL(path.join(ROOT, "core/acp-client.mjs")).href);
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "phase3-agy-"));
    cleanup.dirs.push(tmpHome);
    const tmpAcp = path.join(tmpHome, "antigravity-acp");
    fs.mkdirSync(tmpAcp, { recursive: true });
    fs.chmodSync(tmpHome, 0o700);
    fs.copyFileSync(tokPath, path.join(tmpAcp, "antigravity-oauth-token"));
    fs.chmodSync(path.join(tmpAcp, "antigravity-oauth-token"), 0o600);
    fs.writeFileSync(path.join(tmpAcp, "settings.json"), JSON.stringify({ auth: { type: "oauth-personal" } }));
    const agyBin = fs.existsSync(path.join(os.homedir(), ".local/bin/agy")) ? path.join(os.homedir(), ".local/bin/agy") : "agy";
    const cli = createAcpClient({
      command: agyBin,
      args: ["acp", "--gemini-dir", tmpHome, "--app-data-dir", "antigravity-acp"],
      cwd: os.tmpdir(),
      env: {
        GEMINI_HOME: tmpHome,
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        PYTHONUNBUFFERED: "1",
        ELECTRON_RUN_AS_NODE: "1",
        BROWSER: "/bin/false",
        SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
      },
      stripEnv: [
        "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT",
        "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_GENAI_USE_VERTEXAI",
        "GCLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "AGY_ACP_CCPA_PROJECT", "AGY_ACP_ENABLE_OAUTH",
        "GEMINI_HOME", "AGY_ACP_FORCE_FILE_STORAGE", "AGY_CLI_DISABLE_AUTO_UPDATE", "BROWSER",
        "PYTHONUNBUFFERED", "ELECTRON_RUN_AS_NODE", "CHROME_CRASHPAD_PIPE_NAME",
      ],
      log: () => {},
    });
    let init, sess, m1, m2, m3;
    try {
      init = await cli.start();
      sess = await cli.newSession(os.tmpdir());
      m1 = await cli.setModel("gemini-4-hydrogen-low");
      m2 = await cli.setConfigOption("thought_level", "low");
      m3 = await cli.setMode("plan");
      const writesOk =
        !init?.error && !sess?.error &&
        cli.models?.currentModelId === "gemini-4-hydrogen-low" &&
        cli.configOptions?.find((o) => o.id === "thought_level")?.currentValue === "low" &&
        cli.modes?.currentModeId === "plan" &&
        !m1?.error && !m2?.error && !m3?.error;
      check(
        "Antigravity ACP session writes verified live (set_model, set_config_option thought_level, set_mode)",
        writesOk,
        `init=${JSON.stringify(init?.error || "ok")} protocol=${init?.protocolVersion} sessionId=${cli.sessionId} model=${cli.models?.currentModelId} thought=${cli.configOptions?.find((o) => o.id === "thought_level")?.currentValue} mode=${cli.modes?.currentModeId} errs=${JSON.stringify([m1?.error, m2?.error, m3?.error])}`
      );
    } catch (e) {
      check("Antigravity ACP session writes verified live (set_model, set_config_option thought_level, set_mode)", false, e?.stack || String(e));
    } finally {
      try { await cli.dispose(); } catch {}
    }
  }

  // 8. Claude Code: honest install-required reporting, never a faked reply.
  {
    const created = await api("/api/bots", {
      method: "POST",
      body: { name: `Phase3 Claude ${token()}`, type: "claude-code", model: "claude-opus-5-5" },
    });
    const bot = created.bot;
    cleanup.bots.push(bot.id);
    const models = await api(`/api/bots/${bot.id}/models`, { timeoutMs: 20000 });
    const r = await api(`/api/bots/${bot.id}/test`, {
      method: "POST",
      body: { prompt: "Reply with exactly: P3CLAUDE" },
      timeoutMs: 30000,
    });
    const convs = await api(`/api/bots/${bot.id}/conversations`);
    let assistantFake = false;
    for (const c of convs.conversations || []) {
      const msgs = await api(`/api/bots/${bot.id}/conversation/${c.id}`);
      if ((msgs.messages || []).some((m) => m.role === "assistant")) assistantFake = true;
    }
    const ok =
      Array.isArray(models.models) && models.models.length === 0 &&
      r.ok === false && /not found on PATH/i.test(r.error || "") && /Install Claude Code/i.test(r.error || "") &&
      r.reply === "" && !assistantFake;
    check("Claude Code driver reports install-required honestly (no faked reply)", ok, `models=${JSON.stringify(models.models)} error=${JSON.stringify(r.error)} reply=${JSON.stringify(r.reply)} fakeAssistant=${assistantFake}`);
  }

  // 9. Generic terminal bot: server merges the bot's terminal preset when UI opens only {botId,cwd}.
  {
    const created = await api("/api/bots", {
      method: "POST",
      body: {
        name: `Phase3 Terminal ${token()}`,
        type: "cli-acp",
        driver: { preset: "generic-terminal", command: "/bin/sh", args: ["-i"] },
      },
    });
    const bot = created.bot;
    cleanup.bots.push(bot.id);
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let opened = null, output = "";
    const got = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 25000);
      ws.onmessage = (e) => {
        let m;
        try { m = JSON.parse(e.data); } catch { return; }
        if (m.kind === "terminal-open") {
          opened = m;
          setTimeout(() => {
            try { ws.send(JSON.stringify({ kind: "terminal-input", sessionId: m.sessionId, data: "tty; echo P$((40+2))Y; exit\n" })); } catch {}
          }, 200);
        }
        if (m.kind === "terminal-data") output += m.data || "";
        if (opened && output.includes("P42Y") && output.includes("/dev/pts/")) {
          clearTimeout(t);
          resolve(true);
        }
      };
      ws.send(JSON.stringify({ kind: "terminal-open", botId: bot.id, cwd: os.tmpdir() }));
    });
    try { ws.send(JSON.stringify({ kind: "terminal-close", sessionId: opened?.sessionId })); ws.close(); } catch {}
    check(
      "generic terminal bot opens real PTY with preset shell/args and echoes commands",
      !!(opened && opened.shell === "/bin/sh" && opened.tty === true && opened.backend === "pty-script" && got),
      `open=${JSON.stringify(opened)} out=${JSON.stringify(output.replace(/\r/g, "").slice(0, 160))}`
    );
  }

  // 10. Antigravity terminal preset resolves the real absolute agy binary.
  {
    const created = await api("/api/bots", {
      method: "POST",
      body: { name: `Phase3 AgyTerm ${token()}`, type: "cli-acp", driver: { preset: "antigravity-agy" } },
    });
    const bot = created.bot;
    cleanup.bots.push(bot.id);
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let opened = null;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 5000);
      ws.onmessage = (e) => {
        let m;
        try { m = JSON.parse(e.data); } catch { return; }
        if (m.kind === "terminal-open") { opened = m; clearTimeout(t); resolve(); }
      };
      ws.send(JSON.stringify({ kind: "terminal-open", botId: bot.id, cwd: os.tmpdir() }));
    });
    try { ws.send(JSON.stringify({ kind: "terminal-close", sessionId: opened?.sessionId })); ws.close(); } catch {}
    const agyPath = path.join(os.homedir(), ".local/bin/agy");
    check(
      "Antigravity terminal preset opens agy in a real PTY (absolute binary, not PATH guess)",
      !!(opened && opened.shell === agyPath && opened.tty === true && opened.backend === "pty-script"),
      `open=${JSON.stringify(opened)}`
    );
  }
} catch (e) {
  check("phase3 suite completed without throwing", false, e?.stack || String(e));
} finally {
  for (const id of cleanup.bots) {
    await api(`/api/bots/${id}`, { method: "DELETE", body: { keepFiles: false } }).catch(() => {});
    try { fs.rmSync(path.join(ROOT, "data/bots", id), { recursive: true, force: true }); } catch {}
  }
  for (const d of cleanup.dirs) try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
}
const pass = results.filter((r) => r.pass).length;
const summary = { at: new Date().toISOString(), port: PORT, pass, fail: results.length - pass, total: results.length, results };
fs.writeFileSync(OUT, JSON.stringify(summary, null, 2));
console.log(`\nPHASE3 ${pass}/${results.length} pass → ${OUT}`);
process.exit(pass === results.length ? 0 : 1);
