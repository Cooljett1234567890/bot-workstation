// Counsil skill, ported from the T3 setup (~/.agents/AGENTS.md + Pi's council skill):
// named bots as seats, worker revises until the target rating, GLM jester never
// scored and never told it is the jester. Haley/Muse is an optional seat.
//
// Seats are resolved live: a seat is a bot id, so seats keep their own memory/MCPs and
// judge only the work product shown to them.
import fs from "node:fs";
import path from "node:path";
import { DATA, ensure, writeJson, readJson, appendJsonl, scrub } from "../../util.mjs";
import * as store from "../../botstore.mjs";

const STATE = path.join(DATA, "council-state.json");
const JESTER_LOG = path.join(process.env.HOME || "/home/jett", ".agents", "jester.md");

export const COUNCIL_DEFAULTS = {
  target: 9.5,
  maxRounds: 3,
  seats: [],
  jester: "nvidia/z-ai/glm-5.3-flash",
  haleySeat: false,
};

let state = readJson(STATE, { running: false, rounds: [], log: [] }) || { running: false, rounds: [], log: [] };

export function councilState() {
  return { ...state, jester: COUNCIL_DEFAULTS.jester, target: state.target ?? COUNCIL_DEFAULTS.target };
}

function push(entry) {
  state.log = [...(state.log || []).slice(-400), { ...entry, at: new Date().toISOString() }];
  writeJson(STATE, state);
  globalThis.__botwsBroadcast?.({ kind: "council", ...entry });
}

// Seats never see the target, prior scores, the round number, or the loop.
export function reviewPrompt(work, instruction) {
  return [
    "Review the following work product, read-only.",
    "Return concise findings with severity and concrete evidence, then end with `Score X/10`.",
    "Do not create, modify, or delete files or run commands that change the workspace. Do not speculate about how this will be graded.",
    "",
    "--- WORK PRODUCT ---",
    work,
    "",
    instruction ? `--- ORIGINAL TASK ---\n${instruction}` : "",
  ].join("\n");
}

export async function runCouncil(job = {}) {
  const {
    worker,
    seats = [],
    instruction = "",
    target = COUNCIL_DEFAULTS.target,
    maxRounds = COUNCIL_DEFAULTS.maxRounds,
    haleySeat = false,
    jester = true,
  } = job;
  if (!worker) throw new Error("council needs a worker bot id");
  const sendToBot = globalThis.__botwsSendToBot;
  if (!sendToBot) throw new Error("bot sender unavailable");

  state = { running: true, target, startedAt: new Date().toISOString(), rounds: [], log: [] };
  writeJson(STATE, state);
  push({ phase: "start", worker, seats, target });
  lastCritique = "";
  const runId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  const sendToBotSafe = async (botId, text, extra = {}) => {
    try {
      return await sendToBot(botId, text, { conversationId: extra.conversationId });
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  };

  // Read the reply from this exact council conversation only; never fall back to a
  // stale assistant message from an earlier or unrelated run.
  const lastAssistant = (botId, conversationId) => {
    const arr = globalThis.__botwsMessages?.(botId) || [];
    return (
      [...arr].reverse().find(
        (m) => m.role === "assistant" && (!conversationId || m.conversationId === conversationId)
      )?.text || ""
    );
  };

  const seatName = (seatId) => {
    try {
      return store.getBot(seatId)?.name || seatId;
    } catch {
      return seatId;
    }
  };

  let work = instruction;
  let round = 0;
  let passed = false;
  const scoreTable = [];

  while (round < maxRounds && !passed) {
    round++;
    // 1) worker produces / revises
    const workerPrompt =
      round === 1
        ? instruction
        : `${instruction}\n\nRevise your work per this critique, then output the full revised work:\n${lastCritique}`;
    const workerConv = `council_${runId}_r${round}_worker`;
    const workerRes = await sendToBotSafe(worker, workerPrompt, { conversationId: workerConv });
    const workerText = lastAssistant(worker, workerConv) || (workerRes?.ok !== false ? workerRes?.reply || "" : "");
    if (workerText) work = workerText;
    push({ phase: "work", round, worker, work, ...(workerRes?.ok === false ? { error: workerRes.error } : {}) });

    // 2) every seat reviews in parallel, fresh, never told the target or round
    const seatRuns = seats.map(async (seatId) => {
      const seatConv = `council_${runId}_r${round}_s_${String(seatId).replace(/[^a-zA-Z0-9_-]/g, "_")}`;
      const res = await sendToBotSafe(seatId, reviewPrompt(work, instruction), { conversationId: seatConv });
      const text =
        res?.ok === false ? "" : lastAssistant(seatId, seatConv) || res?.reply || "";
      const m = text.match(/Score\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*10/i);
      const error = res?.ok === false ? String(res.error || "unavailable") : "";
      return {
        seat: seatId,
        name: seatName(seatId),
        score: m ? Number(m[1]) : null,
        critique: text || `no score (${error || "no reply"})`,
      };
    });
    const haleyRun = haleySeat ? haleyReview(work, instruction) : Promise.resolve(null);
    const jesterRun = jester ? runJester(instruction, work) : Promise.resolve(null);

    const results = (await Promise.all([...seatRuns, haleyRun])).filter(Boolean);
    const jest = await jesterRun;

    const scored = results.filter((r) => typeof r.score === "number");
    const avg = scored.length ? scored.reduce((a, b) => a + b.score, 0) / scored.length : 0;
    scoreTable.push({ round, scores: results.map((r) => ({ seat: r.name || r.seat, score: r.score })), avg });
    lastCritique = results.map((r) => `### ${r.name || r.seat} (score ${r.score ?? "n/a"})\n${r.critique}`).join("\n\n");
    push({ phase: "round", round, scores: scoreTable[scoreTable.length - 1], jester: jest ? "logged" : "off" });

    passed = scored.length > 0 && scored.every((r) => r.score >= target);
    state.rounds = scoreTable;
    state.running = !passed && round < maxRounds;
    writeJson(STATE, state);
  }

  state.running = false;
  state.finishedAt = new Date().toISOString();
  state.passed = passed;
  writeJson(STATE, state);
  push({ phase: "done", passed, rounds: scoreTable });
  return { ok: true, passed, rounds: scoreTable };
}

let lastCritique = "";

// The jester: a normal-looking review prompt, never told it is a jester and never
// scored. Silly/hallucinated claims get appended to ~/.agents/jester.md.
async function runJester(instruction, work) {
  const sendToBot = globalThis.__botwsSendToBot;
  try {
    // The jester runs as its own ephemeral Pi call on the GLM lane (NVIDIA NIM), so it
    // never touches a real bot's memory.
    const { spawn } = await import("node:child_process");
    const prompt = reviewPrompt(work, instruction);
    const out = await new Promise((resolve) => {
      const p = spawn("pi", ["-p", "--provider", "nvidia", "--model", "z-ai/glm-5.3-flash", "--no-tools", prompt], {
        env: process.env,
        timeout: 180000,
      });
      let s = "";
      p.stdout.on("data", (d) => (s += d));
      p.on("close", () => resolve(s.trim()));
      p.on("error", () => resolve(""));
    });
    if (out) {
      appendJsonl(path.join(DATA, "jester.jsonl"), { at: new Date().toISOString(), model: COUNCIL_DEFAULTS.jester, quote: out.slice(0, 4000) });
      // The log the user already keeps, appended only when we can name a concrete wrong claim.
      const score = out.match(/Score\s*[0-9.]+\s*\/\s*10/i);
      if (score) {
        fs.mkdirSync(path.dirname(JESTER_LOG), { recursive: true });
        fs.appendFileSync(
          JESTER_LOG,
          `\n## ${new Date().toISOString()} — ${COUNCIL_DEFAULTS.jester}\n` +
            `- target: council run\n- quote: ${scrub(out.slice(0, 300)).replace(/\n/g, " ")}\n` +
            `- why: it issued a score; the jester is never scored (kept for the log only)\n`
        );
      }
    }
    return out;
  } catch {
    return "";
  }
}

// Haley / Muse seat: drives the Muse page in the app's own signed-in webview profile.
// Scoped to council prompts only; visible; stops at a login wall or CAPTCHA.
async function haleyReview(work, instruction) {
  try {
    const { haleyAsk } = await import("../../haley.mjs");
    const text = await haleyAsk(reviewPrompt(work, instruction));
    const m = text.match(/Score\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*10/i);
    return { seat: "haley", name: "Haley (Muse)", score: m ? Number(m[1]) : null, critique: text };
  } catch (e) {
    return { seat: "haley", name: "Haley (Muse)", score: null, critique: `no score (${e.message})` };
  }
}
