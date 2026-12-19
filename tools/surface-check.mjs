#!/usr/bin/env node
// Interactive smoke across gated UI surfaces via real CDP mouse clicks, typing and close actions.
// usage: node tools/surface-check.mjs [appPort] [outJson]
import { spawn } from "node:child_process";
import fs from "node:fs";

const PORT = process.argv[2] || "7787";
const OUT = process.argv[3] || "/tmp/surface-check.json";
const BASE = `http://127.0.0.1:${PORT}/`;
const CDP = 9560 + Math.floor(Math.random() * 160);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, pass, detail = "") => {
  results.push({ name, pass: !!pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
};
const PROFILE = `/tmp/surface-prof-${Date.now()}`;
const obs = spawn("chromium", [
  "--headless=new", "--disable-gpu", "--no-sandbox",
  `--remote-debugging-port=${CDP}`, `--user-data-dir=${PROFILE}`,
  "--window-size=1280,800", "about:blank",
], { stdio: "ignore", detached: true });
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

let ws, seq = 0;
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
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout ${method}`)); }, 15000);
  pending.set(id, (m) => { clearTimeout(t); m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result); });
  ws.send(JSON.stringify({ id, method, params }));
});
const evalJs = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "eval failed");
  return r.result?.value;
};
async function waitFor(expr, timeout = 6000, every = 120) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await evalJs(expr).catch(() => null);
    if (v) return v;
    await sleep(every);
  }
  return null;
}
const rectOf = (selector) => evalJs(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}); if(!e) return null; const r=e.getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height,cx:r.x+r.width/2,cy:r.y+r.height/2};})()`);
const rectOfText = (selector, text) => evalJs(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>(x.textContent||"").includes(${JSON.stringify(text)})); if(!e) return null; const r=e.getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height,cx:r.x+r.width/2,cy:r.y+r.height/2};})()`);
async function clickRect(r, label) {
  if (!r) throw new Error(`missing click target ${label}`);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.cx, y: r.cy });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: r.cx, y: r.cy, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: r.cx, y: r.cy, button: "left", clickCount: 1 });
  await sleep(140);
}
const click = async (selector) => clickRect(await rectOf(selector), selector);
const clickText = async (selector, text) => clickRect(await rectOfText(selector, text), `${selector} "${text}"`);
async function openSideLink(what) {
  const hidden = await evalJs('document.querySelector("#foot-pop")?.hidden ?? true');
  if (hidden) await click("#foot-menu-btn");
  await waitFor('!document.querySelector("#foot-pop")?.hidden', 2000);
  await click(`.side-link[data-open="${what}"]`);
}
async function rightClick(selector) {
  const r = await rectOf(selector);
  if (!r) throw new Error(`missing right-click target ${selector}`);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.cx, y: r.cy });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: r.cx, y: r.cy, button: "right", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: r.cx, y: r.cy, button: "right", clickCount: 1 });
  await sleep(160);
}
async function typeText(text) {
  await send("Input.insertText", { text });
  await sleep(140);
}

(async () => {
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
  await sleep(200);
  const bots = (await (await fetch(BASE.replace(/\/$/, "") + "/api/bots")).json()).bots || [];
  await click(`.bot-row[data-bot="${bots[0].id}"]`);
  await waitFor(`document.querySelector('.bot-row.active')?.dataset.bot === ${JSON.stringify(bots[0].id)}`, 4000);
  await sleep(500);
  check("main sidebar bot selects via real click", await evalJs(`document.querySelector('.bot-row.active')?.dataset.bot === ${JSON.stringify(bots[0].id)}`), bots[0].name);

  // ── AB- add-bot wizard
  await click("#btn-add-bot");
  await waitFor('!!document.querySelector(".modal .type-card")');
  const ab = await evalJs(`(()=>({title:document.querySelector(".modal-title")?.textContent||"",cards:document.querySelectorAll(".modal .type-card").length,foot:[...document.querySelectorAll(".modal-foot .btn")].map(x=>x.textContent.trim())}))()`);
  check("AB- add-bot wizard opens with 6 type cards", ab.title === "Add a bot" && ab.cards === 6 && ab.foot.includes("Cancel") && ab.foot.includes("Create bot"), JSON.stringify(ab));
  await clickText(".modal .type-card", "Web bot");
  const abWeb = await waitFor('!!document.querySelector(".modal input[type=url]")');
  const abOn = await evalJs('document.querySelectorAll(".modal .type-card.on").length');
  check("AB- type card click switches form to Web URL", abWeb && abOn === 1, `urlField ${abWeb}, active cards ${abOn}`);
  await clickText(".modal-foot .btn", "Cancel");
  check("AB- Cancel closes wizard", await waitFor('!document.querySelector(".modal")', 2500), "");

  // ── ED- bot editor (right-click bot row → Edit bot…)
  await rightClick(`.bot-row[data-bot="${bots[0].id}"]`);
  await waitFor('!!document.querySelector(".ctx-menu")', 2500);
  const ctxItems = await evalJs('[...document.querySelectorAll(".ctx-menu button")].map(x=>x.textContent.trim())');
  check("ED- bot context menu opens on right-click", ctxItems.includes("Edit bot…") && ctxItems.includes("Add to group…"), JSON.stringify(ctxItems));
  await clickText(".ctx-menu button", "Edit bot…");
  await waitFor('!!document.querySelector(".modal.wide .modal-nav button")', 6000);
  const ed = await evalJs(`(()=>({title:document.querySelector(".modal-title")?.textContent||"",tabs:[...document.querySelectorAll(".modal-nav button")].map(x=>x.textContent.trim()),foot:[...document.querySelectorAll(".modal-foot .btn")].map(x=>x.textContent.trim())}))()`);
  check("ED- bot editor opens with tabs and Save/Cancel", /^Edit /.test(ed.title) && ed.tabs.includes("Identity") && ed.tabs.includes("Soul") && ed.tabs.includes("Model / API") && ed.tabs.includes("Tools & MCPs") && ed.foot.includes("Save"), JSON.stringify({title:ed.title,n:ed.tabs.length}));
  await clickText(".modal-nav button", "Soul");
  const edSoul = await waitFor('!!document.querySelector(".modal-body textarea")');
  const edLabel = await evalJs('document.querySelector(".modal-body")?.textContent||""');
  check("ED- Soul tab renders SOUL.md editor", edSoul && /SOUL\.md/.test(edLabel), `${edLabel.length} chars`);
  await click(".modal-head .icon-btn");
  check("ED- editor close returns to chat", await waitFor('!document.querySelector(".modal")', 2500), "");

  // ── PL- plugins
  await openSideLink("plugins");
  await waitFor('!!document.querySelector(".pl-dialog")');
  const pl = await evalJs(`(()=>({title:document.querySelector(".pl-title")?.textContent||"",items:document.querySelectorAll(".pl-item").length,chips:document.querySelectorAll(".pl-chip").length}))()`);
  check("PL- plugins screen opens with grid and chips", pl.title === "Plugins" && pl.items === 6 && pl.chips >= 10, JSON.stringify(pl));
  await clickText(".pl-chip", "Design");
  const plFilter = await evalJs(`(()=>{const all=[...document.querySelectorAll(".pl-item")]; return {hidden:all.filter(x=>x.style.display==="none").length,visible:all.filter(x=>x.style.display!=="none").length,on:document.querySelector(".pl-chip.on")?.textContent||""};})()`);
  check("PL- category chip filters list", plFilter.on === "Design" && plFilter.hidden > 0 && plFilter.visible < 6, JSON.stringify(plFilter));
  await clickText(".pl-chip", "All");
  await click(".pl-search input");
  await typeText("gmail");
  const plSearch = await evalJs(`(()=>{const all=[...document.querySelectorAll(".pl-item")]; return {visible:all.filter(x=>x.style.display!=="none").map(x=>x.dataset.name)};})()`);
  check("PL- typing in search filters to Gmail", plSearch.visible.length === 1 && /gmail/.test(plSearch.visible[0] || ""), JSON.stringify(plSearch));
  await click(".pl-close");
  check("PL- close dismisses plugins screen", await waitFor('!document.querySelector(".pl-dialog")', 2500), "");

  // ── ST- settings
  await openSideLink("settings");
  await waitFor('!!document.querySelector(".set-modal .set-nav button")');
  const st = await evalJs(`(()=>({nav:document.querySelectorAll(".set-nav button").length,title:document.querySelector(".set-title")?.textContent||"",cards:document.querySelectorAll(".set-card").length}))()`);
  check("ST- settings opens with 10 nav items", st.nav === 10 && st.title === "Computer" && st.cards >= 2, JSON.stringify(st));
  await click('.set-nav button[data-label="General"]');
  const stGen = await waitFor('document.querySelector(".set-title")?.textContent === "General"', 2500);
  const stGenCards = await evalJs('document.querySelectorAll(".set-card").length');
  check("ST- General nav switches content", stGen && stGenCards === 3, `cards ${stGenCards}`);
  await click('.set-nav button[data-label="Permissions"]');
  const stPerm = await waitFor('document.querySelector(".set-title")?.textContent === "Permissions"', 2500);
  const stSwitches = await evalJs('document.querySelectorAll(".set-perm .set-switch").length');
  check("ST- Permissions nav shows per-bot switches", stPerm && stSwitches === 3, `switches ${stSwitches}`);
  await click(".set-close");
  check("ST- close dismisses settings", await waitFor('!document.querySelector(".set-modal")', 2500), "");

  // ── GC- group modal
  await openSideLink("groups");
  await waitFor('!!document.querySelector(".set-modal.gc-modal")');
  const gc = await evalJs(`(()=>({title:document.querySelector(".set-title")?.textContent||"",nav:[...document.querySelectorAll(".gc-nav button")].map(x=>x.textContent.trim()),chips:document.querySelectorAll("#gc-chips button").length,name:!!document.querySelector("#gc-name"),cap:document.querySelector("#gc-cap")?.value}))()`);
  check("GC- group modal opens on New group form", gc.title === "New group" && gc.nav.includes("New group") && gc.chips >= 2 && gc.name && gc.cap === "10", JSON.stringify({title:gc.title,chips:gc.chips,cap:gc.cap}));
  await click(".set-close");
  check("GC- close dismisses group modal", await waitFor('!document.querySelector(".set-modal")', 2500), "");

  // ── CU- computer panel
  await click('.tab[data-tab="computer"]');
  await waitFor('!!document.querySelector("#pane-computer.active")');
  const cu = await evalJs(`(()=>{const p=document.querySelector("#pane-computer"); const r=p?.getBoundingClientRect(); return {active:p?.classList.contains("active"),h:r?.height||0,tabs:document.querySelectorAll(".cu-tab").length,stage:!!document.querySelector(".cu-stage"),name:document.querySelector("#cu-name")?.textContent||""};})()`);
  check("CU- computer pane active with stage and tabs", cu.active && cu.h >= 200 && cu.stage && cu.tabs === 3 && cu.name.length > 0, JSON.stringify(cu));
  await click('.tab[data-tab="files"]');
  const filesOn = await waitFor('!!document.querySelector("#pane-files.active")', 2500);
  check("CU- panel tab switches to Files", filesOn, "");
  await click('.tab[data-tab="computer"]');
  await waitFor('!!document.querySelector("#pane-computer.active")', 2500);

  const exceptions = events.filter((e) => e.method === "Runtime.exceptionThrown").map((e) => e.params?.exceptionDetails?.text || "exception");
  const consoleErrors = events.filter((e) => e.method === "Runtime.consoleAPICalled" && e.params?.type === "error").map((e) => (e.params.args || []).map((a) => a.value || a.description).join(" "));
  const badNets = events.filter((e) => e.method === "Network.responseReceived" && e.params?.response?.status >= 400).map((e) => `${e.params.response.status} ${e.params.response.url}`);
  check("no runtime/page errors", exceptions.length === 0 && consoleErrors.length === 0, JSON.stringify({ exceptions, consoleErrors }));
  check("no failed HTTP responses", badNets.length === 0, JSON.stringify(badNets));

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} surface checks passed${failed.length ? " — FAILED: " + failed.map((f) => f.name).join("; ") : ""}`);
  ws.close();
  killObs();
  await sleep(100);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error("SURFACE CHECK ERROR:", e.stack || e.message);
  try { killObs(); } catch {}
  process.exit(2);
});
