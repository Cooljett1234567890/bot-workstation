#!/usr/bin/env node
// End-to-end voice feature check using a private headless Chromium profile and CDP input.
// usage: node tools/voice-check.mjs <port> <outJson>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PORT = process.argv[2] || "7787";
const OUT = process.argv[3] || "/tmp/voice-check.json";
const BASE = `http://127.0.0.1:${PORT}`;
const CDP = 9360 + Math.floor(Math.random() * 200);
const PROFILE = `/tmp/voice-prof-${Date.now()}-${process.pid}`;
const AUDIO = `/tmp/voice-tts-${process.pid}.mp3`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (name, pass, detail = "", skip = false) => {
  checks.push({ name, pass: !!pass, ...(skip ? { skip: true } : {}), detail: String(detail || "") });
  console.log(`${skip ? "SKIP" : pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
let browser;
let ws;
let seq = 0;
const pending = new Map();
const events = [];

async function save() {
  const summary = {
    passed: checks.filter((x) => x.pass && !x.skip).length,
    failed: checks.filter((x) => !x.pass && !x.skip).length,
    skipped: checks.filter((x) => x.skip).length,
  };
  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), port: Number(PORT), checks, summary }, null, 2));
}
function cleanup() {
  try { ws?.close(); } catch {}
  if (browser?.pid) {
    try { process.kill(-browser.pid, "SIGKILL"); } catch {}
    try { browser.kill("SIGKILL"); } catch {}
  }
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(AUDIO, { force: true }); } catch {}
}
process.on("exit", () => { cleanup(); try { saveSync(); } catch {} });
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { cleanup(); try { saveSync(); } catch {} process.exit(signal === "SIGINT" ? 130 : 143); });
function saveSync() {
  const summary = { passed: checks.filter((x) => x.pass && !x.skip).length, failed: checks.filter((x) => !x.pass && !x.skip).length, skipped: checks.filter((x) => x.skip).length };
  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), port: Number(PORT), checks, summary }, null, 2));
}
async function json(path, options) {
  const response = await fetch(`${BASE}${path}`, options);
  let body;
  try { body = await response.json(); } catch { body = null; }
  return { response, body };
}
async function connectCdp() {
  for (let i = 0; i < 70; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
      const page = targets.find((x) => x.type === "page");
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(150);
  }
  throw new Error("Chromium CDP did not start");
}
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
  pending.set(id, (m) => { clearTimeout(timer); m.error ? reject(new Error(m.error.message)) : resolve(m.result); });
  ws.send(JSON.stringify({ id, method, params }));
});
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || "Runtime.evaluate failed");
  return result.result?.value;
}
async function waitFor(expression, timeout = 7000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await evaluate(expression).catch(() => null);
    if (value) return value;
    await sleep(150);
  }
  return null;
}
async function click(selector) {
  const r = await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}); if(!e)return null; e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  if (!r) throw new Error(`missing click target ${selector}`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
    await send("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
  await sleep(160);
}
async function clickText(text, selector = "button") {
  const r = await evaluate(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>x.textContent.trim()===${JSON.stringify(text)}); if(!e)return null; e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  if (!r) throw new Error(`missing ${selector} with text ${text}`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
    await send("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
  await sleep(160);
}
async function type(text) { await send("Input.insertText", { text }); }
function keywords(text) {
  const expected = (process.env.VOICE_TEST_EXPECT || "quick brown fox jumps over the lazy dog voice input working").toLowerCase().match(/[a-z0-9]+/g) || [];
  const actual = String(text || "").toLowerCase();
  return expected.filter((word) => actual.includes(word));
}
function matchesKeywords(text) {
  const hits = keywords(text);
  return { pass: hits.length >= 3, hits };
}

async function main() {
  let config = null;
  try {
    const { response, body } = await json("/api/voice/config");
    config = body;
    const safeBody = JSON.stringify(body || {});
    check("GET /api/voice/config contract and no exposed key", response.status === 200 && body?.sttModel === "whisper-large-v3-turbo" && body?.ttsProvider === "edge-tts" && Array.isArray(body?.voices) && body.voices.length > 0 && Array.isArray(body?.rates) && body.rates.length > 0 && !/gsk_[A-Za-z0-9]/.test(safeBody) && !/(groq.?key|api.?key|secret)\s*[:=]\s*"?gsk_/i.test(safeBody), `HTTP ${response.status}; STT ${body?.sttModel}; TTS ${body?.ttsProvider}; voices ${body?.voices?.length || 0}; rates ${body?.rates?.length || 0}`);
  } catch (e) { check("GET /api/voice/config contract and no exposed key", false, e.message); }

  if (config) {
    try {
      const voice = config.voice || config.voices[0].id;
      const response = await fetch(`${BASE}/api/voice/tts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Voice output test from Bot Workstation.", voice, rate: "+0%" }) });
      const bytes = Buffer.from(await response.arrayBuffer());
      const mp3 = bytes.length > 2000 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
      if (bytes.length) fs.writeFileSync(AUDIO, bytes);
      check("POST /api/voice/tts returns plausible MP3", response.status === 200 && /audio\/mpeg/i.test(response.headers.get("content-type") || "") && mp3, `HTTP ${response.status}; ${response.headers.get("content-type")}; ${bytes.length} bytes; MP3 sync ${mp3}`);
    } catch (e) { check("POST /api/voice/tts returns plausible MP3", false, e.message); }
  } else check("POST /api/voice/tts returns plausible MP3", false, "config unavailable", true);

  let ffmpegWebm = null;
  if (process.env.VOICE_TEST_WAV && config?.hasGroqKey) {
    const ff = spawnSync("ffmpeg", ["-y", "-v", "error", "-i", process.env.VOICE_TEST_WAV, "-c:a", "libopus", "-f", "webm", "-"], { encoding: "buffer", maxBuffer: 20 * 1024 * 1024 });
    if (ff.status === 0 && ff.stdout?.length) ffmpegWebm = ff.stdout;
    if (ffmpegWebm) {
      try {
        const r = await fetch(`${BASE}/api/voice/transcribe`, { method: "POST", headers: { "content-type": "audio/webm;codecs=opus" }, body: ffmpegWebm });
        const j = await r.json().catch(() => null);
        const match = matchesKeywords(j?.text);
        check("POST /api/voice/transcribe recognizes expected speech", r.status === 200 && match.pass, `HTTP ${r.status}; matched ${match.hits.length} expected keywords: ${match.hits.join(", ")}; transcript ${String(j?.text || "").slice(0, 180)}`);
      } catch (e) { check("POST /api/voice/transcribe recognizes expected speech", false, e.message); }
    } else check("POST /api/voice/transcribe recognizes expected speech", false, `ffmpeg unavailable or conversion failed${ff.stderr ? `: ${String(ff.stderr).slice(0, 200)}` : ""}`, true);
  } else check("POST /api/voice/transcribe recognizes expected speech", false, "requires VOICE_TEST_WAV and configured Groq key", true);

  const wavArgs = process.env.VOICE_TEST_WAV ? [`--use-file-for-fake-audio-capture=${process.env.VOICE_TEST_WAV}`] : [];
  browser = spawn("chromium", ["--headless=new", "--disable-gpu", "--no-sandbox", `--remote-debugging-port=${CDP}`, `--user-data-dir=${PROFILE}`, "--window-size=1280,800", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", ...wavArgs, "about:blank"], { stdio: "ignore", detached: true });
  try {
    ws = new WebSocket(await connectCdp());
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    ws.onmessage = (event) => {
      let m; try { m = JSON.parse(event.data); } catch { return; }
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else events.push(m);
    };
    await send("Page.enable"); await send("Runtime.enable"); await send("Log.enable"); await send("Network.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const NativeWebSocket = window.WebSocket; window.__voiceTestSockets = []; window.WebSocket = class extends NativeWebSocket { constructor(...args) { super(...args); window.__voiceTestSockets.push(this); } }; })();` });
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await send("Page.navigate", { url: `${BASE}/` });
    const ready = await waitFor('document.readyState === "complete" && window.__appReady === true', 25000);
    check("App loads in isolated Chromium", !!ready, ready ? "window.__appReady true" : "app ready timeout");

    try {
      await click("#foot-menu-btn");
      await click('.side-link[data-open="settings"]');
      const voiceButton = await evaluate(`(()=>{const e=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='Voice'); if(!e)return null; const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      if (!voiceButton) throw new Error("settings Voice navigation button missing");
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: voiceButton.x, y: voiceButton.y, button: "left", clickCount: 1 });
      await sleep(300);
      const voicePanel = await evaluate(`(()=>{const t=document.body.innerText; const panel=[...document.querySelectorAll('*')].find(e=>e.children.length===0&&e.textContent.trim()==='Speech to text'); const key=document.querySelector('.voice-key-input'); return {text:t, speech:!!panel&&!!panel.getBoundingClientRect().width, controls:!!key&&key.type==='password'&&!!document.querySelector('.voice-save-key')&&!!document.querySelector('.voice-clear-key'), secretVisible:/gsk_[A-Za-z0-9]/.test(t)||(key?.value||'').startsWith('gsk_')};})()`);
      check("Voice settings show STT and Edge TTS sections without raw key", !!voicePanel?.speech && voicePanel.controls && /whisper-large-v3-turbo/i.test(voicePanel.text) && /Voice output/i.test(voicePanel.text) && /Edge TTS/i.test(voicePanel.text) && !voicePanel.secretVisible, `Speech to text ${voicePanel?.speech ? "visible" : "missing"}; model ${/whisper-large-v3-turbo/i.test(voicePanel?.text || "")}; Edge TTS ${/Edge TTS/i.test(voicePanel?.text || "")}; key controls ${!!voicePanel?.controls}; key visible ${!!voicePanel?.secretVisible}`);
      const configStatus = await evaluate(`document.body.innerText`);
      check("Groq key status is reported honestly", config?.hasGroqKey ? /configured/i.test(configStatus) : /no groq api key|not configured|add.*groq|missing/i.test(configStatus), config?.hasGroqKey ? "configured status expected" : "missing-key warning expected");

      async function switchByLabel(label, desired) {
        const selector = label === "Read replies aloud" ? ".voice-autospeak" : ".voice-autosend";
        const expr = `(()=>{const s=document.querySelector(${JSON.stringify(selector)}); if(!s)return null; const r=s.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2,checked:s.getAttribute('aria-checked')==='true'||s.checked===true||s.classList.contains('on')};})()`;
        let state = await evaluate(expr);
        if (!state) return false;
        if (state.checked !== desired) {
          await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: state.x, y: state.y });
          await send("Input.dispatchMouseEvent", { type: "mousePressed", x: state.x, y: state.y, button: "left", clickCount: 1 });
          await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: state.x, y: state.y, button: "left", clickCount: 1 });
          await sleep(250);
        }
        return true;
      }
      for (const [label, key] of [["Read replies aloud", "autoSpeak"], ["Send after dictation", "autoSend"]]) {
        const original = !!config?.[key];
        const toggled = await switchByLabel(label, !original);
        const actual = (await json("/api/voice/config")).body?.[key];
        check(`${label} switch updates config and restores original`, toggled && actual === !original, `observed ${actual}; original ${original}`);
        if (toggled) await switchByLabel(label, original);
        const restored = (await json("/api/voice/config")).body?.[key];
        if (restored !== original) check(`${label} restored`, false, `expected ${original}, got ${restored}`);
      }

      const originalVoice = config?.voice || config?.voices?.[0]?.id;
      const originalRate = config?.rate || "+0%";
      const selectInfo = await evaluate(`(()=>[...document.querySelectorAll('select')].map(s=>({name:s.getAttribute('aria-label')||s.previousElementSibling?.textContent||'',values:[...s.options].map(o=>o.value),value:s.value})))()`);
      const voiceSelect = await evaluate(`(()=>{const s=[...document.querySelectorAll('select')].find(x=>[...x.options].some(o=>o.value===${JSON.stringify(originalVoice)})); return s?{index:[...document.querySelectorAll('select')].indexOf(s),values:[...s.options].map(o=>o.value)}:null})()`);
      const rateSelect = await evaluate(`(()=>{const s=[...document.querySelectorAll('select')].find(x=>[...x.options].some(o=>o.value===${JSON.stringify(originalRate)})); return s?{index:[...document.querySelectorAll('select')].indexOf(s),values:[...s.options].map(o=>o.value)}:null})()`);
      async function choose(index, value) {
        if (index == null) return false;
        await evaluate(`(()=>{const s=document.querySelectorAll('select')[${index}]; s.value=${JSON.stringify(value)}; s.dispatchEvent(new Event('input',{bubbles:true})); s.dispatchEvent(new Event('change',{bubbles:true})); return true})()`);
        await sleep(250); return true;
      }
      let different = false;
      if (voiceSelect?.values.length > 1) {
        const other = voiceSelect.values.find((v) => v !== originalVoice);
        await choose(voiceSelect.index, other);
        let c = (await json("/api/voice/config")).body;
        const updatedVoice = c?.voice === other;
        await choose(voiceSelect.index, originalVoice);
        c = (await json("/api/voice/config")).body;
        different = updatedVoice && c?.voice === originalVoice;
      }
      if (rateSelect?.values.length > 1) {
        const other = rateSelect.values.find((v) => v !== originalRate);
        await choose(rateSelect.index, other);
        let c = (await json("/api/voice/config")).body;
        const updatedRate = c?.rate === other;
        await choose(rateSelect.index, originalRate);
        c = (await json("/api/voice/config")).body;
        different = different || (updatedRate && c?.rate === originalRate);
      }
      check("Voice and rate selects persist changes and restore defaults", different, `voice options ${voiceSelect?.values.length || 0}; rate options ${rateSelect?.values.length || 0}; selects ${JSON.stringify(selectInfo)}`);

      await clickText("Test voice");
      const testVoice = await waitFor(`(()=>{const s=document.querySelector('.voice-test-status'); return s && s.textContent.trim()==='Sample played.' ? s.textContent.trim() : null})()`, 20000);
      const testBtn = await evaluate(`(()=>{const b=document.querySelector('.voice-test'); return b ? {text:b.textContent.trim(),disabled:b.disabled} : null})()`);
      check("Test voice plays a sample to completion", testVoice === "Sample played." && testBtn && !testBtn.disabled, `status ${testVoice || "not played"}; button ${JSON.stringify(testBtn)}`);
      await click(".set-close");
    } catch (e) { check("Voice settings interaction", false, e.message); }

    async function reloadReady() {
      await send("Page.reload", { ignoreCache: true });
      return await waitFor('document.readyState === "complete" && window.__appReady === true', 25000);
    }
    async function postVoiceConfig(patch) {
      await fetch(`${BASE}/api/voice/config`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) });
    }

    // Exercise automatic speech for a new assistant message delivered over the live socket.
    if (config) {
      const originalAutoSpeak = !!config.autoSpeak;
      try {
        await postVoiceConfig({ autoSpeak: true });
        if (!(await reloadReady())) throw new Error("app ready timeout after enabling autoSpeak");
        await click("#input"); // real user gesture, as in normal app use
        const activeBot = await evaluate(`document.querySelector('.bot-row.active')?.dataset.bot || null`);
        if (!activeBot) throw new Error("no active bot in isolated page");
        const injected = await evaluate(`(()=>{const list=window.__voiceTestSockets||[]; const s=[...list].reverse().find(x=>x.readyState===1); if(!s)return 'no open socket'; s.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({kind:'bot-event',botId:${JSON.stringify(activeBot)},type:'message',message:{id:'m_voice_autospeak_${Date.now()}',role:'assistant',text:'Auto speak is working.'}})})); return 'sent';})()`);
        const started = await waitFor("document.querySelector('.msg-speak.playing')", 10000);
        const shown = await waitFor(`document.body.innerText.includes('Auto speak is working.')`, 3000);
        const b = await evaluate(`(()=>{const e=document.querySelector('.msg-speak.playing');if(!e)return null;const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
        if (b) for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: b.x, y: b.y, button: "left", clickCount: 1 });
        const stopped = await waitFor("!document.querySelector('.msg-speak.playing')", 4000);
        check("Read replies aloud speaks a new assistant message", injected === "sent" && !!started && !!shown && !!stopped, `socket ${injected}; playing ${!!started}; message ${!!shown}; stopped ${!!stopped}`);
      } catch (e) {
        check("Read replies aloud speaks a new assistant message", false, e.message);
      } finally {
        await postVoiceConfig({ autoSpeak: originalAutoSpeak }).catch(() => {});
        await reloadReady().catch(() => {});
      }
    } else check("Read replies aloud speaks a new assistant message", false, "config unavailable", true);

    // Exercise reply speech using the app's debug seed helper and actual CDP clicks.
    try {
      await evaluate("window.__demoAsk?.()"); await sleep(350);
      const speakButton = await evaluate(`(()=>{const e=document.querySelector('.msg-speak'); if(!e)return null; const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      if (!speakButton) throw new Error("assistant .msg-speak button missing after __demoAsk");
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: speakButton.x, y: speakButton.y, button: "left", clickCount: 1 });
      const started = await waitFor("document.querySelector('.msg-speak.playing')", 5000);
      const playingCount = await evaluate("document.querySelectorAll('.msg-speak.playing').length");
      const b = await evaluate(`(()=>{const e=document.querySelector('.msg-speak.playing');if(!e)return null;const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      if (b) for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: b.x, y: b.y, button: "left", clickCount: 1 });
      const stopped = await waitFor("!document.querySelector('.msg-speak.playing')", 4000);
      check("Assistant speech starts and second click stops playback", !!started && playingCount > 0 && !!stopped, `playing count ${playingCount}; stopped ${!!stopped}`);
    } catch (e) { check("Assistant speech starts and second click stops playback", false, e.message); }

    if (process.env.VOICE_TEST_WAV && config?.hasGroqKey) {
      const expected = process.env.VOICE_TEST_EXPECT || "quick brown fox jumps over the lazy dog voice input working";
      const originalAutoSend = !!config.autoSend;
      try {
        await postVoiceConfig({ autoSend: false });
        if (!(await reloadReady())) throw new Error("app ready timeout after disabling autoSend");
        const beforeOff = await evaluate("document.querySelectorAll('.block.me .bubble').length");
        await click("#btn-mic");
        const recording = await waitFor("document.querySelector('#btn-mic.recording')", 3000);
        await sleep(2800);
        await click("#btn-mic");
        const transcript = await waitFor(`(()=>{const value=document.querySelector('#input')?.value||''; const count=document.querySelectorAll('.block.me .bubble').length; return ${JSON.stringify(expected)}.split(/\\s+/).filter(w=>w.length>2&&value.toLowerCase().includes(w.toLowerCase())).length>=3?{value,count}:null})()`, 20000);
        const found = matchesKeywords(transcript?.value || "");
        check("Mic click records and transcribes expected speech", !!recording && !!transcript && found.pass, `recording ${!!recording}; matched ${found.hits.length} expected keywords: ${found.hits.join(", ")}`);
        const value = transcript?.value || "";
        const unchanged = transcript && transcript.count === beforeOff;
        check("Dictation is inserted before send when autoSend is off", !!value && found.pass && !!unchanged, `input contains ${value.length} chars; bubbles ${transcript?.count ?? "?"} (before ${beforeOff})`);
        if (value) {
          await click("#btn-send");
          const sent = await waitFor(`(()=>{const b=[...document.querySelectorAll('.block.me .bubble')]; if(b.length<=${beforeOff})return null; return b[b.length-1].textContent||null})()`, 5000);
          check("Send button sends the dictated transcript", !!sent && matchesKeywords(sent).pass, String(sent || "no new user bubble").slice(-180));
        }
        await postVoiceConfig({ autoSend: true });
        if (!(await reloadReady())) throw new Error("app ready timeout after enabling autoSend");
        const beforeOn = await evaluate("document.querySelectorAll('.block.me .bubble').length");
        await click("#btn-mic");
        const recording2 = await waitFor("document.querySelector('#btn-mic.recording')", 3000);
        await sleep(2800);
        await click("#btn-mic");
        const autoSent = await waitFor(`(()=>{const b=[...document.querySelectorAll('.block.me .bubble')]; if(b.length<=${beforeOn})return null; const t=b[b.length-1].textContent||''; return ${JSON.stringify(expected)}.split(/\\s+/).filter(w=>w.length>2&&t.toLowerCase().includes(w.toLowerCase())).length>=3?{text:t,count:b.length}:null})()`, 20000);
        check("autoSend submits the dictated transcript", !!recording2 && !!autoSent && matchesKeywords(autoSent.text).pass, `recording ${!!recording2}; bubbles ${autoSent?.count ?? "?"} (before ${beforeOn}); ${String(autoSent?.text || "no new matching user bubble").slice(-180)}`);
      } catch (e) {
        check("Mic click records and transcribes expected speech", false, e.message);
      } finally {
        await postVoiceConfig({ autoSend: originalAutoSend }).catch(() => {});
        await reloadReady().catch(() => {});
      }
    } else check("Mic recording and transcription UI flow", false, "requires VOICE_TEST_WAV and configured Groq key", true);
  } catch (e) {
    check("Isolated Chromium GUI flow", false, e.stack || e.message);
  }

  const exceptions = events.filter((e) => e.method === "Runtime.exceptionThrown").map((e) => e.params?.exceptionDetails?.text || "exception");
  const consoleErrors = events.filter((e) => e.method === "Runtime.consoleAPICalled" && e.params?.type === "error").map((e) => (e.params.args || []).map((a) => a.value || a.description).join(" "));
  const logErrors = events.filter((e) => e.method === "Log.entryAdded" && e.params?.entry?.level === "error").map((e) => e.params.entry.text);
  check("No uncaught JS exceptions or console errors", exceptions.length === 0 && consoleErrors.length === 0 && logErrors.length === 0, JSON.stringify({ exceptions, consoleErrors, logErrors }));
}

try {
  await main();
} catch (error) {
  check("Harness completed", false, error.stack || error.message);
} finally {
  cleanup();
  await save();
}
process.exit(checks.some((x) => !x.pass && !x.skip) ? 1 : 0);
