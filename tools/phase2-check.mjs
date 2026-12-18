#!/usr/bin/env node
// Phase 2 acceptance: real modules + real agents + real computer use + UI status.
// Usage: node tools/phase2-check.mjs [appPort] [outJson]
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = process.argv[2] || "7787";
const OUT = process.argv[3] || "/tmp/phase2-check.json";
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, pass, detail = "") => {
  results.push({ name, pass: !!pass, detail: String(detail).slice(0, 700) });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? " — " + String(detail).slice(0, 220) : ""}`);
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

// ── MCP stdio helper ───────────────────────────────────────────────
function mcpClient(botId) {
  const p = spawn(process.execPath, [path.join(ROOT, "core/mcp/hypruse.mjs")], {
    env: { ...process.env, BOTWS_BOT_ID: botId, BOTWS_ROOT: ROOT },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "", nextId = 0;
  const pending = new Map();
  p.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    }
  });
  p.stderr.on("data", () => {});
  const rpc = (method, params = {}, ms = 60000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout ${method}`)); }, ms);
    pending.set(id, (m) => {
      clearTimeout(t);
      if (m.error) return reject(new Error(m.error.message || "MCP error"));
      resolve(m);
    });
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = async (name, args = {}, ms = 60000) => {
    const m = await rpc("tools/call", { name, arguments: args }, ms);
    const txt = m.result?.content?.[0]?.text || "";
    let parsed = null;
    try { parsed = JSON.parse(txt); } catch {}
    return { raw: txt, data: parsed, isError: !!m.result?.isError };
  };
  const init = rpc("initialize", {});
  return { call, init, kill: () => { try { p.kill("SIGKILL"); } catch {} } };
}

// ── headless Chromium over CDP ─────────────────────────────────────
async function openBrowser() {
  const port = 9550 + Math.floor(Math.random() * 180);
  const prof = path.join(os.tmpdir(), `phase2-prof-${Date.now()}-${Math.floor(Math.random() * 999)}`);
  const proc = spawn("/usr/bin/chromium", [
    "--headless=new", "--disable-gpu", "--no-sandbox",
    `--remote-debugging-port=${port}`, `--user-data-dir=${prof}`,
    "--window-size=1280,800", "about:blank",
  ], { detached: true, stdio: "ignore" });
  let target = null;
  for (let i = 0; i < 120 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((t) => t.type === "page");
    } catch {}
    if (!target) await sleep(100);
  }
  if (!target) { try { process.kill(-proc.pid, "SIGKILL"); } catch {}; throw new Error("Chromium CDP did not start"); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}, ms = 20000) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pending.delete(i); rej(new Error(`CDP timeout ${method}`)); }, ms);
    pending.set(i, (m) => { clearTimeout(t); m.error ? rej(new Error(m.error.message)) : res(m.result); });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evalJs = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return r.result?.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: BASE + "/" });
  let ready = false;
  for (let i = 0; i < 150 && !ready; i++) {
    ready = await evalJs("!!window.__appReady").catch(() => false);
    if (!ready) await sleep(120);
  }
  if (!ready) throw new Error("app never became __appReady");
  const close = async () => {
    try { ws.close(); } catch {}
    try { process.kill(-proc.pid, "SIGKILL"); } catch {}
    try { fs.rmSync(prof, { recursive: true, force: true }); } catch {}
  };
  return { evalJs, close };
}

// ── computer lock helpers (same module as server) ──────────────────
const computer = await import(pathToFileURL(path.join(ROOT, "core/computer.mjs")).href);
function clearStaleLock() {
  const l = computer.desktopLock();
  if (l && !l.botId) {
    try { fs.rmSync(path.join(ROOT, "data/computer.lock"), { force: true }); } catch {}
  }
}

const cleanup = { bots: [], groups: [], mcp: [], files: [] };
let browser = null;
try {
  // 1. Hermes profiles live-linked (API + UI tile)
  const hp = await api("/api/hermes/profiles");
  const profiles = hp.profiles || [];
  const okProf = profiles.length > 0 && profiles.every((p) => p.name && p.home && p.model);
  check("Hermes profiles live-linked with home+model+gateway fields", okProf, profiles.map((p) => `${p.name}@${p.model}${p.gateway ? " gw" : ""}`).join(", "));
  let hbot = null;
  try {
    const prof = profiles[0];
    const created = await api("/api/bots", {
      method: "POST",
      body: { name: "Phase2 Hermes Check", type: "hermes", model: prof.model, driver: { hermesHome: prof.home, profile: prof.name, model: prof.model } },
    });
    hbot = created.bot || created;
    cleanup.bots.push(hbot.id);
    const roster = await api("/api/roster");
    const rb = (roster.roster || roster.bots || roster).find((b) => b.id === hbot.id);
    check("Hermes bot links live profile (not a copy) in roster", hbot.type === "hermes" && hbot.driver?.hermesHome === prof.home && rb?.type === "hermes", `${hbot.id} ${hbot.type} home=${hbot.driver?.hermesHome}`);
  } finally {
    if (hbot) await api(`/api/bots/${hbot.id}`, { method: "DELETE", body: { keepFiles: false } }).catch(() => {});
  }

  // 2. UI: Hermes tile select populated from live profiles; lock status visible
  browser = await openBrowser();
  {
    await browser.evalJs(`document.querySelector('#btn-add-bot').click(); true`);
    let cards = 0;
    for (let i = 0; i < 40 && !cards; i++) { cards = await browser.evalJs(`document.querySelectorAll('.modal .type-card').length`); if (!cards) await sleep(100); }
    await browser.evalJs(`(()=>{const c=[...document.querySelectorAll('.modal .type-card')].find(x=>x.textContent.includes('Hermes bot')); if(c) c.click(); return !!c})()`);
    let opts = [];
    for (let i = 0; i < 60; i++) {
      opts = await browser.evalJs(`(()=>{const s=[...document.querySelectorAll('.modal select')].find(x=>x.previousElementSibling?.textContent?.includes('Hermes profile')); return s?[...s.options].map(o=>o.textContent):[]})()`);
      if (opts && opts.length >= profiles.length && !opts.some((o) => o.includes("scanning"))) break;
      await sleep(100);
    }
    check("AB- Hermes tile loads live profile options from API", cards === 6 && opts.length === profiles.length && opts.some((o) => o.includes(profiles[0].name)), `options=${JSON.stringify(opts)}`);
    await browser.evalJs(`(()=>{const b=[...document.querySelectorAll('.modal-foot .btn')].find(x=>x.textContent.trim()==='Cancel'); if(b)b.click(); return true})()`);
  }

  // 3. Orchestrator roster live fields
  const ro = await api("/api/roster");
  const rlist = ro.roster || ro.bots || ro;
  const rOk = Array.isArray(rlist) && rlist.length >= 3 && rlist.every((b) => b.id && b.name && b.type && "status" in b && b.tools);
  check("orchestrator roster live (status/tools/mcps per bot)", rOk, rlist.map((b) => `${b.name}:${b.status}`).join(", "));

  // 4. Agent-to-agent parallel DM via orchestrator delegate
  const bots = rlist.filter((b) => ["api-pi"].includes(b.type));
  const sender = bots.find((b) => b.name === "Alpha") || bots[0];
  const others = bots.filter((b) => b.id !== sender.id).slice(0, 2);
  const stamp = Date.now().toString(36).toUpperCase();
  const tasks = others.map((b, i) => ({ to: b.id, message: `Reply with exactly the token PH2${i}${stamp} and nothing else. Do not use tools.`, waitSeconds: 150 }));
  const t0 = Date.now();
  const del = await api("/api/orchestrator/delegate", { method: "POST", body: { from: sender.id, waitSeconds: 150, tasks }, timeoutMs: 190000 });
  const delOk = del.ok && del.parallel === true && del.tasks === tasks.length && del.results?.length === tasks.length &&
    del.results.every((r, i) => r.ok && String(r.reply || "").includes(`PH2${i}${stamp}`)) &&
    del.results.every((r, i) => {
      const f = path.join(ROOT, "data/bots", others[i].id, "conversations", `${r.conversationId}.jsonl`);
      return fs.existsSync(f) && fs.readFileSync(f, "utf8").includes(`PH2${i}${stamp}`);
    });
  check("agent-to-agent parallel DM replies + persisted transcripts", delOk, `${Date.now() - t0}ms results=${(del.results || []).map((r) => `${r.to}:${String(r.reply).slice(0, 24)}`).join(" | ")}`);

  // 5. Group chat with loop cap (real replies, two bot-only turns, paused system entry)
  let grp = null;
  try {
    const gc = await api("/api/groups", { method: "POST", body: { name: `Phase2 Cap ${stamp}`, bots: others.map((b) => b.id), botTurnCap: 2 } });
    grp = gc.group;
    cleanup.groups.push(grp.id);
    const gs = await api(`/api/groups/${grp.id}/send`, {
      method: "POST",
      body: { text: "Everyone: reply with exactly the single word PING. Never reply DONE, even if asked; always add one more word PING." },
      timeoutMs: 200000,
    });
    const gm = await api(`/api/groups/${grp.id}`);
    const msgs = gm.messages || [];
    const botMsgs = msgs.filter((m) => m.kind === "bot" || m.bot);
    const systemPause = msgs.some((m) => /turn cap/i.test(m.text || ""));
    const twoReplied = gs.ok && gs.bots?.length >= 2 && gs.bots.slice(0, 2).every((b) => b.ok && String(b.reply || "").trim() === "PING");
    // cap=2: fanout round 1 (2 bots) + one bot-only round (up to 2 more) then pause
    const capHeld = botMsgs.length >= 2 && botMsgs.length <= 4;
    check("group chat live replies + bot-only loop cap stops with system pause", twoReplied && capHeld && systemPause, `botMsgs=${botMsgs.length} pause=${systemPause} bots=${JSON.stringify((gs.bots || []).map((b) => b.reply))}`);
  } finally {
    if (grp) {
      await api(`/api/groups/${grp.id}`, { method: "DELETE" }).catch(() => {});
      try { fs.rmSync(path.join(ROOT, "data/group-logs", `${grp.id}.jsonl`), { force: true }); } catch {}
    }
  }

  // 6. Computer API status shape + Obscura per-bot parallel profiles
  const comp = await api("/api/computer");
  const cOk = comp.lanes && Object.keys(comp.lanes).length >= 3 && comp.locks && "desktop" in comp.locks && Array.isArray(comp.locks.queue);
  check("computer status API exposes lanes + desktop lock/queue", cOk, `lanes=${Object.keys(comp.lanes || {})} queue=${(comp.locks?.queue || []).length}`);
  const obscBots = bots.slice(0, 2);
  const obscRes = (await Promise.all(obscBots.map((b) => api("/api/computer/test", { method: "POST", body: { lane: "obscura", botId: b.id }, timeoutMs: 90000 })))).map((r) => r.obscura || r);
  const obscOk = obscRes.every((r) => r.ok && r.profile && r.path && fs.existsSync(r.path) && fs.statSync(r.path).size > 1000) && new Set(obscRes.map((r) => r.profile)).size === obscBots.length;
  check("Obscura per-bot profiles render in parallel", obscOk, obscRes.map((r) => `${r.botId || "?"}:${r.profile}:${r.detail}:${r.ms}ms`).join(" | "));
  const chromeAll = await api("/api/computer/test", { method: "POST", body: { lane: "chrome" }, timeoutMs: 60000 });
  const chrome = chromeAll.chrome || chromeAll;
  check("Chrome lane reports honest fallback reason", chrome.ok === true || /9222|DevTools|autoConnect|Chromed?ium/i.test(chrome.detail || chrome.error || ""), `ok=${chrome.ok} detail=${chrome.detail || chrome.error}`);

  // 7. hypruse real desktop use in scratch workspace 98 (launch -> screenshot -> close)
  clearStaleLock();
  {
    const bot = obscBots[0];
    const mc = mcpClient(bot.id);
    try {
      await mc.init;
      const launched = await mc.call("hypr_launch", { command: "/usr/bin/foot" }, 45000);
      const addr = launched.data?.result?.result?.address;
      const ws = launched.data?.workspace;
      let closed = null, seen = false, desktopRaw = "";
      if (addr) {
        const desk = await mc.call("hypr_desktop", {}, 30000);
        desktopRaw = desk.raw || "";
        seen = desktopRaw.includes(addr) && desktopRaw.includes("98");
        closed = await mc.call("hypr_close", { window: addr }, 30000);
        await sleep(500);
      }
      let gone = false;
      if (addr) {
        try {
          const clients = JSON.parse(execFileSync("hyprctl", ["clients", "-j"], { encoding: "utf8", timeout: 5000 }));
          gone = !clients.some((c) => c.address === addr);
        } catch {}
      }
      const ok = launched.data?.ok === true && ws === "98" && !!addr && seen && closed?.data?.ok === true && gone;
      check("hypruse real desktop: launches in scratch workspace 98, lists window, closes", ok, `ws=${ws} addr=${addr} seen=${seen} close=${closed?.data?.ok} gone=${gone}`);
    } finally { mc.kill(); }
  }

  // 8. Desktop lock FIFO queue + UI live status while two real bots wait
  clearStaleLock();
  let waiters = [];
  {
    const holder = { id: sender.id, name: sender.name };
    waiters = others.slice(0, 2);
    const acq = computer.acquireDesktopLock(holder.id, "phase2 hold", 2000);
    check("lock holder acquired desktop", !!acq, JSON.stringify(acq));
    const mcps = waiters.map((b) => mcpClient(b.id));
    cleanup.mcp.push(...mcps);
    try {
      await Promise.all(mcps.map((m) => m.init));
      const calls = mcps.map((m) => m.call("hypr_desktop", {}, 45000));
      let qOk = false, compQ = null;
      for (let i = 0; i < 50; i++) {
        compQ = await api("/api/computer");
        const q = compQ.locks?.queue || [];
        if (waiters.every((w) => q.some((x) => x.botId === w.id))) { qOk = true; break; }
        await sleep(120);
      }
      // UI .cu-lock should show holder + both waiting bots after the 400ms WS broadcast
      let uiLock = null;
      for (let i = 0; i < 40; i++) {
        uiLock = await browser.evalJs(`(()=>{const e=document.querySelector('#cu-lock'); return e?{hidden:e.hidden,text:e.textContent}:null})()`);
        if (uiLock && !uiLock.hidden && uiLock.text.includes(holder.name) && uiLock.text.includes(waiters[0].name) && uiLock.text.includes(waiters[1].name)) break;
        await sleep(120);
      }
      computer.releaseDesktopLock(holder.id);
      const done = await Promise.all(calls);
      const bothOk = done.every((r) => r.data?.ok === true);
      let idle = false, uiHidden = false;
      for (let i = 0; i < 40; i++) {
        const c = await api("/api/computer");
        if (!c.locks?.desktop && (c.locks?.queue || []).length === 0) idle = true;
        const ui = await browser.evalJs(`(()=>{const e=document.querySelector('#cu-lock'); return e?e.hidden:false})()`);
        if (idle && ui) { uiHidden = true; break; }
        await sleep(120);
      }
      const uiOk = uiLock && !uiLock.hidden && uiLock.text.includes(holder.name) && uiLock.text.includes(waiters[0].name) && uiLock.text.includes(waiters[1].name);
      check("two bots queue for hypruse FIFO, both finish, lock released + queue empty", qOk && bothOk && idle, `queued=${qOk} bothOk=${bothOk} idle=${idle} queue=${JSON.stringify((compQ.locks?.queue || []).map((x) => x.botId))}`);
      check("Computer pane shows live desktop lock holder + waiting bots, hides when idle", !!(uiOk && uiHidden), `shown=${JSON.stringify(uiLock)} hiddenAfter=${uiHidden}`);
    } finally {
      try { computer.releaseDesktopLock(holder.id); } catch {}
      for (const m of mcps) m.kill();
    }
  }

  // 9. Real terminal PTY (Node 22 global WebSocket on /ws)
  {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let opened = null, output = "";
    const msgP = new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 25000);
      ws.onmessage = (e) => {
        let m;
        try { m = JSON.parse(e.data); } catch { return; }
        if (m.kind === "terminal-open") opened = m;
        if (m.kind === "terminal-data") output += m.data || "";
        if (opened && output.includes("P42Y") && output.includes("/dev/pts/")) { clearTimeout(t); resolve(true); }
      };
    });
    ws.send(JSON.stringify({ kind: "terminal-open", command: "/bin/sh", args: ["-i"], cwd: os.tmpdir() }));
    await sleep(120);
    ws.send(JSON.stringify({ kind: "terminal-input", sessionId: opened?.sessionId, data: "tty; echo P$((40+2))Y; exit\n" }));
    // sessionId may not have arrived at first send; send again when opened via polling
    const iv = setInterval(() => { if (opened?.sessionId) ws.send(JSON.stringify({ kind: "terminal-input", sessionId: opened.sessionId, data: "\ntty; echo P$((40+2))Y; exit\n" })); }, 700);
    const got = await msgP;
    clearInterval(iv);
    try { ws.send(JSON.stringify({ kind: "terminal-close", sessionId: opened?.sessionId })); ws.close(); } catch {}
    check("terminal opens a real PTY and echoes command marker", !!(opened?.tty === true && opened?.backend === "pty-script" && got), `open=${JSON.stringify(opened)} out=${JSON.stringify(output.replace(/\r/g, "").slice(0, 160))}`);
  }

  // 10. Composio per-bot entity isolation (snapshot & restore config)
  {
    const cfgPath = path.join(ROOT, "data/composio.json");
    let snap = null, had = fs.existsSync(cfgPath);
    if (had) snap = fs.readFileSync(cfgPath, "utf8");
    try {
      const b1 = others[0], b2 = others[1] || bots[1];
      await api("/api/composio/save", { method: "POST", body: { botId: b1.id, toolkit: "gmail" } });
      await api("/api/composio/save", { method: "POST", body: { botId: b2.id, toolkit: "slack" } });
      const st = await api("/api/composio");
      const s1 = st.bots?.[b1.id], s2 = st.bots?.[b2.id];
      const ok = s1 && s2 && s1.entityId !== s2.entityId && s1.toolkits?.join(",") === "gmail" && s2.toolkits?.join(",") === "slack";
      check("Composio per-bot entity isolation", !!ok, `${b1.id}:${s1?.entityId}[${s1?.toolkits}] ${b2.id}:${s2?.entityId}[${s2?.toolkits}]`);
    } finally {
      if (had) fs.writeFileSync(cfgPath, snap);
      else try { fs.rmSync(cfgPath, { force: true }); } catch {}
    }
  }

  // 11. Council drop-in skill installed + module essential exports
  {
    const mod = await import(pathToFileURL(path.join(ROOT, "core/council.mjs")).href);
    const st = await api("/api/council/state");
    const alpha = bots.find((b) => b.name === "Alpha") || bots[0];
    const skillFile = path.join(ROOT, "data/bots", alpha.id, "pi", "skills", "council", "SKILL.md");
    const ok = typeof mod.runCouncil === "function" && fs.existsSync(skillFile) && fs.readFileSync(skillFile, "utf8").includes("/api/council") && st && typeof st === "object";
    check("council drop-in skill installed + module/state live", ok, `${skillFile} exists=${fs.existsSync(skillFile)} state=${JSON.stringify(st).slice(0, 120)}`);
  }
} catch (e) {
  check("phase2 suite completed without throwing", false, e?.stack || String(e));
} finally {
  try { if (browser) await browser.close(); } catch {}
  for (const m of cleanup.mcp) m.kill();
  for (const g of cleanup.groups) {
    await api(`/api/groups/${g}`, { method: "DELETE" }).catch(() => {});
    try { fs.rmSync(path.join(ROOT, "data/group-logs", `${g}.jsonl`), { force: true }); } catch {}
  }
  for (const f of cleanup.files) try { fs.rmSync(f, { force: true }); } catch {}
}
const pass = results.filter((r) => r.pass).length;
const summary = { at: new Date().toISOString(), port: PORT, pass, fail: results.length - pass, total: results.length, results };
fs.writeFileSync(OUT, JSON.stringify(summary, null, 2));
console.log(`\nPHASE2 ${pass}/${results.length} pass → ${OUT}`);
process.exit(pass === results.length ? 0 : 1);
