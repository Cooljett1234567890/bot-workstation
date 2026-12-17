// botnet MCP: lets any bot DM any other bot, and list the roster. Messages are never
// hidden: every DM is written to both bots' conversation logs and broadcast to the UI.
// This server talks to the app core over localhost so the app stays the single writer.
const CORE = process.env.BOTWS_CORE || "http://127.0.0.1:" + (process.env.BOTWS_PORT || "7787");
const BOT_ID = process.env.BOTWS_BOT_ID || "unknown";

const TOOLS = [
  {
    name: "bot_roster",
    description: "List the other bots on this workstation (name, role summary, model, live status). Use this before deciding who to ask for something.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => text(JSON.stringify(await call("/api/roster", {}))),
  },
  {
    name: "bot_message",
    description:
      "Send a direct message to ONE other bot and get its reply. Use it to ask a question, request something from that bot's memory, or hand off a task. The other bot answers from its own memory and tools; you never read its files.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "bot id or name" },
        message: { type: "string" },
        wait_seconds: { type: "number", description: "max wait for a reply (default 180)" },
      },
      required: ["to", "message"],
      additionalProperties: false,
    },
    handler: async ({ to, message, wait_seconds = 180 }) => {
      const r = await call("/api/bot-message", { from: BOT_ID, to, message, waitSeconds: wait_seconds }, (wait_seconds + 30) * 1000);
      return text(typeof r === "string" ? r : JSON.stringify(r, null, 2));
    },
  },
  {
    name: "bot_recall",
    description: "Ask another bot what it knows about a topic (a read-only query against that bot's memory, answered by the bot itself).",
    inputSchema: {
      type: "object",
      properties: { bot: { type: "string" }, topic: { type: "string" } },
      required: ["bot", "topic"],
      additionalProperties: false,
    },
    handler: async ({ bot, topic }) => {
      const r = await call("/api/bot-message", {
        from: BOT_ID,
        to: bot,
        message: `[memory query] What do you know about: ${topic}? Answer only from your own memory; say so if you do not know.`,
        waitSeconds: 150,
      });
      return text(typeof r === "string" ? r : JSON.stringify(r, null, 2));
    },
  },
];

function text(t) {
  return { content: [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t) }] };
}

async function call(pathname, body, timeoutMs = 30000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(CORE + pathname, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    return await res.json();
  } catch (e) {
    return { error: String(e?.message || e) };
  } finally {
    clearTimeout(t);
  }
}

let buf = "";
process.stdin.on("data", async (chunk) => {
  buf += chunk.toString("utf8");
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try {
      await handle(JSON.parse(line));
    } catch {}
  }
});
function send(o) {
  process.stdout.write(JSON.stringify(o) + "\n");
}
async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize")
    return send({
      jsonrpc: "2.0",
      id,
      result: { protocolVersion: params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "botnet", version: "1.0.0" } },
    });
  if (method?.startsWith("notifications/")) return;
  if (method === "tools/list")
    return send({ jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
  if (method === "tools/call") {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "unknown tool" }], isError: true } });
    try {
      return send({ jsonrpc: "2.0", id, result: await tool.handler(params.arguments || {}) });
    } catch (e) {
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String(e?.message || e) }], isError: true } });
    }
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
}
