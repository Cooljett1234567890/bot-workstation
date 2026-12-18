// Phase 5 check: the dedicated Muse Chromium profile keeps its muse.ai login
// across a full browser restart. Evidence is captured with CDP screencast
// only: no iframe, no DOM reads, no Runtime.evaluate.
//
// Usage: node tools/muse-login-check.mjs [botId]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { openDedicated, profileState } = await import(`${ROOT}/core/browser.mjs`);
const { getBot } = await import(`${ROOT}/core/botstore.mjs`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const botId = process.argv[2] || "bot_9eddb5fa5977";
const bot = getBot(botId);
if (!bot) throw new Error(`Unknown bot ${botId}`);
const profileDir = path.join(ROOT, "data", "browser-profiles", botId);
const url = bot.driver?.url || bot.web?.url || "https://muse.ai";

async function cdpPort() {
  const p = Number(fs.readFileSync(path.join(profileDir, "DevToolsActivePort"), "utf8").trim().split(/\r?\n/)[0]);
  if (!p) throw new Error("no DevTools port");
  return p;
}

async function capture(tag, settleMs) {
  const port = await cdpPort();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) })).json();
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) throw new Error("no page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("CDP ws error")); });
  let id = 0, frames = 0, last = null;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((res) => {
    const i = ++id;
    pending.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const methods = [];
  const call = async (method, params = {}) => { methods.push(method); return await send(method, params); };
  ws.onmessage = (ev) => {
    const m = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString());
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === "Page.screencastFrame") {
      frames++;
      last = { data: m.params.data, meta: m.params.metadata };
      ws.send(JSON.stringify({ id: ++id, method: "Page.screencastFrameAck", params: { sessionId: m.params.sessionId } }));
      methods.push("Page.screencastFrameAck");
    }
  };
  await call("Page.enable");
  await call("Page.bringToFront");
  await call("Emulation.setFocusEmulationEnabled", { enabled: true });
  await call("Emulation.setDeviceMetricsOverride", { width: 1000, height: 760, deviceScaleFactor: 1, mobile: false });
  await call("Page.stopScreencast");
  await sleep(100);
  await call("Page.startScreencast", { format: "jpeg", quality: 80, everyNthFrame: 1 });
  await call("Page.bringToFront");
  const start = Date.now();
  while (Date.now() - start < settleMs) await sleep(200);
  await call("Page.stopScreencast");
  await call("Emulation.clearDeviceMetricsOverride");
  ws.close();
  if (!last) throw new Error("no screencast frames");
  const out = path.join(ROOT, "docs", "design-shots", `phase5-muse-login-${tag}.jpg`);
  fs.writeFileSync(out, Buffer.from(last.data, "base64"));
  return {
    out: path.relative(ROOT, out),
    frames,
    bytes: fs.statSync(out).size,
    frameW: last.meta.deviceWidth,
    frameH: last.meta.deviceHeight,
    targetUrl: page.url,
    title: page.title,
    methods: [...new Set(methods)],
  };
}

async function waitDead(pid, ms = 9000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try { process.kill(pid, 0); } catch { return true; }
    await sleep(150);
  }
  return false;
}

let prof = profileState(botId);
if (!prof?.running) {
  const opened = await openDedicated(bot, url);
  if (!opened.ok) throw new Error(opened.error || "could not launch dedicated Chromium");
  await sleep(6000);
  prof = profileState(botId);
}
if (!prof?.running || !prof.pid) throw new Error("dedicated Chromium not running");

const before = await capture("before", 2500);
const oldPid = prof.pid;
try { process.kill(-oldPid, "SIGTERM"); } catch { try { process.kill(oldPid, "SIGTERM"); } catch {} }
let dead = await waitDead(oldPid);
if (!dead) {
  try { process.kill(-oldPid, "SIGKILL"); } catch {}
  try { process.kill(oldPid, "SIGKILL"); } catch {}
  dead = await waitDead(oldPid, 3000);
}
if (!dead) throw new Error(`old Chromium pid ${oldPid} did not exit`);
await sleep(600);

const opened = await openDedicated(bot, url);
if (!opened.ok) throw new Error(opened.error || "relaunch failed");
await sleep(7000);
const after = await capture("after", 2500);
const newProf = profileState(botId);
const hostOk = (u) => { try { return new URL(u).hostname.replace(/^www\./, "") === "muse.ai"; } catch { return false; } };
const loginKept = hostOk(before.targetUrl) && hostOk(after.targetUrl) &&
  /Haley/i.test(before.title || "") && /Haley/i.test(after.title || "") &&
  before.bytes > 5000 && after.bytes > 5000 && before.frames > 0 && after.frames > 0;
const result = {
  ok: Boolean(loginKept && dead && newProf?.running && newProf.pid !== oldPid),
  profile: path.relative(ROOT, profileDir),
  restarted: { oldPid, dead, newPid: newProf?.pid, port: newProf?.port, flags: newProf?.flags },
  before,
  after,
  cdpOnly: [...before.methods, ...after.methods].every((m) => /^(Page\.(enable|bringToFront|stopScreencast|startScreencast|screencastFrameAck)|Emulation\.(setFocusEmulationEnabled|setDeviceMetricsOverride|clearDeviceMetricsOverride))$/.test(m)),
};
console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exit(1);
