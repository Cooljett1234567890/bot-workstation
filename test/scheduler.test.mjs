import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseCron, validateCron, cronMatches, nextCronRun, describeSchedule, createScheduler,
} from "../core/scheduler.mjs";

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "botws-rt-")); }
function mk(opts = {}) {
  const dir = tmp();
  return createScheduler({
    file: path.join(dir, "routines.json"),
    historyDir: path.join(dir, "history"),
    ...opts,
  });
}
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 300) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await wait(5);
  }
  return false;
}

test("cron parsing and validation", () => {
  assert.throws(() => validateCron("* * * *"), /5 fields/);
  assert.throws(() => validateCron("0 0 0 * * *"), /5 fields/);
  assert.throws(() => validateCron("60 * * * *"), /range/);
  assert.throws(() => validateCron("*/0 * * * *"), /step/);
  const p = parseCron("*/15 8-10 * * 1-5");
  assert.deepEqual([...p.fields.minute].sort((a, b) => a - b), [0, 15, 30, 45]);
  assert.deepEqual([...p.fields.hour], [8, 9, 10]);
  assert.ok(cronMatches(new Date(2026, 11, 18, 8, 30), p)); // Friday
  assert.ok(!cronMatches(new Date(2026, 11, 18, 8, 31), p));
  assert.ok(cronMatches(new Date(2026, 11, 20, 9, 0), parseCron("0 9 * * 7"))); // Sunday as 7
});

test("nextCronRun and describeSchedule", () => {
  const after = new Date(2026, 11, 19, 8, 30, 25);
  const next = nextCronRun("*/5 * * * *", after);
  assert.equal(next.getMinutes(), 35);
  assert.equal(next.getSeconds(), 0);
  const wk = nextCronRun("0 8 * * 1-5", new Date(2026, 11, 19, 9, 0)); // Sat Dec 19 2026 -> Mon
  assert.equal(wk.getDay(), 1);
  assert.equal(wk.getHours(), 8);
  assert.equal(wk.getMinutes(), 0);
  assert.equal(parseCron("0 8 * * 1-5").expr, "0 8 * * 1-5");
  assert.equal(describeSchedule({ type: "every", minutes: 5 }), "every 5 minutes");
  assert.equal(describeSchedule({ type: "cron", expr: "0 8 * * 1-5" }), "every weekday at 08:00");
  assert.equal(describeSchedule({ type: "cron", expr: "30 14 * * *" }), "every day at 14:30");
  assert.equal(describeSchedule({ type: "cron", expr: "*/15 * * * *" }), "every 15 minutes");
});

test("CRUD persistence and deterministic delivery id", async () => {
  const dir = tmp();
  let clock = new Date(2026, 11, 19, 12, 0, 30).getTime();
  const calls = [];
  const s = createScheduler({
    file: path.join(dir, "routines.json"),
    historyDir: path.join(dir, "history"),
    now: () => clock,
    runRoutine: async (r, meta) => { calls.push(meta); return { ok: true, summary: "ROUTINE-OK" }; },
  });
  const r = s.create({ botId: "bot_1", name: "Hello", prompt: "reply ROUTINE-OK", schedule: { type: "every", minutes: 1 } });
  assert.ok(r.id.startsWith("rt_"));
  assert.equal(r.nextRunAt, new Date(2026, 11, 19, 12, 1, 0).toISOString());
  assert.equal(fs.statSync(path.join(dir, "routines.json")).mode & 0o777, 0o600);
  const s2 = createScheduler({ file: path.join(dir, "routines.json"), historyDir: path.join(dir, "history"), now: () => clock, runRoutine: async () => ({ ok: true }) });
  assert.equal(s2.list().length, 1);
  assert.equal(s2.get(r.id).name, "Hello");
  s.update(r.id, { name: "Renamed" });
  assert.equal(s.get(r.id).name, "Renamed");
  clock = new Date(2026, 11, 19, 12, 1, 0).getTime();
  await s.tick(new Date(clock));
  assert.ok(await waitFor(() => calls.length === 1));
  assert.equal(calls[0].deliveryId, "rt_" + r.id + "_" + new Date(2026, 11, 19, 12, 1, 0).toISOString().replace(/[^A-Za-z0-9]/g, ""));
  assert.ok(await waitFor(() => { try { return s.history(r.id).some((e) => e.event === "finish" && e.status === "ok"); } catch { return false; } }));
  assert.equal(s.get(r.id).lastStatus, "ok");
  s.remove(r.id);
  assert.equal(s.list().length, 0);
});

test("disable stops firing; missed run_once fires once then next future; missed skip does not run", async () => {
  const dir = tmp();
  const clockRef = { t: new Date(2026, 11, 19, 12, 0, 30).getTime() };
  const calls = [];
  const mkS = (clockVal) => createScheduler({
    file: path.join(dir, "routines.json"),
    historyDir: path.join(dir, "history"),
    now: () => (clockRef.t = clockVal ?? clockRef.t),
    runRoutine: async (r, meta) => { calls.push([r.name, meta.trigger]); return { ok: true, summary: "ok" }; },
  });
  let s = mkS();
  const r = s.create({ botId: "b", name: "once", prompt: "x", schedule: { type: "every", minutes: 1 }, missed: "run_once" });
  s.update(r.id, { enabled: false });
  assert.equal(s.get(r.id).nextRunAt, null);
  await s.tick(new Date(2026, 11, 19, 12, 5, 0));
  await wait(20);
  assert.equal(calls.length, 0);
  s.update(r.id, { enabled: true });
  // Simulate downtime: next run is 12:06 (since clock 12:00:30 update? next computed around now clockRef 12:05 => 12:06)
  const due = s.get(r.id).nextRunAt;
  s = mkS(new Date(2026, 11, 19, 12, 30, 0).getTime());
  s.start();
  assert.ok(await waitFor(() => calls.length === 1));
  assert.equal(calls[0][1], "missed");
  await waitFor(() => { const rr = s.get(r.id); return rr.lastStatus === "ok"; });
  assert.ok(Date.parse(s.get(r.id).nextRunAt) > new Date(2026, 11, 19, 12, 30, 0).getTime());
  assert.ok(due);
  s.stop();

  // missed skip
  const dir2 = tmp();
  const calls2 = [];
  let s3 = createScheduler({
    file: path.join(dir2, "routines.json"), historyDir: path.join(dir2, "history"),
    now: () => new Date(2026, 11, 19, 12, 0, 30).getTime(),
    runRoutine: async () => { calls2.push(1); return { ok: true }; },
  });
  const r2 = s3.create({ botId: "b", name: "skipme", prompt: "x", schedule: { type: "every", minutes: 1 }, missed: "skip" });
  assert.ok(r2.id);
  s3.stop();
  s3 = createScheduler({
    file: path.join(dir2, "routines.json"), historyDir: path.join(dir2, "history"),
    now: () => new Date(2026, 11, 19, 12, 30, 0).getTime(),
    runRoutine: async () => { calls2.push(1); return { ok: true }; },
  });
  s3.start();
  await wait(30);
  assert.equal(calls2.length, 0);
  assert.equal(s3.history(r2.id).some((e) => e.reason === "missed"), true);
  s3.stop();
});

test("overlap skip vs queue and timeout", async () => {
  const dir = tmp();
  let resolveFirst;
  const started = [];
  let clock = new Date(2026, 11, 19, 12, 0, 30).getTime();
  const s = createScheduler({
    file: path.join(dir, "routines.json"), historyDir: path.join(dir, "history"),
    now: () => clock,
    runRoutine: (r) => {
      started.push(r.id);
      if (started.length === 1) return new Promise((res) => { resolveFirst = res; });
      return new Promise((res) => setTimeout(() => res({ ok: true, summary: "second" }), 5));
    },
  });
  const r = s.create({ botId: "b", name: "slow", prompt: "x", schedule: { type: "every", minutes: 1 }, overlap: "skip" });
  clock = new Date(2026, 11, 19, 12, 1, 0).getTime();
  await s.tick(new Date(clock));
  assert.ok(await waitFor(() => started.length === 1));
  clock = new Date(2026, 11, 19, 12, 2, 0).getTime();
  await s.tick(new Date(clock));
  await wait(20);
  assert.equal(started.length, 1);
  assert.ok(s.history(r.id).some((e) => e.event === "skipped" && e.reason === "overlap"));
  resolveFirst({ ok: true, summary: "first" });
  await waitFor(() => s.get(r.id).lastStatus === "ok");

  // queue overlap on another routine
  const qStart = [];
  let qResolve;
  let c2 = new Date(2026, 11, 19, 13, 0, 30).getTime();
  const s2 = createScheduler({
    file: path.join(dir, "q.json"), historyDir: path.join(dir, "qhist"),
    now: () => c2,
    runRoutine: () => {
      qStart.push(1);
      if (qStart.length === 1) return new Promise((res) => { qResolve = res; });
      return Promise.resolve({ ok: true, summary: "queued-ran" });
    },
  });
  s2.create({ botId: "b", name: "q", prompt: "x", schedule: { type: "every", minutes: 1 }, overlap: "queue" });
  c2 = new Date(2026, 11, 19, 13, 1, 0).getTime();
  await s2.tick(new Date(c2));
  assert.ok(await waitFor(() => qStart.length === 1));
  c2 = new Date(2026, 11, 19, 13, 2, 0).getTime();
  await s2.tick(new Date(c2));
  await wait(20);
  assert.equal(qStart.length, 1);
  qResolve({ ok: true, summary: "first" });
  assert.ok(await waitFor(() => qStart.length === 2));
  await wait(20);
  assert.equal(qStart.length, 2);

  // timeout
  let tClock = new Date(2026, 11, 19, 14, 0, 30).getTime();
  const s3 = createScheduler({
    file: path.join(dir, "t.json"), historyDir: path.join(dir, "thist"),
    now: () => tClock,
    runRoutine: () => new Promise(() => {}),
  });
  const tr = s3.create({ botId: "b", name: "hang", prompt: "x", schedule: { type: "every", minutes: 1 }, maxRuntimeSec: 0.05 });
  tClock = new Date(2026, 11, 19, 14, 1, 0).getTime();
  await s3.tick(new Date(tClock));
  assert.ok(await waitFor(() => s3.get(tr.id).lastStatus === "timeout", 800));
});

test("restart recovers orphaned unfinished start entries as interrupted errors", async () => {
  const dir = tmp();
  const startAt = new Date(2026, 11, 19, 12, 0, 0).getTime();
  const restartAt = startAt + 70_000;
  const file = path.join(dir, "routines.json");
  const historyDir = path.join(dir, "history");
  const s1 = createScheduler({ file, historyDir, now: () => startAt, runRoutine: async () => ({ ok: true }) });
  const r = s1.create({ botId: "bot_1", name: "Nightly", prompt: "do it", schedule: { type: "every", minutes: 5 }, enabled: false });
  const deliveryId = `rt_${r.id}_${new Date(startAt).toISOString().replace(/[^A-Za-z0-9]/g, "")}`;
  fs.mkdirSync(historyDir, { recursive: true });
  fs.writeFileSync(path.join(historyDir, `${r.id}.jsonl`), JSON.stringify({
    event: "start", routineId: r.id, deliveryId, slot: new Date(startAt).toISOString(), trigger: "schedule", at: new Date(startAt).toISOString(),
  }) + "\n");
  // Persist a stuck "running" status too, as if the process died mid-run.
  const routinesFile = JSON.parse(fs.readFileSync(file, "utf8"));
  routinesFile.routines[0].lastStatus = "running";
  routinesFile.routines[0].lastRunAt = new Date(startAt).toISOString();
  fs.writeFileSync(file, JSON.stringify(routinesFile, null, 2));

  const events = [];
  const s2 = createScheduler({ file, historyDir, now: () => restartAt, runRoutine: async () => ({ ok: true }), onEvent: (ev) => events.push(ev) });
  const got = s2.get(r.id);
  assert.equal(got.lastStatus, "error");
  assert.equal(got.lastResult, "interrupted (server restarted)");
  const hist = s2.history(r.id);
  const finish = hist.find((e) => e.event === "finish" && e.deliveryId === deliveryId);
  assert.ok(finish, "synthetic finish entry written");
  assert.equal(finish.status, "error");
  assert.equal(finish.summary, "interrupted (server restarted)");
  assert.equal(finish.finishedAt, new Date(restartAt).toISOString());
  assert.ok(events.some((e) => e.kind === "routine-run" && e.entry?.deliveryId === deliveryId));
  const persisted = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(persisted.routines[0].lastStatus, "error");
  // Reloading a third time must not duplicate the synthetic finish.
  const s3 = createScheduler({ file, historyDir, now: () => restartAt, runRoutine: async () => ({ ok: true }) });
  const finishes = s3.history(r.id).filter((e) => e.event === "finish" && e.deliveryId === deliveryId);
  assert.equal(finishes.length, 1);
});
