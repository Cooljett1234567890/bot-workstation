// In-app routines scheduler: 5-field cron in local time or "every N minutes",
// one unref'd timer in core, persisted under data/routines.json with per-routine
// history. Portable inside the AppImage (no system crontab).
import fs from "node:fs";
import path from "node:path";
import { DATA, ensure, id as newId, readJson, scrub } from "./util.mjs";

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "dom", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "dow", min: 0, max: 7 },
];
const MONTH_NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const DOW_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

function parseValue(token, field) {
  if (token === "") throw new Error(`empty value in ${field.name}`);
  const low = token.toLowerCase();
  if (field.name === "month" && MONTH_NAMES[low] != null) return MONTH_NAMES[low];
  if (field.name === "dow" && DOW_NAMES[low] != null) return DOW_NAMES[low];
  if (!/^\d+$/.test(token)) throw new Error(`bad value "${token}" in ${field.name}`);
  const n = Number(token);
  if (n < field.min || n > field.max) throw new Error(`value ${n} out of range for ${field.name}`);
  return n;
}

function parseField(raw, field) {
  if (raw == null || raw === "") throw new Error(`missing ${field.name}`);
  const out = new Set();
  for (const part of raw.split(",")) {
    if (!part) throw new Error(`empty list item in ${field.name}`);
    const [rangePart, stepPart, ...rest] = part.split("/");
    if (rest.length) throw new Error(`bad step in ${field.name}`);
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) throw new Error(`bad step "${stepPart}" in ${field.name}`);
      step = Number(stepPart);
      if (step < 1) throw new Error(`step must be >= 1 in ${field.name}`);
    }
    let lo, hi;
    if (rangePart === "*") {
      lo = field.min;
      hi = field.max;
    } else if (rangePart.includes("-")) {
      const [a, b, ...more] = rangePart.split("-");
      if (more.length) throw new Error(`bad range in ${field.name}`);
      lo = parseValue(a, field);
      hi = parseValue(b, field);
      if (lo > hi) throw new Error(`range reversed in ${field.name}`);
    } else {
      lo = parseValue(rangePart, field);
      hi = stepPart !== undefined ? field.max : lo;
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  if (field.name === "dow" && out.has(7)) {
    out.delete(7);
    out.add(0);
  }
  if (!out.size) throw new Error(`no values in ${field.name}`);
  return out;
}

export function parseCron(expr) {
  if (typeof expr !== "string" || !expr.trim()) throw new Error("cron expression required");
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("cron must have exactly 5 fields (minute hour day month weekday)");
  const parsed = { expr: parts.join(" "), fields: {}, domRestricted: false, dowRestricted: false };
  parts.forEach((raw, i) => {
    const field = FIELDS[i];
    parsed.fields[field.name] = parseField(raw, field);
    if (i === 2) parsed.domRestricted = !raw.startsWith("*");
    if (i === 4) parsed.dowRestricted = !raw.startsWith("*");
  });
  return parsed;
}

export function validateCron(expr) {
  if (typeof expr !== "string") throw new Error("cron expression must be a string");
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("cron must have exactly 5 fields (seconds are not supported; minimum interval is once a minute)");
  parseCron(expr);
  return expr.trim();
}

function dayMatches(parsed, date) {
  const dom = parsed.fields.dom.has(date.getDate());
  const dow = parsed.fields.dow.has(date.getDay());
  if (parsed.domRestricted && parsed.dowRestricted) return dom || dow;
  return dom && dow;
}

export function cronMatches(date, parsed) {
  const p = typeof parsed === "string" ? parseCron(parsed) : parsed;
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return false;
  if (!p.fields.minute.has(d.getMinutes())) return false;
  if (!p.fields.hour.has(d.getHours())) return false;
  if (!p.fields.month.has(d.getMonth() + 1)) return false;
  return dayMatches(p, d);
}

export function nextCronRun(expr, after = new Date()) {
  const p = typeof expr === "string" ? parseCron(expr) : expr;
  const base = after instanceof Date ? after : new Date(after);
  if (Number.isNaN(base.getTime())) throw new Error("invalid after date");
  let d = new Date(base.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = d.getFullYear() + 5;
  let guard = 0;
  while (d.getFullYear() <= limit && guard++ < 200000) {
    if (!p.fields.month.has(d.getMonth() + 1)) {
      d = new Date(d.getFullYear(), d.getMonth() + 1, 1, 0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(p, d)) {
      d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
      continue;
    }
    if (!p.fields.hour.has(d.getHours())) {
      d = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!p.fields.minute.has(d.getMinutes())) {
      d = new Date(d.getTime() + 60000);
      d.setSeconds(0, 0);
      continue;
    }
    return d;
  }
  throw new Error(`no matching cron time for "${p.expr}" within 5 years`);
}

function pad(n) {
  return String(n).padStart(2, "0");
}

export function describeSchedule(schedule) {
  if (!schedule) return "no schedule";
  if (schedule.type === "every") {
    const n = Number(schedule.minutes) || 1;
    return n === 1 ? "every minute" : `every ${n} minutes`;
  }
  const expr = String(schedule.expr || "").trim();
  const parts = expr.split(/\s+/);
  if (parts.length !== 5) return `cron ${expr}`;
  const [mi, ho, dom, mon, dow] = parts;
  if (expr === "* * * * *") return "every minute";
  if (dom === "*" && mon === "*") {
    if (dow === "*" && /^\*\/\d+$/.test(mi) && ho === "*") {
      const n = Number(mi.slice(2));
      return n === 1 ? "every minute" : `every ${n} minutes`;
    }
    if (dow === "*" && /^\d+$/.test(mi) && ho === "*") {
      const m = Number(mi);
      return m === 0 ? "every hour" : `every hour at :${pad(m)}`;
    }
    if (/^\d+$/.test(mi) && /^\d+$/.test(ho)) {
      const t = `${pad(Number(ho))}:${pad(Number(mi))}`;
      if (dow === "1-5") return `every weekday at ${t}`;
      if (dow === "0,6" || dow === "6,0" || dow === "0,7") return `every weekend at ${t}`;
      if (dow === "*") return `every day at ${t}`;
    }
  }
  return `cron ${expr}`;
}

function nextScheduleRun(schedule, after) {
  const base = after instanceof Date ? after : new Date(after);
  if (schedule?.type === "every") {
    const n = Math.max(1, Math.floor(Number(schedule.minutes) || 1));
    const floor = Math.floor(base.getTime() / 60000) * 60000;
    return new Date(floor + n * 60000);
  }
  return nextCronRun(schedule.expr, base);
}

function cleanSchedule(schedule) {
  if (!schedule || typeof schedule !== "object") throw new Error("schedule required");
  if (schedule.type === "every") {
    const minutes = Number(schedule.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
      throw new Error("every schedule needs integer minutes >= 1");
    }
    return { type: "every", minutes };
  }
  if (schedule.type === "cron") {
    const expr = validateCron(String(schedule.expr || ""));
    return { type: "cron", expr };
  }
  throw new Error("schedule type must be cron or every");
}

function isoOf(now, arg) {
  const v = arg !== undefined ? arg : typeof now === "function" ? now() : Date.now();
  const d = v instanceof Date ? v : new Date(v);
  return d.toISOString();
}

function msOf(now, arg) {
  const v = arg !== undefined ? arg : typeof now === "function" ? now() : Date.now();
  const d = v instanceof Date ? v : new Date(v);
  return d.getTime();
}

function cleanRoutine(r, now) {
  const schedule = cleanSchedule(r.schedule);
  const overlap = r.overlap === "queue" ? "queue" : "skip";
  const missed = r.missed === "run_once" ? "run_once" : "skip";
  const maxRuntimeSec = Number(r.maxRuntimeSec) > 0 ? Number(r.maxRuntimeSec) : 300;
  return {
    id: r.id || newId("rt"),
    botId: String(r.botId || ""),
    name: scrub(String(r.name || "Routine")).slice(0, 120),
    prompt: scrub(String(r.prompt || "")),
    enabled: r.enabled !== false,
    schedule,
    overlap,
    maxRuntimeSec,
    missed,
    nextRunAt: r.nextRunAt || null,
    lastRunAt: r.lastRunAt || null,
    lastStatus: r.lastStatus || null,
    lastResult: r.lastResult ? scrub(String(r.lastResult)).slice(0, 600) : "",
    createdAt: r.createdAt || isoOf(now),
    updatedAt: r.updatedAt || isoOf(now),
  };
}

export function createScheduler({ file, historyDir, runRoutine, now, setTimer, clearTimer, onEvent } = {}) {
  const routineFile = file || path.join(DATA, "routines.json");
  const histDir = historyDir || path.join(DATA, "routine-history");
  const nowFn = typeof now === "function" ? now : () => Date.now();
  const setT = setTimer || setTimeout;
  const clearT = clearTimer || clearTimeout;
  let runner = typeof runRoutine === "function" ? runRoutine : null;
  let eventHook = typeof onEvent === "function" ? onEvent : null;
  let routines = [];
  let loaded = false;
  let timer = null;
  let stopped = true;
  let ticking = false;
  const historyCache = new Map();
  const running = new Map(); // routineId -> { controller, promise, deliveryId }
  const queued = new Map(); // routineId -> [{ deliveryId, slot, trigger }]
  const seen = new Set(); // routineId + ":" + deliveryId

  function emit(ev) {
    if (!eventHook) return;
    try { eventHook(ev); } catch {}
  }

  function persist() {
    ensure(path.dirname(routineFile));
    const tmp = `${routineFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ routines }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, routineFile);
    try { fs.chmodSync(routineFile, 0o600); } catch {}
  }

  function histFile(id) {
    return path.join(histDir, `${String(id).replace(/[^A-Za-z0-9_.-]/g, "_")}.jsonl`);
  }

  function loadHistory(id) {
    if (historyCache.has(id)) return historyCache.get(id);
    const arr = [];
    try {
      const lines = fs.readFileSync(histFile(id), "utf8").split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const e = JSON.parse(line);
          arr.push(e);
          if (e.deliveryId) seen.add(`${id}:${e.deliveryId}`);
        } catch {}
      }
    } catch {}
    historyCache.set(id, arr);
    return arr;
  }

  function appendHistory(id, entry) {
    ensure(histDir);
    try { fs.chmodSync(histDir, 0o700); } catch {}
    const arr = loadHistory(id);
    const clean = JSON.parse(JSON.stringify(entry, (k, v) => (typeof v === "string" ? scrub(v) : v)));
    fs.appendFileSync(histFile(id), JSON.stringify(clean) + "\n", { mode: 0o600 });
    try { fs.chmodSync(histFile(id), 0o600); } catch {}
    arr.push(clean);
    if (clean.deliveryId) seen.add(`${id}:${clean.deliveryId}`);
    return clean;
  }

  function load() {
    if (loaded) return;
    loaded = true;
    const raw = readJson(routineFile, { routines: [] });
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.routines) ? raw.routines : [];
    routines = [];
    for (const item of list) {
      try {
        const r = cleanRoutine(item, nowFn);
        if (!r.botId || !r.prompt) continue;
        routines.push(r);
      } catch {}
    }
    let recovered = false;
    for (const r of routines) {
      const arr = loadHistory(r.id);
      const finished = new Set();
      for (const e of arr) if (e.event === "finish" && e.deliveryId) finished.add(e.deliveryId);
      const orphans = [];
      for (const e of arr) {
        if (e.event === "start" && e.deliveryId && !finished.has(e.deliveryId) && !orphans.some((o) => o.deliveryId === e.deliveryId)) {
          orphans.push(e);
        }
      }
      const nowIso = isoOf(nowFn);
      for (const o of orphans) {
        const finish = appendHistory(r.id, {
          event: "finish", routineId: r.id, deliveryId: o.deliveryId, slot: o.slot, trigger: o.trigger || "schedule",
          at: o.at, finishedAt: nowIso, status: "error", summary: "interrupted (server restarted)",
          durationMs: Math.max(0, msOf(nowFn) - msOf(nowFn, o.at)),
        });
        r.lastRunAt = o.at;
        r.lastStatus = "error";
        r.lastResult = "interrupted (server restarted)";
        r.updatedAt = nowIso;
        recovered = true;
        emit({ kind: "routine-run", id: r.id, entry: finish });
      }
      if (r.lastStatus === "running" && !orphans.length) {
        r.lastStatus = "error";
        r.lastResult = "interrupted (server restarted)";
        r.updatedAt = nowIso;
        recovered = true;
      }
    }
    if (recovered) {
      persist();
      emit({ kind: "routines", routines: routines.map((r) => ({ ...r })) });
    }
  }

  function nextRun(routine, after = nowFn()) {
    return nextScheduleRun(routine.schedule, after instanceof Date ? after : new Date(after));
  }

  function get(id) {
    load();
    const r = routines.find((x) => x.id === id);
    return r ? { ...r } : null;
  }

  function list() {
    load();
    return routines.map((r) => ({ ...r }));
  }

  function create(input = {}) {
    load();
    if (!input.botId) throw new Error("botId required");
    if (!String(input.name || "").trim()) throw new Error("name required");
    if (!String(input.prompt || "").trim()) throw new Error("prompt required");
    const schedule = cleanSchedule(input.schedule);
    const ts = isoOf(nowFn);
    const r = cleanRoutine({
      ...input,
      id: input.id || undefined,
      schedule,
      createdAt: ts,
      updatedAt: ts,
    }, nowFn);
    r.nextRunAt = r.enabled ? nextRun(r, new Date(msOf(nowFn))).toISOString() : null;
    routines.push(r);
    persist();
    emit({ kind: "routines", routines: list() });
    arm();
    return { ...r };
  }

  function update(id, patch = {}) {
    load();
    const r = routines.find((x) => x.id === id);
    if (!r) throw new Error("routine not found");
    const prevEnabled = r.enabled;
    const prevSchedule = JSON.stringify(r.schedule);
    const merged = { ...r, ...patch, id: r.id, updatedAt: isoOf(nowFn) };
    if (patch.schedule) merged.schedule = cleanSchedule(patch.schedule);
    const clean = cleanRoutine(merged, nowFn);
    if (patch.maxRuntimeSec !== undefined && !(Number(patch.maxRuntimeSec) > 0)) throw new Error("maxRuntimeSec must be positive");
    if (patch.overlap !== undefined && !["skip", "queue"].includes(patch.overlap)) throw new Error("overlap must be skip or queue");
    if (patch.missed !== undefined && !["run_once", "skip"].includes(patch.missed)) throw new Error("missed must be run_once or skip");
    const scheduleChanged = JSON.stringify(clean.schedule) !== prevSchedule;
    if (!clean.enabled) clean.nextRunAt = null;
    else if (!prevEnabled || scheduleChanged || !clean.nextRunAt) {
      clean.nextRunAt = nextRun(clean, new Date(msOf(nowFn))).toISOString();
    }
    Object.assign(r, clean);
    persist();
    emit({ kind: "routines", routines: list() });
    arm();
    return { ...r };
  }

  function remove(id) {
    load();
    const i = routines.findIndex((x) => x.id === id);
    if (i < 0) throw new Error("routine not found");
    const [r] = routines.splice(i, 1);
    const run = running.get(id);
    if (run) {
      try { run.controller.abort(); } catch {}
      running.delete(id);
    }
    queued.delete(id);
    persist();
    emit({ kind: "routines", routines: list() });
    emit({ kind: "routine-removed", id: r.id });
    arm();
    return true;
  }

  function runSummary(res) {
    if (res == null) return { ok: true, summary: "" };
    if (typeof res === "string") return { ok: true, summary: res };
    if (typeof res === "object") {
      return { ok: res.ok !== false, summary: res.summary != null ? String(res.summary) : res.text != null ? String(res.text) : "" };
    }
    return { ok: true, summary: String(res) };
  }

  async function execute(routine, opts = {}) {
    const slot = opts.slot || new Date(msOf(nowFn)).toISOString();
    const deliveryId = opts.deliveryId || `rt_${routine.id}_${slot.replace(/[^A-Za-z0-9]/g, "")}`;
    if (seen.has(`${routine.id}:${deliveryId}`)) return { skipped: true, duplicate: true };
    if (!runner) throw new Error("routine runner not configured");
    const startedAt = isoOf(nowFn);
    const controller = new AbortController();
    const started = msOf(nowFn);
    appendHistory(routine.id, { event: "start", routineId: routine.id, deliveryId, slot, trigger: opts.trigger || "schedule", at: startedAt, status: "running" });
    routine.lastRunAt = startedAt;
    routine.lastStatus = "running";
    persist();
    emit({ kind: "routine-run", id: routine.id, entry: { event: "start", routineId: routine.id, deliveryId, slot, at: startedAt, status: "running" } });
    let timeoutHandle = null;
    const timeoutSec = Number(routine.maxRuntimeSec) > 0 ? Number(routine.maxRuntimeSec) : 300;
    const timeoutMs = Math.max(50, timeoutSec * 1000);
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setT(() => {
        try { controller.abort(); } catch {}
        const e = new Error("routine timed out");
        e.code = "TIMEOUT";
        reject(e);
      }, timeoutMs);
      if (timeoutHandle && typeof timeoutHandle.unref === "function") timeoutHandle.unref();
    });
    const work = Promise.resolve().then(() => runner({ ...routine }, { signal: controller.signal, deliveryId, slot, trigger: opts.trigger || "schedule" }));
    const entry = { controller, deliveryId, promise: null };
    running.set(routine.id, entry);
    let status = "ok";
    let summary = "";
    try {
      const res = await Promise.race([work, timeoutPromise]);
      const s = runSummary(res);
      status = s.ok ? "ok" : "error";
      summary = s.summary;
    } catch (err) {
      status = err?.code === "TIMEOUT" || err?.name === "AbortError" ? "timeout" : "error";
      summary = err?.message || String(err);
    } finally {
      if (timeoutHandle) clearT(timeoutHandle);
      running.delete(routine.id);
    }
    const finishedAt = isoOf(nowFn);
    const cleanSummary = scrub(summary).slice(0, 600);
    const current = routines.find((x) => x.id === routine.id) || routine;
    current.lastRunAt = startedAt;
    current.lastStatus = status;
    current.lastResult = cleanSummary;
    current.updatedAt = finishedAt;
    persist();
    const finish = appendHistory(routine.id, {
      event: "finish", routineId: routine.id, deliveryId, slot, trigger: opts.trigger || "schedule",
      at: startedAt, finishedAt, status, summary: cleanSummary,
      durationMs: Math.max(0, msOf(nowFn) - started),
    });
    emit({ kind: "routine-run", id: routine.id, entry: finish });
    emit({ kind: "routines", routines: list() });
    const q = queued.get(routine.id);
    if (q && q.length && routines.some((x) => x.id === routine.id && x.enabled)) {
      const next = q.shift();
      if (!q.length) queued.delete(routine.id);
      if (next) {
        const r = routines.find((x) => x.id === routine.id);
        if (r) setTimeout(() => { execute(r, next).catch(() => {}); }, 0);
      }
    }
    return { status, summary: cleanSummary };
  }

  function slotDue(routine, whenMs) {
    if (!routine.enabled || !routine.nextRunAt) return false;
    const t = Date.parse(routine.nextRunAt);
    return Number.isFinite(t) && t <= whenMs;
  }

  function advance(routine, whenMs) {
    const from = new Date(Math.max(whenMs, Date.parse(routine.nextRunAt) || whenMs));
    routine.nextRunAt = nextRun(routine, from).toISOString();
  }

  async function handleDue(routine, whenMs, missedMode) {
    const slot = routine.nextRunAt;
    const deliveryId = `rt_${routine.id}_${slot.replace(/[^A-Za-z0-9]/g, "")}`;
    advance(routine, whenMs);
    routine.updatedAt = isoOf(nowFn, whenMs);
    if (seen.has(`${routine.id}:${deliveryId}`)) {
      persist();
      return;
    }
    if (running.has(routine.id)) {
      if (routine.overlap === "skip") {
        routine.lastRunAt = isoOf(nowFn, whenMs);
        routine.lastStatus = "skipped";
        routine.lastResult = "skipped: previous run still active";
        persist();
        appendHistory(routine.id, { event: "skipped", routineId: routine.id, deliveryId, slot, at: isoOf(nowFn, whenMs), status: "skipped", reason: "overlap" });
        emit({ kind: "routine-run", id: routine.id, entry: { event: "skipped", routineId: routine.id, deliveryId, slot, at: isoOf(nowFn, whenMs), status: "skipped", reason: "overlap" } });
      } else {
        const arr = queued.get(routine.id) || [];
        if (!arr.length) arr.push({ deliveryId, slot, trigger: missedMode === "missed" ? "missed" : "schedule" });
        queued.set(routine.id, arr);
      }
      return;
    }
    persist();
    try {
      await execute(routine, { slot, deliveryId, trigger: missedMode === "missed" ? "missed" : "schedule" });
    } catch (err) {
      appendHistory(routine.id, { event: "finish", routineId: routine.id, deliveryId, slot, status: "error", summary: String(err?.message || err), at: isoOf(nowFn, whenMs) });
    }
  }

  async function tick(date) {
    load();
    if (ticking) return;
    ticking = true;
    try {
      const when = date !== undefined ? date : nowFn();
      const whenMs = msOf(nowFn, when);
      for (const r of routines) {
        if (!r.enabled) continue;
        if (!r.nextRunAt) {
          r.nextRunAt = nextRun(r, new Date(whenMs)).toISOString();
          persist();
          continue;
        }
        if (!slotDue(r, whenMs)) continue;
        if (r.missed === "skip" && Date.parse(r.nextRunAt) < whenMs - 60000) {
          // More than a minute late: treat as missed and skip.
          const slot = r.nextRunAt;
          const deliveryId = `rt_${r.id}_${slot.replace(/[^A-Za-z0-9]/g, "")}`;
          advance(r, whenMs);
          r.lastStatus = "skipped";
          r.lastResult = "skipped: missed while offline";
          r.updatedAt = isoOf(nowFn, whenMs);
          persist();
          appendHistory(r.id, { event: "skipped", routineId: r.id, deliveryId, slot, at: isoOf(nowFn, whenMs), status: "skipped", reason: "missed" });
          continue;
        }
        handleDue(r, whenMs, "tick").catch(() => {});
      }
      persist();
    } finally {
      ticking = false;
      arm();
    }
  }

  function stop() {
    stopped = true;
    if (timer) {
      try { clearT(timer); } catch {}
      timer = null;
    }
  }

  function arm() {
    if (stopped) return;
    if (timer) {
      try { clearT(timer); } catch {}
      timer = null;
    }
    load();
    const nowMs = msOf(nowFn);
    let earliest = null;
    for (const r of routines) {
      if (!r.enabled || !r.nextRunAt) continue;
      const t = Date.parse(r.nextRunAt);
      if (Number.isFinite(t) && (earliest == null || t < earliest)) earliest = t;
    }
    let delay = earliest == null ? 60000 : Math.max(250, earliest - nowMs);
    delay = Math.min(delay, 60000);
    timer = setT(() => {
      timer = null;
      tick().catch(() => {}).finally(() => { if (!stopped) arm(); });
    }, delay);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  function start() {
    load();
    stopped = false;
    const nowMs = msOf(nowFn);
    let changed = false;
    for (const r of routines) {
      if (!r.enabled) { if (r.nextRunAt) { r.nextRunAt = null; changed = true; } continue; }
      if (!r.nextRunAt) { r.nextRunAt = nextRun(r, new Date(nowMs)).toISOString(); changed = true; continue; }
      const slotMs = Date.parse(r.nextRunAt);
      if (Number.isFinite(slotMs) && slotMs <= nowMs) {
        if (r.missed === "run_once") {
          handleDue(r, nowMs, "missed").catch(() => {});
        } else {
          const slot = r.nextRunAt;
          const deliveryId = `rt_${r.id}_${slot.replace(/[^A-Za-z0-9]/g, "")}`;
          advance(r, nowMs);
          r.lastStatus = "skipped";
          r.lastResult = "skipped: missed while offline";
          persist();
          appendHistory(r.id, { event: "skipped", routineId: r.id, deliveryId, slot, at: isoOf(nowFn, nowMs), status: "skipped", reason: "missed" });
          emit({ kind: "routine-run", id: r.id, entry: { event: "skipped", routineId: r.id, deliveryId, slot, at: isoOf(nowFn, nowMs), status: "skipped", reason: "missed" } });
        }
        changed = true;
      }
    }
    if (changed) persist();
    arm();
  }

  async function runNow(id) {
    load();
    const r = routines.find((x) => x.id === id);
    if (!r) throw new Error("routine not found");
    if (running.has(id)) {
      if (r.overlap === "skip") {
        appendHistory(r.id, { event: "skipped", routineId: r.id, at: isoOf(nowFn), status: "skipped", reason: "overlap" });
        return { status: "skipped" };
      }
      const slot = new Date(msOf(nowFn)).toISOString();
      const deliveryId = `rt_${r.id}_q_${slot.replace(/[^A-Za-z0-9]/g, "")}`;
      const arr = queued.get(r.id) || [];
      if (!arr.length) arr.push({ deliveryId, slot, trigger: "manual" });
      queued.set(r.id, arr);
      return { status: "queued" };
    }
    const slot = new Date(msOf(nowFn)).toISOString();
    const deliveryId = `rt_${r.id}_manual_${slot.replace(/[^A-Za-z0-9]/g, "")}`;
    return execute(r, { slot, deliveryId, trigger: "manual" });
  }

  function history(id) {
    loadHistory(id);
    return [...(historyCache.get(id) || [])];
  }

  function setRunner(fn) {
    runner = fn;
  }
  function setEventHook(fn) {
    eventHook = typeof fn === "function" ? fn : null;
  }

  return { file: routineFile, historyDir: histDir, init: load, start, stop, tick, list, get, create, update, remove, runNow, history, nextRun, setRunner, setEventHook };
}

let singleton = null;
let singletonRunner = null;
let singletonNotifier = null;
export function setRoutineRunner(fn) {
  singletonRunner = fn;
  if (singleton) singleton.setRunner(fn);
}
export function setRoutineNotifier(fn) {
  singletonNotifier = typeof fn === "function" ? fn : null;
  if (singleton) singleton.setEventHook(singletonNotifier);
}
export function scheduler() {
  if (!singleton) singleton = createScheduler({ runRoutine: singletonRunner || undefined });
  return singleton;
}
export function startScheduler() {
  const s = scheduler();
  if (singletonRunner) s.setRunner(singletonRunner);
  if (singletonNotifier) s.setEventHook(singletonNotifier);
  s.start();
  return s;
}
export function stopScheduler() {
  if (singleton) singleton.stop();
}
export const listRoutines = () => scheduler().list();
export const getRoutine = (id) => scheduler().get(id);
export const createRoutine = (input) => scheduler().create(input);
export const updateRoutine = (id, patch) => scheduler().update(id, patch);
export const removeRoutine = (id) => scheduler().remove(id);
export const runRoutineNow = (id) => scheduler().runNow(id);
export const routineHistory = (id) => scheduler().history(id);
