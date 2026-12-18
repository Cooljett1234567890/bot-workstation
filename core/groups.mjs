// Group chats: one shared thread, N isolated bots. Every bot receives the human
// message and coordinates; each keeps its own soul/memory/MCPs/session. A configurable
// cap stops bot-only ping-pong so a loop can't burn quota.
import fs from "node:fs";
import path from "node:path";
import { DATA, ensure, readJson, writeJson, appendJsonl, readText, id } from "./util.mjs";
import * as store from "./botstore.mjs";

const FILE = path.join(DATA, "groups.json");

export function groupStore() {
  return api;
}

const api = {
  list() {
    return readJson(FILE, []) || [];
  },
  get(gid) {
    return this.list().find((g) => g.id === gid);
  },
  create(body = {}) {
    const groups = this.list();
    const g = {
      id: body.id || id("grp"),
      name: body.name || "Group chat",
      bots: body.bots || [],
      orchestrator: body.orchestrator || null,
      botTurnCap: body.botTurnCap ?? 10,
      createdAt: new Date().toISOString(),
    };
    groups.push(g);
    writeJson(FILE, groups);
    return g;
  },
  update(gid, patch) {
    const groups = this.list();
    const i = groups.findIndex((g) => g.id === gid);
    if (i < 0) throw new Error("no such group");
    groups[i] = { ...groups[i], ...patch, id: gid };
    writeJson(FILE, groups);
    return groups[i];
  },
  remove(gid) {
    const groups = this.list().filter((g) => g.id !== gid);
    writeJson(FILE, groups);
    return { ok: true };
  },
  messages(gid) {
    const p = path.join(DATA, "group-logs", `${gid}.jsonl`);
    return readText(p, "")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  },
  append(gid, entry) {
    appendJsonl(path.join(DATA, "group-logs", `${gid}.jsonl`), entry);
  },
};

// Route one human (or bot) message into a group. ALL bots in the group get it and are
// told who else is present, so they divide work instead of one answering alone.
export async function routeGroupMessage(gid, text, targetBotId, hooks = {}) {
  const g = groupStore().get(gid);
  if (!g) throw new Error("no such group");
  const bots = store.listBots().filter((b) => g.bots.includes(b.id));
  if (!bots.length) return { ok: false, error: "group has no bots" };

  groupStore().append(gid, { kind: "user", text, at: new Date().toISOString(), toBot: targetBotId || null });
  const sendToBot = hooks.sendToBot || (await globalThis.__botwsSendToBot);
  if (!sendToBot) return { ok: false, error: "bot sender unavailable" };
  const lastAssistantText =
    hooks.lastAssistantText ||
    ((botId, conv) => {
      const arr = globalThis.__botwsMessages?.(botId) || [];
      return [...arr].reverse().find((m) => m.role === "assistant" && (!conv || m.conversationId === conv))?.text || "";
    });

  const names = bots.map((b) => `@${b.name} (${b.id})`).join(", ");
  const rosterLine = `Group "${g.name}". Bots present: ${names}. You can address each other by name with @name.`;
  const convo = `group_${gid}`;

  const targets = targetBotId ? bots.filter((b) => b.id === targetBotId) : bots;
  let botTurns = 0;
  const transcript = [];
  const cap = g.botTurnCap ?? 10;

  // Round 1: everyone receives the message in parallel and works on it.
  const firsts = await Promise.all(
    targets.map(async (b) => {
      const prompt =
        `${rosterLine}\n\n` +
        `Jett wrote to the whole group:\n"""${text}"""\n\n` +
        `Do your part. If the task splits, say which part you take and hand the rest to a @teammate. If you need something only another bot knows, ask them with bot_message. Answer to the group; be concise.`;
      const r = await sendToBot(b.id, prompt, { conversationId: convo, groupId: gid });
      const reply = lastAssistantText(b.id, convo);
      if (r.ok && reply) groupStore().append(gid, { kind: "bot", bot: b.id, text: reply, at: new Date().toISOString() });
      transcript.push({ bot: b.id, ok: r.ok });
      return { bot: b.id, reply, ...r };
    })
  );

  // Round 2+: let bots react to each other, capped so bot-only turns can't loop.
  if (!targetBotId && bots.length > 1) {
    let lastText = text;
    while (botTurns < cap) {
      botTurns++;
      const responder = bots[botTurns % bots.length];
      const others = bots.filter((b) => b.id !== responder.id).map((b) => `@${b.name}`).join(", ");
      const prompt =
        `${rosterLine}\n\n` +
        `Newest group message:\n"""${lastText.slice(0, 1500)}"""\n\n` +
        `If you have something to add (a correction, a result, a handoff to ${others}), say it briefly. ` +
        `If the group's work on this is done, reply exactly: DONE — nothing to add.`;
      const r = await sendToBot(responder.id, prompt, { conversationId: convo, groupId: gid });
      const msgs = lastAssistantText(responder.id, convo) || "";
      if (!r.ok || /DONE — nothing to add/.test(msgs)) break;
      lastText = msgs || lastText;
      groupStore().append(gid, { kind: "bot", bot: responder.id, text: lastText, at: new Date().toISOString() });
    }
    if (botTurns >= cap) {
      const entry = { kind: "system", text: `Paused: bot-only turn cap (${cap}) reached. Waiting for Jett.`, at: new Date().toISOString() };
      groupStore().append(gid, entry);
      hooks.emit?.({ kind: "group-system", groupId: gid, ...entry });
    }
  }
  return { ok: true, bots: firsts };
}

export const groupApi = api;
