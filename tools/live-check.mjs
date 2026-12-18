#!/usr/bin/env node
// Interactive live verification through Obscura's CDP endpoint: real mouse clicks,
// real typing/Enter, real wheel scrolling, a reload, and API/process checks.
// Not a screenshot script — static shots missed scroll, bubble and Muse bugs.
// usage: node tools/live-check.mjs [appPort] [outJson]
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";

const PORT = process.argv[2] || "7787";
const OUT = process.argv[3] || "/tmp/live-check.json";
const BASE = `http://127.0.0.1:${PORT}/`;
const CDP = 9360 + Math.floor(Math.random() * 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, pass, detail = "") => {
  results.push({ name, pass: !!pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
};

const PROFILE = `/tmp/live-prof-${Date.now()}`;
const obs = spawn(
  "chromium",
  [
    "--headless=new", "--disable-gpu", "--no-sandbox",
    `--remote-debugging-port=${CDP}`,
    `--user-data-dir=${PROFILE}`,
    "--window-size=1280,800", "about:blank",
  ],
  { stdio: "ignore" }
);
process.on("exit", () => {
  try { obs.kill("SIGKILL"); } catch {}
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
  fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), port: PORT, results }, null, 2));
});

async function httpJson(path, opts) {
  const r = await fetch(BASE.replace(/\/$/, "") + path, opts);
  let j = null;
  try { j = await r.json(); } catch {}
  return { status: r.status, json: j };
}

let ws, seq = 0, sessionId = null;
const pending = new Map();
const events = [];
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
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout ${method}`)); }, 15000);
    pending.set(id, (m) => { clearTimeout(t); m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result); });
    ws.send(JSON.stringify(msg));
  });
const evalJs = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "eval failed");
  return r.result?.value;
};
async function waitFor(expr, timeout = 6000, every = 150) {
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
async function mouseClick(selector) {
  const r = await rect(selector);
  if (!r) throw new Error(`click: missing ${selector}`);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.cx, y: r.cy });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: r.cx, y: r.cy, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: r.cx, y: r.cy, button: "left", clickCount: 1 });
  await sleep(120);
}
async function typeText(text) {
  await send("Input.insertText", { text });
  await sleep(100);
}
async function pressEnter() {
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "char", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await sleep(100);
}
async function wheel(selector, deltaY, times = 1) {
  const r = await rect(selector);
  for (let i = 0; i < times; i++) {
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: r.cx, y: r.cy, deltaX: 0, deltaY });
    await sleep(120);
  }
}
async function threadDims() {
  return evalJs(`(()=>{const t=document.querySelector('#thread'); return t ? {top:t.scrollTop, sh:t.scrollHeight, ch:t.clientHeight, ow:t.offsetWidth, cw:t.clientWidth, overflow:getComputedStyle(t).overflowY} : null;})()`);
}

(async () => {
  // ---- HTTP API smoke
  const health = await httpJson("/api/health");
  check("API /api/health 200 ok", health.status === 200 && health.json?.ok === true, `pid ${health.json?.pid}`);
  const botsResp = await httpJson("/api/bots");
  const bots = botsResp.json?.bots || [];
  check("API /api/bots lists bots", botsResp.status === 200 && bots.length > 0, `${bots.length} bots`);

  const wsUrl = await connect();
  ws = new WebSocket(wsUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else events.push(m);
  };
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Page.navigate", { url: BASE });
  await sleep(2400);

  // 1) main layout + select a bot via real click
  const layout = await evalJs(`(()=>{const pane=document.querySelector('#chat-pane'); const app=document.querySelector('#app'); return {paneH:pane?.clientHeight, winH:innerHeight, appSH:app?.scrollHeight, paneOverflow:getComputedStyle(pane).overflowY};})()`);
  check("#chat-pane bounded inside 100vh grid", layout.paneH <= layout.winH + 1 && layout.appSH <= layout.winH + 1 && layout.paneOverflow === "hidden", JSON.stringify(layout));

  const firstBot = bots[0];
  await mouseClick(`.bot-row[data-bot="${firstBot.id}"]`);
  await sleep(800);
  const activeId = await evalJs(`document.querySelector('.bot-row.active')?.dataset.bot || null`);
  check("real click selects sidebar bot", activeId === firstBot.id, `${activeId}`);

  // 2) seed 64-message thread and verify wheel scrollback
  await evalJs(`window.__demoLong(64)`);
  await sleep(300);
  const d0 = await threadDims();
  check("long thread overflows bounded scroller", d0 && d0.sh > d0.ch + 500, d0 && `${d0.sh} > ${d0.ch}`);
  check("scrollbar gutter visible", d0 && d0.ow - d0.cw >= 6, d0 && `gutter ${d0.ow - d0.cw}px`);
  await wheel("#thread", -900, 3);
  await sleep(350);
  const d1 = await threadDims();
  check("real wheel scrolls up through 64-message history", d1 && d1.top < d0.top - 200 && d1.top < d1.sh - d1.ch - 200, d1 && `top ${Math.round(d0.top)} -> ${Math.round(d1.top)}`);

  // 3) bubble distinction + alignment (dark)
  const look = await evalJs(`(()=>{const t=document.querySelector('#thread').getBoundingClientRect(); const me=document.querySelector('.block.me'); const bot=document.querySelector('.block.bot'); const mb=me?.querySelector('.bubble'); const bb=bot?.querySelector('.bubble'); if(!me||!bot||!mb||!bb) return null; const mr=me.getBoundingClientRect(), br=bot.getBoundingClientRect(); return {meLeft:mr.left, meRight:mr.right, botLeft:br.left, thrLeft:t.left, thrRight:t.right, meBg:getComputedStyle(mb).backgroundColor, botBg:getComputedStyle(bb).backgroundColor, meLabel:me.querySelector('.msg-sender')?.textContent, botLabel:bot.querySelector('.msg-sender')?.textContent, botAv:!!bot.querySelector('.msg-av svg')};})()`);
  check("user message right-aligned, bot left + labels/avatar", look && look.meLeft > look.botLeft + 100 && look.meRight >= look.thrRight - 36 && look.meLabel === "You" && look.botLabel && look.botAv && look.meBg !== look.botBg, JSON.stringify(look));

  // 4) light-theme bubble distinction
  const lightLook = await evalJs(`(()=>{document.body.classList.add('cu-light'); const me=document.querySelector('.block.me .bubble'); const bot=document.querySelector('.block.bot .bubble'); const a=getComputedStyle(me).backgroundColor, b=getComputedStyle(bot).backgroundColor; document.body.classList.remove('cu-light'); return {a,b,label:document.querySelector('.block.me .msg-sender')?.textContent};})()`);
  check("light theme user/bot bubbles distinct", lightLook && lightLook.a !== lightLook.b, JSON.stringify(lightLook));

  // 5) sending while reading history does not yank the view down
  const before = await threadDims();
  await mouseClick("#input");
  await typeText("live check: reading history while sending");
  await pressEnter();
  await sleep(700);
  const after = await threadDims();
  const lastMe = await evalJs(`[...document.querySelectorAll('#thread .block.me .bubble')].slice(-1)[0]?.textContent || ""`);
  check("composer send adds user message", /reading history while sending/.test(lastMe), lastMe.slice(0, 60));
  check("sending while scrolled up does NOT yank to bottom", after && Math.abs(after.top - before.top) < 20 && after.top < after.sh - after.ch - 100, `top ${Math.round(before.top)} -> ${Math.round(after.top)} of ${after.sh}`);
  // stop the bot turn quietly over WS if it is still running
  try {
    const ws2 = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    await new Promise((r) => (ws2.onopen = r));
    ws2.send(JSON.stringify({ kind: "stop", botId: firstBot.id }));
    await sleep(200);
    ws2.close();
  } catch {}

  // 6) reload keeps the app alive
  await send("Page.reload", { ignoreCache: true });
  await sleep(2400);
  const reloaded = await evalJs(`({rows:document.querySelectorAll('.bot-row').length, pane:!!document.querySelector('#chat-pane'), overflow:getComputedStyle(document.querySelector('#chat-pane')||document.body).overflowY})`);
  check("Page.reload boots cleanly", reloaded && reloaded.rows > 0 && reloaded.pane, JSON.stringify(reloaded));

  // 7) Muse web bot end-to-end via real UI send
  const webBot = bots.find((b) => b.type === "web");
  if (!webBot) check("web bot present", false, "no web bot in /api/bots");
  else {
    await mouseClick(`.bot-row[data-bot="${webBot.id}"]`);
    await sleep(700);
    const ph = await evalJs(`document.querySelector('#input')?.placeholder || ""`);
    check("web bot composer labelled as window action", /window/i.test(ph), ph);
    await mouseClick("#input");
    await typeText("hello from live check");
    await pressEnter();
    const notice = await waitFor(`(()=>{const els=[...document.querySelectorAll('#thread .status-line')]; const hit=els.reverse().find(e=>/Chromium window|browser window/i.test(e.textContent)); return hit ? hit.textContent : null;})()`, 8000);
    check("web send reports real open/focus in-thread", !!notice && !/Could not/i.test(notice), String(notice || "").slice(0, 140));
    const br = await httpJson(`/api/bots/${webBot.id}/browser`);
    const prof = br.json?.profile;
    let alive = false;
    try { if (prof?.pid) { process.kill(prof.pid, 0); alive = true; } } catch {}
    check("Muse dedicated Chromium is running (profile + pid)", prof?.running === true && alive, JSON.stringify({ running: prof?.running, pid: prof?.pid, bin: prof?.bin, dir: prof?.dir }));
    check("Muse binary resolved to /usr/bin/chromium", prof?.bin === "/usr/bin/chromium", String(prof?.bin));
    let hw = null;
    try {
      const c = spawnSync("hyprctl", ["clients", "-j"], { encoding: "utf8" });
      const list = JSON.parse(c.stdout || "[]");
      hw = list.find((x) => x.pid === prof?.pid);
    } catch {}
    check("Muse has a real window on Hyprland", !!hw, hw ? `${hw.class} — ${hw.title}` : "no client pid match");

    // Browser panel for a web bot: honest state panel, no blank iframe, real Open/Focus button.
    await mouseClick('.tab[data-tab="browser"]');
    await sleep(600);
    const pane = await evalJs(`(()=>{const p=document.querySelector('#pane-browser'); if(!p) return null; const f=p.querySelector('iframe'); const fr=f?.getBoundingClientRect(); const btn=document.querySelector('#web-dedicated'); const title=document.querySelector('#web-title')?.textContent.trim()||''; const note=document.querySelector('#web-note')?.textContent.trim()||''; const url=document.querySelector('#web-url')?.textContent.trim()||''; const status=document.querySelector('#web-status')?.textContent.trim()||''; return {iframe:!!f, iframeBg:f?getComputedStyle(f).backgroundColor:'', iframeH:fr?fr.height:0, title, note, url, status, btn:btn?.textContent.trim()||'', btnVisible:!!btn&&btn.offsetParent!==null};})()`);
    check("Browser panel has no blank white iframe for Muse", pane && !pane.iframe && !/Pick a web bot/i.test(pane.note), JSON.stringify(pane));
    check("Browser panel names Muse and its real site", pane && pane.title === webBot.name && pane.url === "muse.ai" && pane.btnVisible && /Open Muse window|Focus Muse window/.test(pane.btn), JSON.stringify({title:pane?.title,url:pane?.url,btn:pane?.btn,status:pane?.status}));
    await mouseClick("#web-dedicated");
    await sleep(1500);
    const afterOpen = await evalJs(`({status:document.querySelector('#web-status')?.textContent.trim()||'', btn:document.querySelector('#web-dedicated')?.textContent.trim()||'', note:document.querySelector('#web-note')?.textContent.trim()||''})`);
    check("Browser panel Open button focuses/launches Muse and reports it", afterOpen && /Focused Muse|Opened Muse/.test(afterOpen.status) && !/Could not|Pick a web bot/i.test(afterOpen.note), JSON.stringify(afterOpen));
  }

  // 8) console/page errors and failed network responses
  const exceptions = events.filter((e) => e.method === "Runtime.exceptionThrown").map((e) => e.params?.exceptionDetails?.text || "exception");
  const consoleErrors = events.filter((e) => e.method === "Runtime.consoleAPICalled" && e.params?.type === "error").map((e) => (e.params.args || []).map((a) => a.value || a.description).join(" "));
  const badNets = events.filter((e) => e.method === "Network.responseReceived" && e.params?.response?.status >= 400).map((e) => `${e.params.response.status} ${e.params.response.url}`);
  check("no runtime/page errors", exceptions.length === 0 && consoleErrors.length === 0, JSON.stringify({ exceptions, consoleErrors }));
  check("no failed HTTP responses", badNets.length === 0, JSON.stringify(badNets));

  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("/tmp/live-check.png", Buffer.from(shot.data, "base64"));
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} live checks passed${failed.length ? " — FAILED: " + failed.map((f) => f.name).join("; ") : ""}`);
  ws.close();
  obs.kill("SIGKILL");
  await sleep(100);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error("LIVE CHECK ERROR:", e.stack || e.message);
  try { obs.kill("SIGKILL"); } catch {}
  process.exit(2);
});
