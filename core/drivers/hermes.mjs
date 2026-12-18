// Hermes bot driver: LIVE LINK, never a copy. Launches `hermes acp` with HERMES_HOME
// pointed at the existing profile, so soul, memory, skills, MCPs, provider chain and
// cron stay exactly where they are.
import fs from "node:fs";
import path from "node:path";
import { createAcpClient } from "../acp-client.mjs";
import { acpServersFor } from "../mcp.mjs";
import { ensure } from "../util.mjs";

export const meta = {
  id: "hermes",
  label: "Hermes bot (live profile)",
  kind: "harness",
  description: "Links an existing Hermes profile in place via `hermes acp`. No import, no memory drift.",
  acceptsModel: true,
};

const HERMES = process.env.HOME + "/.hermes";

export function scanProfiles() {
  const out = [];
  const push = (dir, name, root) => {
    const cfgPath = path.join(dir, "config.yaml");
    if (!fs.existsSync(cfgPath)) return;
    let soul = "";
    for (const cand of ["SOUL.md", "soul.md", "persona.md", "IDENTITY.md"]) {
      const p = path.join(dir, cand);
      if (fs.existsSync(p)) {
        soul = fs.readFileSync(p, "utf8");
        break;
      }
    }
    let model = "";
    try {
      const y = fs.readFileSync(cfgPath, "utf8");
      const m = y.match(/^\s*default:\s*(\S+)/m);
      const p = y.match(/^\s*provider:\s*(\S+)/m);
      model = [p?.[1], m?.[1]].filter(Boolean).join("/");
    } catch {}
    let gateway = null;
    try {
      const lock = JSON.parse(fs.readFileSync(path.join(dir, "gateway.lock"), "utf8"));
      gateway = lock.pid && isAlive(lock.pid) ? { pid: lock.pid, kind: lock.kind } : null;
    } catch {}
    out.push({
      name,
      home: dir,
      root,
      model,
      soulSummary: firstLines(soul, 3),
      gateway,
      hasCron: fs.existsSync(path.join(dir, "cron")),
      skills: fs.existsSync(path.join(dir, "skills")) ? fs.readdirSync(path.join(dir, "skills")) : [],
    });
  };
  if (fs.existsSync(HERMES)) push(HERMES, "default", true);
  const pdir = path.join(HERMES, "profiles");
  if (fs.existsSync(pdir)) {
    for (const d of fs.readdirSync(pdir, { withFileTypes: true })) {
      if (d.isDirectory()) push(path.join(pdir, d.name), d.name, false);
    }
  }
  return out;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function firstLines(t, n) {
  return (t || "")
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .filter(Boolean)
    .slice(0, n)
    .join(" · ");
}

export function create(ctx) {
  const { bot, paths, emit } = ctx;
  const home = bot.driver?.hermesHome || HERMES;
  let client = null;
  let status = "idle";
  let sessionId = null;
  let convo = null;
  let runText = "";

  function setStatus(s, detail) {
    status = s;
    emit({ type: "status", status: s, detail });
  }

  // Guard against double-driving: a running gateway already writes to this memory.
  function gatewayWarning() {
    try {
      const lock = JSON.parse(fs.readFileSync(path.join(home, "gateway.lock"), "utf8"));
      if (lock.pid && isAlive(lock.pid)) {
        return `Hermes gateway is already running for this profile (pid ${lock.pid}). Driving it from here means two writers on the same memory — the gateway's cron turns may interleave.`;
      }
    } catch {}
    return null;
  }

  async function ensureClient() {
    if (client) return client;
    setStatus("starting");
    const warn = gatewayWarning();
    if (warn) emit({ type: "notice", text: warn, level: "warn" });
    client = createAcpClient({
      command: "hermes",
      args: ["acp"],
      cwd: paths.workspace,
      env: { HERMES_HOME: home, BOTWS_BOT_ID: bot.id },
      // Inject the bot's MCP lanes (botnet/hypruse/obscura/chrome + data/mcps.json
      // picks) into the ACP session — without this, hermes bots ran with zero app tools.
      mcpServers: acpServersFor(bot, paths),
      onEvent: (u) => {
        // ACP streaming updates: agent_message_chunk / tool calls / thoughts
        if (u.sessionUpdate === "agent_message_chunk") {
          const t = u.content?.type === "text" ? u.content.text : "";
          if (t) {
            runText += t;
            emit({ type: "delta", messageId: "hermes-live", text: t });
          }
        } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
          emit({ type: "tool", state: u.status === "completed" ? "end" : "start", name: u.title || u.kind || "tool", input: u.rawInput, output: u.rawOutput });
        } else if (u.sessionUpdate === "agent_thought_chunk") {
          emit({ type: "thinking", text: u.content?.text || "" });
        } else if (u.sessionUpdate === "proc_exit") {
          setStatus("idle");
        }
      },
      log: ctx.log,
    });
    const init = await client.start();
    if (init?.error) {
      setStatus("error", `hermes acp failed: ${init.error.message}`);
      throw new Error(init.error.message);
    }
    await client.newSession(paths.workspace);
    emitState();
    setStatus("idle");
    return client;
  }

  function emitState() {
    const info = client?.info || {};
    emit({ type: "notice", text: `linked to Hermes profile at ${home}`, level: "info" });
    if (info.name) emit({ type: "driver", driver: { name: info.name, version: info.version } });
  }

  return {
    get status() {
      return status;
    },
    async send({ conversationId, text }) {
      convo = conversationId || convo;
      await ensureClient();
      setStatus("working");
      runText = "";
      emit({ type: "delta_start", messageId: "hermes-live" });
      const r = await client.prompt(sessionId, text);
      // Hermes streams text through onEvent -> UI deltas; finish the stream and emit
      // the authoritative persisted message (so DMs/groups/history see the reply).
      const textOut = r?.error ? `(hermes error: ${r.error.message})` : runText.trim() || "(no reply)";
      emit({ type: "assistant_done", messageId: "hermes-live" });
      emit({ type: "message", message: { id: `m_${Date.now().toString(36)}`, role: "assistant", text: textOut, at: new Date().toISOString() } });
      if (r?.error) setStatus("error", r.error.message);
      else setStatus("idle");
      return { ok: !r?.error };
    },
    async stop() {
      await client?.cancel();
      return { ok: true };
    },
    async setModel(model) {
      return client?.setModel(model);
    },
    async dispose() {
      await client?.dispose();
      client = null;
    },
    gatewayWarning,
  };
}
