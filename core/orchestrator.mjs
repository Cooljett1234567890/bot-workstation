// The orchestrator: one designated bot that knows the roster and delegates. Delegation
// is real (it calls bot_message, which the app routes and shows), never hidden.
import * as store from "./botstore.mjs";

export async function roster(withStatus = false) {
  const bots = store.listBots();
  const out = bots.map((b) => ({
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
    mcps: b.mcps,
    status: "idle",
  }));
  if (withStatus) {
    const { instances } = await import("./server.mjs").then(() => ({ instances: new Map() })).catch(() => ({ instances: new Map() }));
  }
  return { orchestrator: bots.find((b) => b.orchestrator)?.id || null, bots: out };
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
    "(one recipient per call; you may run several calls in parallel for different subtasks).",
    "Say in your reply WHO got WHAT and WHY, then report their results back to Jett.",
    "Jett can override your pick at any time.",
  ].join("\n");
}
