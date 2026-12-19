#!/usr/bin/env node
// Phase 4 acceptance: DeepAI, Capy, Freebuff and FreeAI(disabled) as native drivers,
// plus a complete council (prompt hygiene, unavailable seats, live round).
// Every model reply below is a real one; FreeAI is checked to refuse honestly.
// Usage: node tools/phase4-check.mjs [appPort] [outJson]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = process.argv[2] || "7787";
const OUT = process.argv[3] || "/tmp/phase4-check.json";
const BASE = `http://127.0.0.1:${PORT}`;
const CAPY_SESS_FILE = path.join(os.homedir(), ".local/share/t3-adapters/.capy-sessions.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, pass, detail = "") => {
  results.push({ name, pass: !!pass, detail: String(detail).slice(0, 900) });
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
  try {
    data = JSON.parse(text);
  } catch {
    data = { text };
  }
  if (!r.ok) throw new Error(`${p} ${r.status}: ${text.slice(0, 200)}`);
  return data;
}
const token = () => `m_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
const cleanup = { bots: [], dirs: [], capySids: [] };

function removeCapySessions(sids) {
  if (!sids.length) return;
  try {
    const data = JSON.parse(fs.readFileSync(CAPY_SESS_FILE, "utf8"));
    let changed = false;
    for (const sid of sids) {
      if (Object.prototype.hasOwnProperty.call(data, sid)) {
        delete data[sid];
        changed = true;
      }
    }
    if (!changed) return;
    const tmp = `${CAPY_SESS_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, CAPY_SESS_FILE);
    fs.chmodSync(CAPY_SESS_FILE, 0o600);
  } catch {}
}

try {
  // 1. Native drivers registered; FreeAI exposed but disabled; legacy adapter kept for old bots.
  let catalog = null;
  {
    const d = await api("/api/drivers");
    catalog = d.drivers || [];
    const byId = Object.fromEntries(catalog.map((x) => [x.id, x]));
    const native = ["deepai", "capy", "freebuff", "freeai"];
    const ok =
      native.every((id) => byId[id] && byId[id].kind === "adapter") &&
      /WebSocket RPC/.test(byId.deepai?.description || "") &&
      /HTTP API/.test(byId.capy?.description || "") &&
      /PTY/.test(byId.freebuff?.description || "") &&
      byId.freeai?.disabled === true &&
      d.adapters?.freeai?.disabled === true &&
      !!byId["t3-adapter"];
    check(
      "driver catalog exposes native DeepAI/Capy/Freebuff + FreeAI(disabled)",
      ok,
      `ids=${catalog.map((x) => x.id).join(",")} freeai.disabled=${byId.freeai?.disabled} adapters.freeai.disabled=${d.adapters?.freeai?.disabled}`
    );
  }

  // 2. Native driver modules stay dependency-free (Node builtins + local imports only).
  {
    const files = ["deepai", "capy", "freebuff", "freeai"].map((n) => path.join(ROOT, "core/drivers", `${n}.mjs`));
    const bad = [];
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8");
      for (const m of src.matchAll(/from\s+["']([^"']+)["']/g)) {
        const spec = m[1];
        if (!spec.startsWith("node:") && !spec.startsWith("./") && !spec.startsWith("../")) bad.push(`${path.basename(f)}:${spec}`);
      }
    }
    check("native Phase 4 drivers use Node builtins only (no dependencies)", bad.length === 0, bad.join(",") || "builtins+relative only");
  }

  // 3-4. FreeAI exposed but disabled: models listed, send refused, no faked assistant reply.
  {
    const created = await api("/api/bots", {
      method: "POST",
      body: { name: `Phase4 FreeAI ${token()}`, type: "freeai", model: "auto/coding:free" },
    });
    const bot = created.bot;
    cleanup.bots.push(bot.id);
    const models = await api(`/api/bots/${bot.id}/models`);
    const list = models.models || [];
    check(
      "FreeAI is exposed but disabled (model list present, sends refused honestly)",
      list.length === 4 &&
        list.some((m) => m.id === "auto/coding:free") &&
        list.some((m) => m.id === "cheaperinference/muse-ember-1.1"),
      `models=${list.map((m) => m.id).join(",")}`
    );
    const r = await api(`/api/bots/${bot.id}/test`, { method: "POST", body: { prompt: "Reply with exactly: FAI4OK" }, timeoutMs: 30000 });
    let fakeAssistant = false;
    for (const c of (await api(`/api/bots/${bot.id}/conversations`)).conversations || []) {
      const msgs = await api(`/api/bots/${bot.id}/conversation/${c.id}`);
      if ((msgs.messages || []).some((m) => m.role === "assistant")) fakeAssistant = true;
    }
    check(
      "FreeAI refuses sends with 'disabled' and never fabricates an assistant reply",
      r.ok === false && /disabled/i.test(r.error || "") && r.reply === "" && !fakeAssistant,
      `ok=${r.ok} error=${JSON.stringify(r.error)} reply=${JSON.stringify(r.reply)} fakeAssistant=${fakeAssistant}`
    );
  }

  // 5. Freebuff model surface + setModel validation (direct driver instance, no model call).
  {
    const mod = await import(pathToFileURL(path.join(ROOT, "core/drivers/freebuff.mjs")).href);
    const inst = mod.create({
      bot: { id: "phase4-freebuff-model-check", model: "beam" },
      paths: { workspace: os.tmpdir() },
      emit: () => {},
      log: () => {},
    });
    const models = await inst.listModels();
    const ids = models.map((m) => m.id);
    const setGood = await inst.setModel("deepseek-v4.1-flash-slow");
    const setBad = await inst.setModel("paid-model");
    const intr = await inst.introspect();
    inst.dispose();
    check(
      "Freebuff exposes its 6 real models and rejects unknown model switches",
      ids.length === 6 &&
        ["deepseek-v4.1-flash-fast", "deepseek-v4.1-flash-slow", "beam", "nemotron", "glyph", "solar"].every((x) => ids.includes(x)) &&
        setGood.ok === true && setGood.model === "deepseek-v4.1-flash-slow" &&
        setBad.ok === false && intr.model === "deepseek-v4.1-flash-slow",
      `models=${ids.join(",")} setGood=${JSON.stringify(setGood)} setBad=${JSON.stringify(setBad)}`
    );
  }

  // 6-7. Freebuff live through the real `freebuff` TUI in a PTY.
  {
    const created = await api("/api/bots", {
      method: "POST",
      body: { name: `Phase4 Freebuff ${token()}`, type: "freebuff", model: "deepseek-v4.1-flash-fast" },
    });
    const bot = created.bot;
    cleanup.bots.push(bot.id);
    const r = await api(`/api/bots/${bot.id}/test`, {
      method: "POST",
      body: { prompt: "Reply with exactly: FB4OK" },
      timeoutMs: 240000,
    });
    check(
      "Freebuff live prompt/reply through the real PTY TUI",
      r.ok === true && /FB4OK/.test(r.reply || "") && r.ms > 0,
      `ok=${r.ok} ms=${r.ms} reply=${JSON.stringify((r.reply || "").slice(0, 400))} error=${r.error}`
    );
    const convs = await api(`/api/bots/${bot.id}/conversations`);
    const lastConv = convs.conversations?.[0];
    const msgs = lastConv ? await api(`/api/bots/${bot.id}/conversation/${lastConv.id}`) : { messages: [] };
    const persisted = (msgs.messages || []).some((m) => m.role === "assistant" && /FB4OK/.test(m.text || ""));
    check(
      "Freebuff conversation persisted (assistant transcript contains the live reply)",
      persisted,
      `conversation=${lastConv?.id} messages=${(msgs.messages || []).length}`
    );
  }

  // 8-10. Capy: Particle-1 only, billable models blocked, live API reply, session map.
  {
    const created = await api("/api/bots", {
      method: "POST",
      body: { name: `Phase4 Capy ${token()}`, type: "capy", model: "particle/particle-1" },
    });
    const bot = created.bot;
    cleanup.bots.push(bot.id);
    cleanup.capySids.push(bot.id);
    const models = await api(`/api/bots/${bot.id}/models`);
    const ids = (models.models || []).map((m) => m.id);
    check(
      "Capy exposes Particle-1 only (no billable DeepSeek/GLM models)",
      ids.length === 1 && ids[0] === "particle/particle-1",
      `models=${ids.join(",")}`
    );

    // Switch the bot to a billable Capy model and verify the driver refuses before any HTTP call.
    await api(`/api/bots/${bot.id}`, { method: "PATCH", body: { model: "deepseek-v4.1-flash-slow" } });
    const blocked = await api(`/api/bots/${bot.id}/test`, {
      method: "POST",
      body: { prompt: "Reply with exactly: SHOULD_NOT_RUN" },
      timeoutMs: 30000,
    });
    await api(`/api/bots/${bot.id}`, { method: "PATCH", body: { model: "particle/particle-1" } });
    check(
      "Capy blocks billable model ids before calling the API (no faked reply)",
      blocked.ok === false && /Particle-1 only/i.test(blocked.error || "") && blocked.reply === "",
      `ok=${blocked.ok} error=${JSON.stringify(blocked.error)} reply=${JSON.stringify(blocked.reply)}`
    );

    const r = await api(`/api/bots/${bot.id}/test`, {
      method: "POST",
      body: { prompt: "Reply with exactly: CAPY4OK" },
      timeoutMs: 180000,
    });
    check(
      "Capy live prompt/reply through the native HTTP API",
      r.ok === true && /CAPY4OK/.test(r.reply || "") && r.ms > 0,
      `ok=${r.ok} ms=${r.ms} reply=${JSON.stringify((r.reply || "").slice(0, 200))} error=${r.error}`
    );

    let stored = null;
    try {
      stored = JSON.parse(fs.readFileSync(CAPY_SESS_FILE, "utf8"))[bot.id] || null;
    } catch {}
    const mode = (() => {
      try {
        return fs.statSync(CAPY_SESS_FILE).mode & 0o777;
      } catch {
        return 0;
      }
    })();
    const capyMod = await import(pathToFileURL(path.join(ROOT, "core/drivers/capy.mjs")).href);
    const probe = capyMod.create({
      bot: { id: bot.id, model: "particle/particle-1" },
      paths: { workspace: path.join(ROOT, "data/bots", bot.id, "workspace") },
      emit: () => {},
      log: () => {},
    });
    const listed = await probe.listSessions();
    const resumed = await probe.resumeSession(bot.id);
    probe.dispose();
    const row = listed.find((x) => x.sessionId === bot.id);
    check(
      "Capy session map persisted (0600, threadId/model/cwd) and list/resume wired",
      !!stored?.threadId && stored.model === "particle/particle-1" && /workspace$/.test(stored.cwd || "") &&
        mode === 0o600 && !!row && /^Capy thread /.test(row.title || "") && resumed.ok === true && resumed.model === "particle/particle-1",
      `stored=${JSON.stringify(stored)} mode=${mode.toString(8)} listed=${JSON.stringify(row)} resumed=${JSON.stringify(resumed)}`
    );
  }

  // 11-12. DeepAI: model catalog from local RPC + live WebSocket prompt/reply.
  {
    const created = await api("/api/bots", {
      method: "POST",
      body: { name: `Phase4 DeepAI ${token()}`, type: "deepai", model: "deepai/glm-5.3-flash" },
    });
    const bot = created.bot;
    cleanup.bots.push(bot.id);
    const models = await api(`/api/bots/${bot.id}/models`, { timeoutMs: 40000 });
    const list = models.models || [];
    check(
      "DeepAI model catalog read from the local WebSocket RPC (default present)",
      list.length >= 2 && list.some((m) => m.id === "deepai/gpt-6.3-astra"),
      `models=${list.length} sample=${list.slice(0, 5).map((m) => m.id).join(",")}`
    );
    const r = await api(`/api/bots/${bot.id}/test`, {
      method: "POST",
      body: { prompt: "Reply with exactly: DEEP4OK" },
      timeoutMs: 180000,
    });
    check(
      "DeepAI live prompt/reply through the native WebSocket RPC (free model)",
      r.ok === true && /DEEP4OK/.test(r.reply || "") && r.ms > 0,
      `ok=${r.ok} ms=${r.ms} reply=${JSON.stringify((r.reply || "").slice(0, 200))} error=${r.error}`
    );
  }

  // 13-14. Council hygiene: deterministic prompt audit (stubbed transport + fake jester pi)
  // proves no target/round/loop/jester leak, unavailable seats become no-score, jester unscored.
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "phase4-council-"));
    cleanup.dirs.push(tmp);
    const home = path.join(tmp, "home");
    const data = path.join(tmp, "data");
    const fakebin = path.join(home, "fakebin");
    fs.mkdirSync(fakebin, { recursive: true });
    fs.mkdirSync(data, { recursive: true });
    const fakePi = path.join(fakebin, "pi");
    fs.writeFileSync(
      fakePi,
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$HOME/jester-args.txt"\necho "Hallucinated finding. Score 8/10"\n',
      { mode: 0o755 }
    );
    const modUrl = pathToFileURL(path.join(ROOT, "core/skills/council/index.mjs")).href;
    const child = `
      const mod = await import(${JSON.stringify(modUrl)});
      const prompts = [], msgs = {};
      globalThis.__botwsBroadcast = () => {};
      globalThis.__botwsSendToBot = async (id, text, extra = {}) => {
        prompts.push({ id, text, conv: extra.conversationId });
        if (id === "worker") {
          msgs.worker = [...(msgs.worker || []), { role: "assistant", conversationId: extra.conversationId, text: "WORK4" }];
          return { ok: true, conversationId: extra.conversationId };
        }
        if (id === "seat1") {
          msgs.seat1 = [...(msgs.seat1 || []), { role: "assistant", conversationId: extra.conversationId, text: "Looks right. Score 10/10" }];
          return { ok: true, conversationId: extra.conversationId };
        }
        if (id === "seat2") return { ok: false, error: "seat offline" };
        return { ok: false, error: "unexpected " + id };
      };
      globalThis.__botwsMessages = (id) => msgs[id] || [];
      const result = await mod.runCouncil({
        worker: "worker", seats: ["seat1", "seat2"], instruction: "Do the task",
        target: 9.5, maxRounds: 1, jester: true, haleySeat: false,
      });
      console.log(JSON.stringify({ result, prompts }));
    `;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", child], {
      env: { ...process.env, BOTWS_DATA: data, HOME: home, PATH: `${fakebin}:${process.env.PATH || ""}` },
      encoding: "utf8",
      timeout: 20000,
    });
    let audit = null;
    try {
      audit = JSON.parse((run.stdout || "").trim().split("\n").pop());
    } catch {}
    const prompts = audit?.prompts || [];
    const seatPrompts = prompts.filter((p) => String(p.id).startsWith("seat"));
    const jesterArgs = (() => {
      try {
        return fs.readFileSync(path.join(home, "jester-args.txt"), "utf8");
      } catch {
        return "";
      }
    })();
    const jesterLog = (() => {
      try {
        return fs.readFileSync(path.join(home, ".agents/jester.md"), "utf8");
      } catch {
        return "";
      }
    })();
    const leakRe = /9\.5|round\s*(?:number\s*)?\d|retry loop|prior score|jester|grading[^.]*target/i;
    const allPrompts = [...prompts.map((p) => p.text), jesterArgs];
    const leaked = allPrompts.filter((t) => leakRe.test(String(t)));
    const seatsClean =
      seatPrompts.length === 2 &&
      seatPrompts.every((p) => /read-only/i.test(p.text) && /Do not create, modify, or delete files/i.test(p.text) && /Score X\/10/.test(p.text)) &&
      !/Jester says/i.test(jesterArgs) &&
      /Review the following work product, read-only/i.test(jesterArgs) &&
      /Do not create, modify, or delete files/i.test(jesterArgs);
    check(
      "council prompts never leak target/round/loop/jester (seats and jester audited)",
      run.status === 0 && !!audit && seatsClean && leaked.length === 0,
      `status=${run.status} seatPrompts=${seatPrompts.length} leaked=${leaked.length} jesterPromptLogged=${!!jesterArgs} stderr=${(run.stderr || "").slice(0, 200)}`
    );
    const scores = audit?.result?.rounds?.[0]?.scores || [];
    const seat1 = scores.find((s) => s.seat === "seat1");
    const seat2 = scores.find((s) => s.seat === "seat2");
    const onlyRealScored = scores.length === 2 && seat1?.score === 10 && seat2?.score === null && !scores.some((s) => /jester/i.test(s.seat || s.name || ""));
    check(
      "council reports unavailable seat as no-score and keeps the jester unscored",
      audit?.result?.ok === true && audit.result.passed === true && onlyRealScored && /jester is never scored/.test(jesterLog),
      `rounds=${JSON.stringify(audit?.result?.rounds)} jesterLogged=${!!jesterLog} error=${(run.stderr || "").slice(0, 160)}`
    );
  }

  // 15. Council live through POST /api/council with two real bot seats (worker revises, seat scores).
  {
    const model = "tokenrouter/deepseek/deepseek-v4.1-flash-1214-free";
    const worker = (await api("/api/bots", { method: "POST", body: { name: `Phase4 Worker ${token()}`, type: "api-pi", lane: "tokenrouter", model } })).bot;
    const seat = (await api("/api/bots", { method: "POST", body: { name: `Phase4 Seat ${token()}`, type: "api-pi", lane: "tokenrouter", model } })).bot;
    cleanup.bots.push(worker.id, seat.id);
    const post = await api("/api/council", {
      method: "POST",
      body: {
        worker: worker.id,
        seats: [seat.id],
        instruction: "Reply with exactly the word COUNCIL4 and nothing else.",
        target: 0,
        maxRounds: 1,
        jester: false,
        haleySeat: false,
      },
      timeoutMs: 30000,
    });
    const t0 = Date.now();
    let st = null;
    while (Date.now() - t0 < 150000) {
      st = await api("/api/council/state");
      if (!st.running && st.finishedAt && (st.rounds || []).length) break;
      await sleep(1500);
    }
    const round = st?.rounds?.[0];
    const seatScore = round?.scores?.find((s) => s.seat === seat.name);
    const phases = (st?.log || []).map((l) => l.phase);
    const ok =
      post.started === true &&
      st?.running === false &&
      st?.passed === true &&
      (st?.rounds || []).length === 1 &&
      typeof seatScore?.score === "number" &&
      phases.includes("start") && phases.includes("work") && phases.includes("round") && phases.includes("done");
    check(
      "council live run through /api/council (worker work -> seat score -> passed/done)",
      ok,
      `started=${post.started} running=${st?.running} passed=${st?.passed} rounds=${JSON.stringify(st?.rounds)} phases=${phases.join("/")} ms=${Date.now() - t0}`
    );
  }
} catch (e) {
  check("phase4 suite completed without throwing", false, e?.stack || String(e));
} finally {
  for (const id of cleanup.bots) {
    await api(`/api/bots/${id}`, { method: "DELETE", body: { keepFiles: false } }).catch(() => {});
    try {
      fs.rmSync(path.join(ROOT, "data/bots", id), { recursive: true, force: true });
    } catch {}
  }
  removeCapySessions(cleanup.capySids);
  for (const d of cleanup.dirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}
const pass = results.filter((r) => r.pass).length;
const summary = { at: new Date().toISOString(), port: PORT, pass, fail: results.length - pass, total: results.length, results };
fs.writeFileSync(OUT, JSON.stringify(summary, null, 2));
console.log(`\nPHASE4 ${pass}/${results.length} pass → ${OUT}`);
process.exit(pass === results.length ? 0 : 1);
