#!/usr/bin/env node
// Capture real screenshots of the running app at 1280x800, in several UI states,
// so design changes can be measured instead of guessed.
//
// usage: node tools/shoot.mjs <port> <outdir> [round]
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PORT = process.argv[2] || "7794";
const OUT = process.argv[3] || "docs/design-shots";
const ROUND = process.argv[4] || "round-1";
const BASE = `http://127.0.0.1:${PORT}/`;
const DEBUG_PORT = 9400 + Math.floor(Math.random() * 200);

fs.mkdirSync(OUT, { recursive: true });
const PROFILE = `/tmp/shoot-prof-${Date.now()}`;
process.on("exit", () => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {} });

const chrome = spawn(
  "chromium",
  [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--hide-scrollbars",
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${PROFILE}`,
    "--window-size=1280,800",
    "about:blank",
  ],
  { stdio: "ignore" }
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tab() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const t = list.find((x) => x.type === "page");
      if (t) return t;
    } catch {}
    await sleep(250);
  }
  throw new Error("no devtools target");
}

const t = await tab();
const ws = new WebSocket(t.webSocketDebuggerUrl);
let id = 0;
const pend = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) {
    pend.get(m.id)(m);
    pend.delete(m.id);
  }
};
const send = (method, params = {}) =>
  new Promise((r) => {
    const i = ++id;
    pend.set(i, r);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
await new Promise((r) => (ws.onopen = r));

await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await send("Page.enable");
await send("Runtime.enable");
await send("Page.navigate", { url: BASE });
await sleep(3500);

const ev = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result?.result?.value;
};

async function shot(name) {
  await sleep(700);
  const r = await send("Page.captureScreenshot", { format: "png" });
  const file = path.join(OUT, `${ROUND}-${name}.png`);
  fs.writeFileSync(file, Buffer.from(r.result.data, "base64"));
  console.log("saved", file);
}

// 1. main UI with a real conversation in it (seed one if the active bot has none)
await ev(`(async () => {
  const r = await fetch('/api/bots'); const { bots } = await r.json();
  if (!bots.length) return;
  const b = bots.find(x => x.type === 'api-pi') || bots[0];
  document.querySelector('#bot-list .bot-row[data-bot="' + b.id + '"]')?.click();
  return b.id;
})()`);
await sleep(1200);
await ev(`window.__demoAsk && window.__demoAsk()`);
await sleep(400);
await shot("main");

// 2. a thread with messages: send a prompt through the API, then reload the thread
const botId = await ev(`(async () => {
  const { bots } = await (await fetch('/api/bots')).json();
  const b = bots.find(x => x.type === 'api-pi') || bots[0];
  return b ? b.id : null;
})()`);
if (botId) {
  await ev(`(async () => {
    await fetch('/api/bots/${botId}/test', { method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({ prompt: 'In two short sentences, say what you are for.' }) });
    return true;
  })()`);
  await sleep(6000);
  await ev(`(async () => {
    const cur = document.querySelectorAll('#bot-list .bot-row')[0]; cur?.click(); return true;
  })()`);
  await sleep(1800);
  await shot("conversation");
}

// 3. add-bot wizard
await ev(`document.querySelector('#btn-add-bot')?.click()`);
await sleep(900);
await shot("add-bot-wizard");
await ev(`document.querySelector('.scrim')?.dispatchEvent(new MouseEvent('click',{bubbles:true}))`);

// 4. bot editor
await sleep(300);
await ev(`(async () => {
  const { bots } = await (await fetch('/api/bots')).json();
  const b = bots[0];
  const row = document.querySelector('#bot-list .bot-row[data-bot="' + b.id + '"]');
  row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 200 }));
  return true;
})()`);
await sleep(600);
await ev(`document.querySelector('.ctx-menu button')?.click()`);
await sleep(1500);
await shot("bot-editor");
await ev(`document.querySelector('.scrim')?.dispatchEvent(new MouseEvent('click',{bubbles:true}))`);

// 5. settings (REF-12 logical 1280x728)
await sleep(400);
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 728, deviceScaleFactor: 1, mobile: false });
await ev(`[...document.querySelectorAll('.side-link')].find(b=>b.dataset.open==='settings')?.click()`);
await sleep(1200);
await shot("settings");
await ev(`document.querySelector('.scrim')?.dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

// 6. plugins browser (REF-10 logical 1280x987)
await sleep(400);
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 987, deviceScaleFactor: 1, mobile: false });
await ev(`[...document.querySelectorAll('.side-link')].find(b=>b.dataset.open==='plugins')?.click()`);
await sleep(1200);
await shot("plugins");
await ev(`document.querySelector('.pl-screen')?.dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

// 7. right panel: computer tab with an activity card injected from a fake event
await sleep(400);
await ev(`(() => {
  // render one activity card exactly as a live computer event would
  const t = document.querySelector('#thread');
  const card = document.createElement('div');
  card.className = 'comp-card';
  card.innerHTML = '<div class="cc-head"><span class="cc-badge">Computer</span><b>screenshot · gedit</b>' +
    '<span class="muted" style="margin-left:auto">10:42</span></div>' +
    '<div style="height:190px;background:linear-gradient(135deg,#1c2333,#2a2036);display:grid;place-items:center;color:#8b8f9a;font-size:12px">window preview</div>' +
    '<div class="cc-actions"><button class="btn ghost">Open</button><button class="btn ghost">Take control</button></div>';
  t.appendChild(card);
  return true;
})()`);
await sleep(600);
await shot("panel-computer");

// 8. group chat dialog
await ev(`[...document.querySelectorAll('.side-link')].find(b=>b.dataset.open==='groups')?.click()`);
await sleep(1200);
await shot("groups");

// 9. create-first-bot onboarding (AB- surface) at REF-11 logical 1280x987
await ev(`document.querySelector('.scrim')?.dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
await ev(`window.__demoOnboard && window.__demoOnboard()`);
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 987, deviceScaleFactor: 1, mobile: false });
await sleep(1200);
await shot("onboard");

console.log("done");
try { chrome.kill("SIGKILL"); } catch {}
process.exit(0);
