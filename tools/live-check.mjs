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
  { stdio: "ignore", detached: true }
);
let obsKilled = false;
const killObs = () => {
  if (obsKilled) return;
  obsKilled = true;
  try { process.kill(-obs.pid, "SIGKILL"); } catch {}
  try { obs.kill("SIGKILL"); } catch {}
};
process.on("exit", () => {
  killObs();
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
  await waitFor('document.readyState === "complete" && window.__appReady === true', 20000);
  await sleep(150);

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

  // 6) reload keeps the app alive (wait for the NEW document to finish booting;
  // a fixed sleep raced the old DOM under CPU contention)
  await evalJs(`window.__reloadToken = "old"`).catch(() => {});
  await send("Page.reload", { ignoreCache: true });
  await sleep(150);
  await waitFor('document.readyState === "complete" && window.__appReady === true && window.__reloadToken === undefined', 20000);
  await sleep(100);
  const reloaded = await evalJs(`({rows:document.querySelectorAll('.bot-row').length, pane:!!document.querySelector('#chat-pane'), overflow:getComputedStyle(document.querySelector('#chat-pane')||document.body).overflowY})`);
  check("Page.reload boots cleanly", reloaded && reloaded.rows > 0 && reloaded.pane, JSON.stringify(reloaded));

  // 7) Muse web bot end-to-end via real UI send
  const webBot = bots.find((b) => b.type === "web");
  if (!webBot) check("web bot present", false, "no web bot in /api/bots");
  else {
    await mouseClick(`.bot-row[data-bot="${webBot.id}"]`);
    await waitFor(`(()=>{const row=document.querySelector('.bot-row.active'); const inp=document.querySelector('#input'); return row?.dataset.bot===${JSON.stringify(webBot.id)} && /window/i.test(inp?.placeholder||'') ? true : null;})()`, 6000);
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
    for (let i = 0; i < 20 && !hw; i++) {
      try {
        const c = spawnSync("hyprctl", ["clients", "-j"], { encoding: "utf8" });
        const list = JSON.parse(c.stdout || "[]");
        hw = list.find((x) => x.pid === prof?.pid);
      } catch {}
      if (!hw) await sleep(250);
    }
    check("Muse has a real window on Hyprland", !!hw, hw ? `${hw.class} — ${hw.title}` : "no client pid match");

    // Browser panel for a web bot: live CDP screencast (no iframe), with real
    // mouse/keyboard/wheel input forwarded to the dedicated Muse window.
    // Stop mirroring Network events: with Network enabled, CDP replays every
    // screencast WebSocket frame back to this probe and starves input dispatch.
    await send("Network.disable");
    await mouseClick('.tab[data-tab="browser"]');
    await sleep(250);
    let tabActive = await evalJs(`document.querySelector('.tab.active')?.dataset.tab || null`);
    if (tabActive !== "browser") {
      const tabInfo = await rect('.tab[data-tab="browser"]');
      console.log("DIAG tab click missed", JSON.stringify({ tabActive, tabInfo }));
      await mouseClick('.tab[data-tab="browser"]');
      await sleep(250);
      tabActive = await evalJs(`document.querySelector('.tab.active')?.dataset.tab || null`);
      console.log("DIAG retry tabActive", tabActive);
    }
    const liveReady = await waitFor(`(()=>{const d=window.__webViewDebug?.(); const img=document.querySelector('#web-live-img'); const ov=document.querySelector('#web-live-overlay'); return d && d.live && d.connected && d.frames>2 && img && img.naturalWidth>0 && ov && ov.hidden ? d : null;})()`, 20000);
    check("Browser panel streams live Muse frames over CDP", !!liveReady, JSON.stringify(liveReady));
    const pane = await evalJs(`(()=>{const p=document.querySelector('#pane-browser'); if(!p) return null; const f=p.querySelector('iframe'); const btn=document.querySelector('#web-dedicated'); const br=btn?.getBoundingClientRect(); const img=document.querySelector('#web-live-img'); const ir=img?.getBoundingClientRect(); return {iframe:!!f, status:document.querySelector('#web-live-status')?.textContent.trim()||'', overlayHidden:!!document.querySelector('#web-live-overlay')?.hidden, btn:btn?.textContent.trim()||'', btnVisible:!!btn&&btn.offsetParent!==null, btnW:br?Math.round(br.width):0, btnH:br?Math.round(br.height):0, imgW:ir?Math.round(ir.width):0, imgH:ir?Math.round(ir.height):0, cardHidden:!!document.querySelector('#web-card')?.hidden, liveHidden:!!document.querySelector('#web-live')?.hidden, paneActive:p.classList.contains('active'), activeBot:document.querySelector('.bot-row.active')?.dataset.bot||null, webTitle:document.querySelector('#web-title')?.textContent||''};})()`);
    check("Browser panel has no iframe and shows Muse live", pane && !pane.iframe && pane.status === `${webBot.name} · live` && pane.overlayHidden && pane.cardHidden && pane.btnVisible && pane.btn === "Open window" && pane.imgW >= 300 && pane.imgH >= 300, JSON.stringify(pane));

    const snapExpr = `(()=>{const img=document.querySelector('#web-live-img'); if(!img||!img.naturalWidth) return null; const c=document.createElement('canvas'); c.width=img.naturalWidth; c.height=img.naturalHeight; const x=c.getContext('2d'); x.drawImage(img,0,0); const d=x.getImageData(0,0,c.width,c.height).data; let h=2166136261, min=255, max=0, non=0; for(let i=0;i<d.length;i+=4){ if(d[i]<min)min=d[i]; if(d[i]>max)max=d[i]; h^=d[i]^(d[i+1]<<8)^(d[i+2]<<16); h=Math.imul(h,16777619); if(d[i]!==d[0]||d[i+1]!==d[1]||d[i+2]!==d[2]) non++; } return {hash:h>>>0,w:c.width,h:c.height,min,max,nonUniform:non,srcLen:img.src.length};})()`;
    const snap0 = await evalJs(snapExpr);
    check("Live frame is real non-blank Muse page pixels", snap0 && snap0.w >= 300 && snap0.h >= 300 && snap0.nonUniform > 1000 && snap0.min < snap0.max, JSON.stringify(snap0));

    // Click the Muse composer inside the scaled live image, then type two keys.
    const imgRect = await evalJs(`(()=>{const r=document.querySelector('#web-live-img').getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height};})()`);
    const cx = imgRect.x + imgRect.w * 0.45;
    const cy = imgRect.y + imgRect.h * 0.892;
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });
    await sleep(500);
    const dMouse = await evalJs(`window.__webViewDebug()`);
    const cropExpr = (store) => `(()=>{const img=document.querySelector('#web-live-img'); const w=img.naturalWidth, h=img.naturalHeight; const sx=Math.floor(w*0.04), sy=Math.floor(h*0.80), sw=Math.ceil(w*0.92)-sx, sh=Math.ceil(h*0.92)-sy; const c=document.createElement('canvas'); c.width=sw;c.height=sh; const x=c.getContext('2d'); x.drawImage(img,sx,sy,sw,sh,0,0,sw,sh); ${store ? "window.__liveSnap=new Uint8ClampedArray(x.getImageData(0,0,sw,sh).data); return {w:sw,h:sh};" : "const d=x.getImageData(0,0,sw,sh).data; const a=window.__liveSnap; if(!a||a.length!==d.length) return {diff:-1,lastFrameAt:0,frames:0}; let n=0; for(let i=0;i<d.length;i+=4){ if(Math.abs(d[i]-a[i])>18||Math.abs(d[i+1]-a[i+1])>18||Math.abs(d[i+2]-a[i+2])>18) n++; } const dbg=window.__webViewDebug?.()||{}; return {diff:n,lastFrameAt:dbg.lastFrameAt||0,frames:dbg.frames||0};"}})()`;
    await evalJs(cropExpr(true));
    const diffComposerExpr = cropExpr(false);
    const tType = Date.now();
    for (const ch of "zz") {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, code: "KeyZ", text: ch, unmodifiedText: ch, windowsVirtualKeyCode: 90, nativeVirtualKeyCode: 90 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: ch, code: "KeyZ", windowsVirtualKeyCode: 90, nativeVirtualKeyCode: 90 });
      await sleep(45);
    }
    const tKeys = Date.now();
    // Take one crop read at the 1.0 s mark instead of hammering canvas reads in a
    // loop; continuous drawImage polling starves the app page's frame decoder and
    // measures the probe, not the app.
    await sleep(Math.max(0, 850 - (Date.now() - tType)));
    const tBeforeRead = Date.now();
    const diff1 = await evalJs(diffComposerExpr).catch(() => ({ diff: -1, lastFrameAt: 0, frames: 0 }));
    const tRead = Date.now();
    const probeLatency = tRead - tType;
    // Latency is when the frame carrying the text reached the app (lastFrameAt
    // is recorded in the same WS handler that assigns img.src), not how long the
    // probe's own canvas read took under CPU contention.
    const typeLatency = diff1.lastFrameAt ? Math.min(probeLatency, Math.max(0, diff1.lastFrameAt - tType)) : probeLatency;
    const dKeys = await evalJs(`window.__webViewDebug()`);
    const snap1 = await evalJs(snapExpr);
    check("Mouse click reaches Muse through the live pane", dMouse && dMouse.sentMouse >= 3, JSON.stringify(dMouse));
    if (diff1.diff <= 80) {
      try {
        const appInfo = await evalJs(`(()=>{const img=document.querySelector('#web-live-img'); const a=window.__liveSnap; return {idb:window.__webViewDebug(), natW:img.naturalWidth, natH:img.naturalHeight, complete:img.complete, srcLen:img.src.length, aLen:a?.length||0};})()`);
        const br2 = await httpJson(`/api/bots/${webBot.id}/browser`);
        const mp = br2.json?.profile?.port;
        const list2 = await (await fetch(`http://127.0.0.1:${mp}/json/list`)).json();
        const pg2 = list2.find((x) => x.type === "page");
        const mws = new WebSocket(pg2.webSocketDebuggerUrl);
        await new Promise((r) => (mws.onopen = r));
        const mres = await new Promise((res) => {
          mws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id === 1) res(m.result?.result?.value); };
          mws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: `(()=>{const a=document.activeElement; return {tag:a?.tagName, val:a?.value, ph:a?.getAttribute?.('placeholder'), focus:document.hasFocus()};})()`, returnByValue: true } }));
        });
        mws.close();
        console.log("DIAG typing low diff; tMs", Date.now() - tType, "keyMs", tKeys - tType, "diff", JSON.stringify(diff1), "app", JSON.stringify(appInfo), "muse", JSON.stringify(mres));
        const appSrc = await evalJs(`document.querySelector('#web-live-img')?.src || ""`);
        if (appSrc.startsWith("data:image/jpeg;base64,")) fs.writeFileSync(`/tmp/live-fail-app-${Date.now()}.jpg`, Buffer.from(appSrc.slice(23), "base64"));
        await sleep(400);
        const diffLater = await evalJs(diffComposerExpr).catch(() => ({ diff: -1, lastFrameAt: 0, frames: 0 }));
        const laterDbg = await evalJs(`window.__webViewDebug()`);
        console.log("DIAG later; tMs", Date.now() - tType, "diff", diffLater.diff, "frames", laterDbg?.frames, "lastFrameAt", diffLater.lastFrameAt ? diffLater.lastFrameAt - tType : null, "lastFrameSrcLen", laterDbg?.lastFrameSrcLen);
      } catch (e) { console.log("DIAG muse inspect failed", e.message); }
    }
    check("Typing renders in Muse's composer within 1.2s", dKeys && dKeys.sentKeys >= 4 && dKeys.frames > dMouse.frames && snap1 && snap1.hash !== snap0.hash && diff1.diff > 80 && typeLatency < 1200, JSON.stringify({ sentKeys: dKeys?.sentKeys, frames: `${dMouse?.frames} -> ${dKeys?.frames}`, composerDiffPixels: diff1.diff, latencyMs: typeLatency, probeMs: probeLatency, frameAtMs: diff1.lastFrameAt ? diff1.lastFrameAt - tType : null, keyMs: tKeys - tType, waitMs: tBeforeRead - tKeys, readMs: tRead - tBeforeRead }));

    // Wheel scroll inside the live view changes the rendered page.
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: imgRect.x + imgRect.w / 2, y: imgRect.y + imgRect.h / 2, deltaX: 0, deltaY: 360 });
    await sleep(700);
    const dWheel = await evalJs(`window.__webViewDebug()`);
    const snap2 = await evalJs(snapExpr);
    check("Wheel scroll is forwarded to Muse and repaints", dWheel && dWheel.sentMouse >= 4 && snap2 && snap2.hash !== snap1.hash, JSON.stringify({ sentMouse: dWheel?.sentMouse, frames: dWheel?.frames, hash: `${snap1?.hash} -> ${snap2?.hash}` }));

    // Clear the two test characters from Muse's composer (Ctrl+A, Backspace).
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, commands: ["selectAll"] });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 });
    await sleep(100);
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
    await sleep(500);

    // The small secondary button focuses the real window and keeps the view live.
    await mouseClick("#web-dedicated");
    const toast = await waitFor(`(()=>{const hit=[...document.querySelectorAll('.status-line')].reverse().find(e=>/Focused Muse|Opened Muse|Could not open/i.test(e.textContent)); return hit ? hit.textContent : null;})()`, 6000);
    const afterOpen = await evalJs(`(()=>{const d=window.__webViewDebug?.(); return {status:document.querySelector('#web-live-status')?.textContent.trim()||'', frames:d?.frames||0, live:!!d?.live, connected:!!d?.connected};})()`);
    check("Open window focuses/launches Muse without breaking the live view", toast && /Focused Muse|Opened Muse/.test(toast) && !/Could not/i.test(toast) && afterOpen.status === `${webBot.name} · live` && afterOpen.live && afterOpen.connected && afterOpen.frames > 0, JSON.stringify({ toast, afterOpen }));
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
  killObs();
  await sleep(100);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error("LIVE CHECK ERROR:", e.stack || e.message);
  try { killObs(); } catch {}
  process.exit(2);
});
