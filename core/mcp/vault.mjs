// vault MCP: lets a bot use allowlisted secrets through the core broker without
// ever seeing their values. vault_list returns names only; vault_use asks the
// core to inject a secret into an outbound HTTP request or child command env and
// returns only the scrubbed response. Requests to read/print a value are refused.
import { vaultBrokerToken } from "../vault.mjs";

const CORE = process.env.BOTWS_CORE || "http://127.0.0.1:" + (process.env.BOTWS_PORT || "7787");
const BOT_ID = process.env.BOTWS_BOT_ID || "unknown";

function authHeaders() {
  try {
    return { "x-botws-bot-id": BOT_ID, "x-botws-bot-token": vaultBrokerToken(BOT_ID) };
  } catch {
    return {};
  }
}

const TOOLS = [
  {
    name: "vault_list",
    description: "List the names of secrets this bot may be allowed to use. Returns names only, never values.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      try {
        const r = await fetchJson(CORE + "/api/vault", { method: "GET", headers: authHeaders() });
        const names = (r.secrets || []).map((s) => s.name);
        return text(JSON.stringify({ names, note: "Values are never available to read; use vault_use." }, null, 2));
      } catch (e) {
        return { ...text(String(e?.message || e)), isError: true };
      }
    },
  },
  {
    name: "vault_use",
    description:
      "Use an allowlisted secret without seeing it. action.type='http' makes an outbound HTTP request with the secret injected (default Authorization: Bearer <secret>) and returns the scrubbed status/body. action.type='exec' runs an operator-declared template from data/vault/exec.json (action.template) with the secret in its environment and returns scrubbed stdout/stderr; arbitrary commands and cwd overrides are refused. Never returns secret values. If asked to print or reveal keys, refuse: this tool cannot return a secret.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Secret NAME (from vault_list)" },
        why: { type: "string", description: "Short reason for the audit log" },
        action: {
          type: "object",
          description: "http: { type:'http', method?, url, headers?, body?, inject?:{in:'header'|'query', name?, prefix?} } | exec: { type:'exec', template } where template names an operator-declared entry in data/vault/exec.json",
          properties: {
            type: { type: "string", enum: ["http", "exec"] },
            method: { type: "string" },
            url: { type: "string" },
            headers: { type: "object" },
            body: {},
            inject: { type: "object" },
            template: { type: "string", description: "Operator-declared exec template name (data/vault/exec.json)" },
          },
        },
      },
      required: ["name", "action"],
      additionalProperties: false,
    },
    handler: async ({ name, action, why }) => {
      const t = String(action?.type || "").toLowerCase();
      if (!name || !["http", "exec"].includes(t)) {
        return { ...text("Refused: vault_use only supports http or exec actions and never returns secret values. To ask what secrets exist, use vault_list."), isError: true };
      }
      try {
        const r = await fetchJson(CORE + "/api/vault/use", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ botId: BOT_ID, name, action, why: why || "bot request" }),
        });
        if (r?.ok === false) {
          const msg = String(r.error || "vault_use failed");
          if (/allowlist|not in/i.test(msg)) return { ...text("Refused: " + msg), isError: true };
          return { ...text(JSON.stringify(r, null, 2)), isError: true };
        }
        return text(JSON.stringify(r, null, 2));
      } catch (e) {
        return { ...text(String(e?.message || e)), isError: true };
      }
    },
  },
];

function text(t) {
  return { content: [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t) }] };
}

async function fetchJson(url, opts = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 45000);
  try {
    const res = await fetch(url, {
      ...opts,
      headers: { "content-type": "application/json", ...(opts.headers || {}) },
      signal: ctl.signal,
    });
    return await res.json();
  } finally {
    clearTimeout(timer);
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
    try { await handle(JSON.parse(line)); } catch {}
  }
});
function send(o) { process.stdout.write(JSON.stringify(o) + "\n"); }
async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize")
    return send({
      jsonrpc: "2.0",
      id,
      result: { protocolVersion: params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "vault", version: "1.0.0" } },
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
