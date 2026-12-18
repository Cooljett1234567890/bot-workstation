// The orchestrator: one designated bot that knows the roster and delegates. Delegation
// is real (it calls bot_message, which the app routes and shows), never hidden.
import * as store from "./botstore.mjs";

// Synchronous roster snapshot; live statuses are layered in by roster(true).
export function rosterSync() {
  const bots = store.listBots();
  return {
    orchestrator: bots.find((b) => b.orchestrator)?.id || null,
    bots: bots.map((b) => ({
      id: b.id,
      name: b.name,
      type: b.type,
      model: b.model,
      orchestrator: !!b.orchestrator,
      soul: store.readSoul(b.id).slice(0, 400),
      tools: {
        computer: b.computer?.hypruse !== false,
        obscura: b.computer?.obscura !== false,
        chrome: b.computer?.chrome !== false,
        composio: (b.composio?.toolkits || []).length > 0,
      },
      mcps: b.mcps || [],
      status: "idle",
    })),
  };
}

export async function roster(withStatus = false) {
  const out = rosterSync();
  if (withStatus) {
    let live = {};
    try {
      live = globalThis.__botwsStatus?.() || {};
    } catch {}
    for (const b of out.bots) {
      if (live[b.id]) b.status = live[b.id];
    }
  }
  return out;
}

export function orchestratorPrompt(rosterObj) {
  const lines = rosterObj.bots.map(
    (b) =>
      `- ${b.name} (id ${b.id}) — ${b.type}, model ${b.model}` +
      (b.orchestrator ? " [you]" : "") +
      `\n  role: ${b.soul.replace(/\n/g, " ").slice(0, 180)}`
  );
  return [
    "## You are the orchestrator",
    "The roster of bots on this workstation:",
    ...lines,
    "",
    "When Jett gives you a task, pick the bot(s) you judge best and delegate with `bot_message`",
    "(one recipient per call; run several calls in parallel for different subtasks).",
    "The app also exposes POST /api/orchestrator/delegate for an explicit parallel fan-out.",
    "Say in your reply WHO got WHAT and WHY, then report their results back to Jett.",
    "Jett can override your pick at any time.",
  ].join("\n");
}

// Parallel fan-out: every job gets its own bot_message concurrently and is waited on
// independently. One failing/slow recipient never serializes the others.
export async function delegate({ from, tasks = [], jobs = [], waitSeconds = 180 } = {}) {
  const list = Array.isArray(tasks) ? tasks : Array.isArray(jobs) ? jobs : [];
  if (!list.length) return { ok: false, error: "no tasks", results: [] };
  const call = globalThis.__botwsBotMessage || globalThis.__botwsSendToBot;
  if (!call) return { ok: false, error: "bot sender unavailable", results: [] };
  const started = Date.now();
  const results = await Promise.all(
    list.map(async (t) => {
      const t0 = Date.now();
      const to = t.to || t.botId || t.bot || t.recipient;
      const message = t.message || t.text || t.prompt || "";
      try {
        const r = await call({ from, to, message, waitSeconds: t.waitSeconds ?? waitSeconds });
        return { to, ok: !!r?.ok, reply: r?.reply || "", conversationId: r?.conversationId || null, error: r?.error || null, ms: Date.now() - t0 };
      } catch (e) {
        return { to, ok: false, reply: "", error: String(e?.message || e), ms: Date.now() - t0 };
      }
    })
  );
  return { ok: results.some((r) => r.ok), parallel: true, tasks: results.length, ms: Date.now() - started, results };
}
