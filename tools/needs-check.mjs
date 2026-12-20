#!/usr/bin/env node
// Item A acceptance through real CDP: Needs-you canvas shows queued work, Stop really
// stops it, unread replies jump to the message and clear, failed sends appear and can
// be dismissed, and workspace artifacts appear and open. Uses a scratch bot on the
// target server; run it only against a temporary BOTWS_DATA.
// usage: BOTWS_DATA=/tmp/bw-test node tools/needs-check.mjs [appPort] [outJson]
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = process.env.BOTWS_DATA || path.join(ROOT, "data");
const PORT = process.argv[2] || "7787";
const OUT = process.argv[3] || "/tmp/needs-check.json";
const BASE = `http://127.0.0.1:${PORT}`;
const CDP = 9610 + Math.floor(Math.random() * 160);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = Date.now().toString(36);
const results = [];
const check = (name, pass, detail = "") => {
  results.push({ name, pass: !!pass, detail: String(detail).slice(0, 500) });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? " — " + String(detail).slice(0, 220) : ""}`);
};

async function api(p, opts = {}) {
  const r = await fetch(BASE + p, {
    ...opts,
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== "string" ? JSON.stringify(opts.body) : opts.body,
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { text }; }
  return { status: r.status, data };
}

const PROFILE = `/tmp/needs-prof-${Date.now()}`;
const chrome = spawn("chromium", [
  "--headless=new", "--disable-gpu", "--no-sandbox",
  `--remote-debugging-port=${CDP}`, `--user-data-dir=${PROFILE}`,
  "--window-size=1440,900", "about:blank",
], { stdio: "ignore", detached: true });
let killed = false;
const killChrome = () => {
  if (killed) return;
  killed = true;
  try { process.kill(-chrome.pid, "SIGKILL"); } catch {}
  try { chrome.kill("SIGKILL"); } catch {}
};
let fixtureBot = null;
let fixtureDelivery = null;
process.on("exit", () => {
  killChrome();
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
  fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), port: PORT, results }, null, 2));
});

let ws, seq = 0, sessionId = null;
const pending = new Map();
async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
      const t = list.find((x) => x.type === "page");
      if (t?.webSocketDebuggerUrl) return t.webSocketDebuggerUrl;
    } catch {}
    await sleep(150);
  }
  throw new Error("chromium CDP did not start");
}
const send = (method, params = {}, useSession = true) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    const msg = { id, method, params };
    if (useSession && sessionId) msg.sessionId = sessionId;
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout ${method}`)); }, 20000);
    pending.set(id, (m) => { clearTimeout(t); m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result); });
    ws.send(JSON.stringify(msg));
  });
const evalJs = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || "eval failed");
  return r.result?.value;
};
async function waitFor(expr, timeout = 8000, every = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await evalJs(expr).catch(() => null);
    if (v) return v;
    await sleep(every);
  }
  return null;
}
async function rect(selector) {
  return evalJs(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}); if(!e) return null; e.scrollIntoView({block:"nearest"}); const r=e.getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height,cx:r.x+r.width/2,cy:r.y+r.height/2};})()`);
}
async function click(selector) {
  const r = await rect(selector);
  if (!r) throw new Error(`click: missing ${selector}`);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.cx, y: r.cy });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: r.cx, y: r.cy, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: r.cx, y: r.cy, button: "left", clickCount: 1 });
  await sleep(180);
}

(async () => {
  const health = await api("/api/health");
  if (health.status !== 200 || !health.data?.ok) throw new Error("server not healthy on " + BASE);
  if (!fs.existsSync(path.join(DATA, "bots"))) console.log("note: BOTWS_DATA not set to the server's data dir; artifacts fixture will use", DATA);

  // Scratch bot + deterministic fixtures (workspace artifact + an unread assistant message).
  const created = await api("/api/bots", { method: "POST", body: { name: `Needs ${stamp}`, type: "api-pi", model: "tokenrouter/deepseek/deepseek-v4.1-flash-1214-free" } });
  fixtureBot = created.data?.bot;
  check("scratch bot created", created.status === 200 && !!fixtureBot, fixtureBot?.id || "");
  const botId = fixtureBot.id;
  const wsDir = path.join(DATA, "bots", botId, "workspace");
  fs.mkdirSync(wsDir, { recursive: true });
  const artifactName = `needs-artifact-${stamp}.txt`;
  const artifactText = `artifact-body-${stamp}`;
  fs.writeFileSync(path.join(wsDir, artifactName), artifactText);
  const convosDir = path.join(DATA, "bots", botId, "conversations");
  fs.mkdirSync(convosDir, { recursive: true });
  const conv = `c_needs_${stamp}`;
  const unreadId = `m_needs_${stamp}`;
  const unreadText = `UNREAD-${stamp}`;

  const wsUrl = await connect();
  ws = new WebSocket(wsUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { const cb = pending.get(d.id); pending.delete(d.id); cb(d.error ? { error: d.error } : { result: d.result }); }
  };
  const { targetId } = await send("Target.createTarget", { url: "about:blank" }, false);
  const { sessionId: sid } = await send("Target.attachToTarget", { targetId, flatten: true }, false);
  sessionId = sid;
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: BASE + "/" });
  await waitFor("window.__appReady === true", 10000);
  await sleep(600);
  check("desktop UI ready", !!(await evalJs("window.__appReady === true")));
  // Append the fixture reply only after boot: the new scratch bot is auto-selected
  // on load, and opening a conversation with an assistant message marks it read.
  // Writing it after boot leaves the fixture conversation unread.
  fs.appendFileSync(path.join(convosDir, `${conv}.jsonl`), JSON.stringify({ kind: "message", id: unreadId, role: "assistant", text: unreadText, at: new Date().toISOString(), conversationId: conv }) + "\n");

  // Open the drawer.
  await click("#side-needs");
  await waitFor("!document.getElementById('needs-scrim').hidden", 4000);
  check("Needs drawer opens from sidebar", await evalJs("!document.getElementById('needs-scrim').hidden"));

  // 1) Working now: send a slow-ish real turn, queue a second, see it live.
  const slowText = `Think carefully, then answer: what is 2+2? needs-${stamp}`;
  const slowId = `dlv_needs_${stamp}_1`;
  await api("/api/send", { method: "POST", body: { id: slowId, botId, text: slowText, conversationId: conv } });
  // Enqueue the second turn immediately so it is waiting behind the first before the
  // first network round-trip can finish (the model can answer in under a second).
  await api("/api/send", { method: "POST", body: { id: `dlv_needs_${stamp}_2`, botId, text: `queued second ${stamp}`, conversationId: conv } });
  const workingAppeared = await waitFor(`(()=>{const c=[...document.querySelectorAll('.needs-card.working')].find(x=>x.textContent.includes(${JSON.stringify(slowText.slice(-24))})||x.textContent.includes(${JSON.stringify(fixtureBot.name)})); return c ? c.textContent : null;})()`, 8000);
  check("queued bot appears in Working now", !!workingAppeared, workingAppeared || "no working card");
  const queuedAppeared = await waitFor(`(()=>{const c=[...document.querySelectorAll('.needs-card.working')].find(x=>x.textContent.includes(${JSON.stringify(fixtureBot.name)})); return c && /queued/i.test(c.textContent) ? c.textContent : null;})()`, 6000);
  check("second message shows as queued", !!queuedAppeared, queuedAppeared || "no +queued text");

  // Stop really stops: click the working card's Stop button and verify the server queue/reply stop.
  const stopClicked = await evalJs(`(()=>{const c=[...document.querySelectorAll('.needs-card.working')].find(x=>x.textContent.includes(${JSON.stringify(fixtureBot.name)})); const b=c && c.querySelector('button'); if(!b) return false; b.click(); return b.textContent;})()`);
  check("Stop button present on Working card", stopClicked === "Stop", String(stopClicked));
  const stopped = await waitFor(`(()=>![...document.querySelectorAll('.needs-card.working')].some(x=>x.textContent.includes(${JSON.stringify(fixtureBot.name)})))()`, 10000);
  await sleep(500);
  const q2 = await api(`/api/bots/${botId}/queue`);
  const deliverables = await api(`/api/deliveries?botId=${botId}`);
  const rec1 = (deliverables.data?.deliveries || []).find((x) => x.id === slowId);
  check("Stop clears Working now", !!stopped);
  const qstate = q2.data?.queue || q2.data || {};
  check("Stop really stops backend queue", Array.isArray(qstate.items) && qstate.items.length === 0 && !qstate.running, JSON.stringify(q2.data).slice(0, 160));
  check("Stop failed the in-flight delivery", rec1 && rec1.state === "failed", rec1?.state || "missing");

  // 2) Unread appears, click jumps to the message and marks read.
  await click("#needs-refresh");
  const unreadCard = await waitFor(`(()=>{const c=[...document.querySelectorAll('.needs-card.unread')].find(x=>x.textContent.includes(${JSON.stringify(unreadText)})); return c ? true : null;})()`, 5000);
  check("unread assistant reply appears", !!unreadCard);
  await evalJs(`(()=>{const c=[...document.querySelectorAll('.needs-card.unread')].find(x=>x.textContent.includes(${JSON.stringify(unreadText)})); c.click(); return true;})()`);
  const drawerClosed = await waitFor("document.getElementById('needs-scrim').hidden === true", 5000);
  const jumped = await waitFor(`document.getElementById('thread') && document.getElementById('thread').textContent.includes(${JSON.stringify(unreadText)})`, 6000);
  check("unread click closes drawer and jumps to message", !!(drawerClosed && jumped));
  await sleep(900);
  const needsAfter = await api("/api/needs");
  const stillUnread = (needsAfter.data?.unread || []).some((u) => u.messageId === unreadId);
  check("unread is marked read after click", !stillUnread);

  // 3) Failed send appears in Needs-you and can be dismissed.
  const failId = `dlv_needs_fail_${stamp}`;
  const failText = `FAILED-SEND-${stamp}`;
  const failResp = await api("/api/deliveries", { method: "POST", body: { id: failId, botId: `bot_missing_${stamp}`, text: failText, conversationId: conv } });
  fixtureDelivery = failId;
  check("failed delivery fixture is failed", failResp.data?.record?.state === "failed", failResp.data?.record?.state || failResp.status);
  await click("#side-needs");
  await waitFor("!document.getElementById('needs-scrim').hidden", 4000);
  await click("#needs-refresh");
  const failCard = await waitFor(`(()=>{const c=[...document.querySelectorAll('.needs-card.blocked')].find(x=>x.textContent.includes(${JSON.stringify(failText)})); return c ? true : null;})()`, 5000);
  check("failed send appears in Needs you (Blocked)", !!failCard);
  await evalJs(`(()=>{const c=[...document.querySelectorAll('.needs-card.blocked')].find(x=>x.textContent.includes(${JSON.stringify(failText)})); const b=[...c.querySelectorAll('button')].find(x=>x.textContent==='Dismiss'); b.click(); return true;})()`);
  const failGone = await waitFor(`!([...document.querySelectorAll('.needs-card.blocked')].some(x=>x.textContent.includes(${JSON.stringify(failText)})))`, 5000);
  check("failed send can be dismissed", !!failGone);

  // 4) Artifact appears across chats, opens with content, and fetches inside the workspace.
  await click("#needs-refresh");
  const artCard = await waitFor(`(()=>{const b=[...document.querySelectorAll('.needs-artifact')].find(x=>x.textContent.includes(${JSON.stringify(artifactName)})); return b ? true : null;})()`, 5000);
  check("workspace artifact appears in Artifacts", !!artCard);
  if (artCard) await evalJs(`(()=>{[...document.querySelectorAll('.needs-artifact')].find(x=>x.textContent.includes(${JSON.stringify(artifactName)})).click(); return true;})()`);
  const opened = await waitFor(`(()=>{const p=document.querySelector('.modal pre'); return p && p.textContent.includes(${JSON.stringify(artifactText)}) ? true : null;})()`, 6000);
  const artApi = await api(`/api/artifacts/open?botId=${botId}&relPath=${encodeURIComponent(artifactName)}`);
  check("artifact opens with real content", !!opened);
  check("artifact endpoint serves workspace file", artApi.status === 200 && String(artApi.data?.text || artApi.data).includes(artifactText), String(artApi.status));
  const escape = await api(`/api/artifacts/open?botId=${botId}&relPath=${encodeURIComponent("../../bot.json")}`);
  check("artifact endpoint rejects workspace escape", escape.status === 400, String(escape.status));

  // Cleanup through the real API.
  await api(`/api/bots/${botId}`, { method: "DELETE" }).catch(() => {});
})().catch((e) => {
  check("needs-check completed without throwing", false, e?.stack || e?.message || String(e));
  process.exitCode = 1;
}).finally(async () => {
  try { ws?.close(); } catch {}
  await sleep(150);
  killChrome();
  process.exit(process.exitCode || 0);
});
