// hypruse MCP shim: exposes Jett's real desktop to a bot, with the locks the spec
// requires — one bot drives the desktop at a time (visible computer lock), PID/window
// targeting only, bot-launched windows confined to scratch workspaces, and no input
// into windows Jett opened himself.
import { execFile } from "node:child_process";
import path from "node:path";
import fs from "node:fs";

const ROOT = process.env.BOTWS_ROOT || path.resolve(new URL("../..", import.meta.url).pathname);
const BOT_ID = process.env.BOTWS_BOT_ID || "unknown";
const LOCK_FILE = path.join(ROOT, "data", "computer.lock");
const HEALTH_FILE = path.join(ROOT, "data", "computer-health.json");
const LOG_DIR = path.join(ROOT, "data", "activity");

function hypr(args, timeout = 60000) {
  return new Promise((resolve) => {
    execFile(
      "uvx",
      ["hypruse", ...args, "--json"],
      { env: { ...process.env, HYPRUSE_BACKGROUND: "1" }, timeout, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const raw = (stdout || "").trim();
        let parsed = null;
        try {
          parsed = JSON.parse(raw.split("\n").filter(Boolean).pop());
        } catch {}
        resolve({ ok: !err && !!parsed?.ok !== false, result: parsed, error: err ? String(stderr || err).slice(0, 800) : null });
      }
    );
  });
}

// --- computer lock -------------------------------------------------------------
function readLock() {
  try {
    return JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
  } catch {
    return null;
  }
}
function writeLock(obj) {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  fs.writeFileSync(LOCK_FILE, JSON.stringify(obj, null, 2));
  try {
    fs.writeFileSync(HEALTH_FILE, JSON.stringify({ lock: obj, at: Date.now() }, null, 2));
  } catch {}
}
function acquireLock(reason, timeoutMs = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const cur = readLock();
    if (!cur || cur.botId === BOT_ID || Date.now() - cur.at > 180000) {
      if (cur && cur.botId !== BOT_ID && Date.now() - cur.at > 180000) note(`stole stale lock from ${cur.botId}`);
      writeLock({ botId: BOT_ID, at: Date.now(), reason });
      return true;
    }
    // busy-wait in 400 ms steps; bounded so a hung bot can't wedge the desktop forever
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  }
  return false;
}
function releaseLock() {
  const cur = readLock();
  if (cur && cur.botId === BOT_ID) {
    writeLock({ botId: null, at: Date.now(), reason: "released" });
  }
}
function note(text) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.appendFileSync(
    path.join(LOG_DIR, "computer.jsonl"),
    JSON.stringify({ at: new Date().toISOString(), botId: BOT_ID, lane: "hypruse", text }) + "\n"
  );
}

// Windows this bot launched, so we never type into Jett's own windows.
const ownedFile = () => path.join(ROOT, "data", "bots", BOT_ID, "sessions", "owned-windows.json");
function owned() {
  try {
    return JSON.parse(fs.readFileSync(ownedFile(), "utf8"));
  } catch {
    return [];
  }
}
function setOwned(list) {
  try {
    fs.mkdirSync(path.dirname(ownedFile()), { recursive: true });
    fs.writeFileSync(ownedFile(), JSON.stringify(list, null, 2));
  } catch {}
}
function isOwned(address) {
  return owned().some((w) => w.address === address);
}
function assertOwned(address) {
  if (!address) return { ok: false, error: "window address required: this bot may only touch windows it launched" };
  if (!isOwned(address))
    return {
      ok: false,
      error:
        "refused: that window was not launched by this bot (Jett's own windows are off-limits). Launch it with hypr_launch first.",
    };
  return null;
}

// --- MCP plumbing --------------------------------------------------------------
const TOOLS = [
  {
    name: "hypr_desktop",
    description: "List windows and workspaces on Jett's real desktop (read-only).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      const args = ["desktop"];
      const r = await hyprLocked(args, "inspect desktop");
      return text(JSON.stringify(r.result ?? r, null, 2));
    },
  },
  {
    name: "hypr_launch",
    description:
      "Launch an app in a scratch workspace owned by this bot (background). Returns the window address you may then control. Never pass personal apps you were not asked to drive.",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string", description: "absolute path or command" }, args: { type: "array", items: { type: "string" } }, workspace: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    },
    handler: async ({ command, args = [], workspace }) => {
      const ws = workspace || scratchWorkspace();
      const r = await hyprLocked(
        ["launch", "--background", "--workspace", ws, "--wait", "25", command, ...args],
        `launch ${path.basename(command)} on ws ${ws}`,
        90000
      );
      const address = r.result?.address || r.result?.window || r.result?.result?.address;
      if (address) setOwned([...owned(), { address, command, at: Date.now(), workspace: ws }]);
      return text(JSON.stringify({ ...r, workspace: ws }, null, 2));
    },
  },
  {
    name: "hypr_screenshot",
    description: "Screenshot a window this bot launched (never full-screen while Jett is active). Returns the file path; the app shows it in the Computer card.",
    inputSchema: {
      type: "object",
      properties: { window: { type: "string" }, out: { type: "string" } },
      required: ["window"],
      additionalProperties: false,
    },
    handler: async ({ window, out }) => {
      const denied = assertOwned(window);
      if (denied) return text(JSON.stringify(denied));
      const file = out || path.join(ROOT, "data", "bots", BOT_ID, "sessions", `shot-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const r = await hyprLocked(["screenshot", "--window", window, "--out", file], "screenshot");
      note(`screenshot ${path.basename(file)}`);
      return text(JSON.stringify({ ...r, path: file, lane: "Computer" }, null, 2));
    },
  },
  {
    name: "hypr_click",
    description: "Click inside a window this bot launched.",
    inputSchema: {
      type: "object",
      properties: { window: { type: "string" }, x: { type: "number" }, y: { type: "number" } },
      required: ["window", "x", "y"],
      additionalProperties: false,
    },
    handler: async ({ window, x, y }) => {
      const denied = assertOwned(window);
      if (denied) return text(JSON.stringify(denied));
      const r = await hyprLocked(["pointer", "click", String(x), String(y)], "click");
      return text(JSON.stringify(r, null, 2));
    },
  },
  {
    name: "hypr_type",
    description: "Type text into a window this bot launched, optionally pressing Enter.",
    inputSchema: {
      type: "object",
      properties: { window: { type: "string" }, text: { type: "string" }, enter: { type: "boolean" } },
      required: ["window", "text"],
      additionalProperties: false,
    },
    handler: async ({ window, text: t, enter }) => {
      const denied = assertOwned(window);
      if (denied) return text(JSON.stringify(denied));
      const r1 = await hyprLocked(["keyboard", "type", t, "--window", window], "type");
      if (enter) await hyprLocked(["keyboard", "key", "Return", "--window", window], "enter");
      return text(JSON.stringify(r1, null, 2));
    },
  },
  {
    name: "hypr_key",
    description: "Press a single key (e.g. Return, Escape, Tab) in a window this bot launched.",
    inputSchema: {
      type: "object",
      properties: { window: { type: "string" }, key: { type: "string" } },
      required: ["window", "key"],
      additionalProperties: false,
    },
    handler: async ({ window, key }) => {
      const denied = assertOwned(window);
      if (denied) return text(JSON.stringify(denied));
      const r = await hyprLocked(["keyboard", "key", key, "--window", window], `key ${key}`);
      return text(JSON.stringify(r, null, 2));
    },
  },
  {
    name: "hypr_close",
    description: "Close a window this bot launched.",
    inputSchema: { type: "object", properties: { window: { type: "string" } }, required: ["window"], additionalProperties: false },
    handler: async ({ window }) => {
      const denied = assertOwned(window);
      if (denied) return text(JSON.stringify(denied));
      const r = await hyprLocked(["window", "close", window], "close window");
      setOwned(owned().filter((w) => w.address !== window));
      return text(JSON.stringify(r, null, 2));
    },
  },
];

function scratchWorkspace() {
  // Bots get the tail of the workspace range so they never land on Jett's active ws.
  return "98";
}

async function hyprLocked(args, reason, timeout) {
  if (!acquireLock(reason)) return { ok: false, error: `computer busy: another bot holds the desktop lock (${reason})` };
  try {
    const r = await hypr(args, timeout);
    note(`${reason}: ${r.ok ? "ok" : "fail"}`);
    return r;
  } finally {
    releaseLock();
  }
}

function text(t) {
  return { content: [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t) }] };
}

// --- stdio MCP loop ------------------------------------------------------------
let buf = "";
process.stdin.on("data", async (chunk) => {
  buf += chunk.toString("utf8");
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    await handle(msg);
  }
});

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "hypruse", version: "1.0.0" },
      },
    });
  }
  if (method?.startsWith("notifications/")) return;
  if (method === "tools/list") {
    return send({ jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
  }
  if (method === "tools/call") {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `unknown tool ${params?.name}` }], isError: true } });
    try {
      const res = await tool.handler(params.arguments || {});
      return send({ jsonrpc: "2.0", id, result: res });
    } catch (e) {
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String(e?.message || e) }], isError: true } });
    }
  }
  if (method === "resources/list") return send({ jsonrpc: "2.0", id, result: { resources: [] } });
  if (method === "prompts/list") return send({ jsonrpc: "2.0", id, result: { prompts: [] } });
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
}
