// Integration tests for the core HTTP API: broker auth, vault-scoped listing,
// approvals policy, delivery echo reconciliation, and vault-backed voice config.
// Spawns the real core on a free localhost port with a throwaway BOTWS_DATA.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

const REPO = path.resolve(import.meta.dirname, "..");
const KEY = crypto.randomBytes(32);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

async function boot(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-srv-data-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-srv-home-"));
  fs.mkdirSync(path.join(dataDir, "vault"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, "vault", "key"), KEY, { mode: 0o600 });
  const port = await freePort();
  const log = [];
  const child = spawn(process.execPath, ["core/server.mjs"], {
    cwd: REPO,
    env: {
      ...process.env,
      BOTWS_DATA: dataDir,
      BOTWS_PORT: String(port),
      BOTWS_NO_TAILNET_BIND: "1",
      BOTWS_VAULT_DISABLE_SECRET_TOOL: "1",
      BOTWS_APPROVAL_TIMEOUT_MS: "150",
      HOME: homeDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => log.push(d.toString()));
  child.stderr.on("data", (d) => log.push(d.toString()));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) { ready = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  if (!ready) {
    child.kill("SIGKILL");
    throw new Error(`core did not start:\n${log.join("")}`);
  }
  t.after(async () => {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((r) => child.once("exit", r)),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
    try { child.kill("SIGKILL"); } catch {}
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  async function api(method, p, body, headers = {}) {
    const res = await fetch(base + p, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  }
  return { base, dataDir, homeDir, port, api, child, log };
}

function brokerToken(botId) {
  return crypto.createHmac("sha256", KEY).update(`bot-broker:${botId}`).digest("base64url");
}

test("vault broker auth, allowlist-scoped listing, approvals policy, voice->vault", async (t) => {
  const s = await boot(t);
  const created = await s.api("POST", "/api/bots", { name: "Vault Bot" });
  assert.equal(created.status, 200);
  const botId = created.json.bot.id;
  const patched = await s.api("PATCH", `/api/bots/${botId}`, { vault: ["API_KEY"], approvals: "auto" });
  assert.equal(patched.status, 200);

  const SECRET = "DUMMY-BROKER-SECRET-1";
  const OTHER = "DUMMY-OTHER-SECRET-2";
  assert.equal((await s.api("POST", "/api/vault", { name: "API_KEY", value: SECRET })).status, 200);
  assert.equal((await s.api("POST", "/api/vault", { name: "OTHER_KEY", value: OTHER })).status, 200);

  // Desktop listing shows names only, never values.
  const desktop = await s.api("GET", "/api/vault");
  assert.equal(desktop.status, 200);
  assert.deepEqual(desktop.json.secrets.map((x) => x.name).sort(), ["API_KEY", "OTHER_KEY"]);
  assert.ok(!desktop.text.includes(SECRET) && !desktop.text.includes(OTHER));

  // Broker route rejects missing or wrong credentials with 401.
  const noAuth = await s.api("POST", "/api/vault/use", { botId, name: "API_KEY", action: { type: "exec", template: "echo" } });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json.error, "broker authentication required");
  const badAuth = await s.api("POST", "/api/vault/use", { botId, name: "API_KEY", action: { type: "exec", template: "echo" } }, {
    "x-botws-bot-id": botId, "x-botws-bot-token": "not-the-token",
  });
  assert.equal(badAuth.status, 401);
  const wrongBot = await s.api("POST", "/api/vault/use", { botId, name: "API_KEY", action: { type: "exec", template: "echo" } }, {
    "x-botws-bot-id": botId, "x-botws-bot-token": brokerToken("bot_someone_else"),
  });
  assert.equal(wrongBot.status, 401);

  // Valid broker token passes auth; the missing template error comes from the broker.
  const token = brokerToken(botId);
  const okAuth = await s.api("POST", "/api/vault/use", { botId, name: "API_KEY", action: { type: "exec", template: "echo" } }, {
    "x-botws-bot-id": botId, "x-botws-bot-token": token,
  });
  assert.equal(okAuth.status, 400);
  assert.match(okAuth.json.error, /template not found/);
  assert.doesNotMatch(okAuth.json.error, /broker authentication/);
  assert.ok(!okAuth.text.includes(SECRET));

  // Bot-authenticated listing is filtered to the bot's allowlist.
  const botList = await s.api("GET", "/api/vault", undefined, { "x-botws-bot-id": botId, "x-botws-bot-token": token });
  assert.equal(botList.status, 200);
  assert.deepEqual(botList.json.secrets.map((x) => x.name), ["API_KEY"]);
  const botListBad = await s.api("GET", "/api/vault", undefined, { "x-botws-bot-id": botId, "x-botws-bot-token": "nope" });
  assert.equal(botListBad.status, 401);

  // Approvals policy: auto allows, never denies, ask waits then default-denies.
  const allowRes = await s.api("POST", "/api/approvals/request", { botId, tool: "bash", title: "run" });
  assert.equal(allowRes.status, 200);
  assert.equal(allowRes.json.decision, "allow");
  assert.equal(allowRes.json.policy, "auto");
  await s.api("PATCH", `/api/bots/${botId}`, { approvals: "never" });
  const denyRes = await s.api("POST", "/api/approvals/request", { botId, tool: "bash", title: "run" });
  assert.equal(denyRes.json.decision, "deny");
  assert.equal(denyRes.json.policy, "never");
  await s.api("PATCH", `/api/bots/${botId}`, { approvals: "ask" });
  const t0 = Date.now();
  const askRes = await s.api("POST", "/api/approvals/request", { botId, tool: "bash", title: "run" });
  assert.equal(askRes.json.decision, "deny");
  assert.equal(askRes.json.policy, "ask");
  assert.ok(Date.now() - t0 >= 100, "ask policy waits for the timeout before denying");

  // Voice key is written to the vault, never left in voice.json.
  const VOICE = "DUMMY-VOICE-SECRET-9";
  const voiceSet = await s.api("POST", "/api/voice/config", { groqApiKey: VOICE });
  assert.equal(voiceSet.status, 200);
  assert.equal(voiceSet.json.hasGroqKey, true);
  assert.equal(voiceSet.json.keySource, "vault");
  const voiceRaw = fs.readFileSync(path.join(s.dataDir, "voice.json"), "utf8");
  assert.ok(!voiceRaw.includes(VOICE));
  const vaultRaw = fs.readFileSync(path.join(s.dataDir, "vault", "vault.json"), "utf8");
  assert.ok(!vaultRaw.includes(VOICE));
  const voiceGet = await s.api("GET", "/api/voice/config");
  assert.equal(voiceGet.json.keySource, "vault");
  assert.ok(!voiceGet.text.includes(VOICE));
  // Clearing removes it from the vault too.
  const cleared = await s.api("POST", "/api/voice/config", { clearGroqKey: true });
  assert.equal(cleared.json.hasGroqKey, false);
});

test("delivery retry reconciles an echoed user message without double dispatch", async (t) => {
  const s = await boot(t);
  const created = await s.api("POST", "/api/bots", { name: "Delivery Bot" });
  const botId = created.json.bot.id;
  const convDir = path.join(s.dataDir, "bots", botId, "conversations");
  fs.mkdirSync(convDir, { recursive: true });
  const deliveryId = "dlv_echo_test_1";
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(convDir, "c_echo.jsonl"), [
    JSON.stringify({ id: "um_1", role: "user", text: "hello once", at: now, conversationId: "c_echo", deliveryId }),
    JSON.stringify({ id: "am_1", role: "assistant", text: "hi back", at: now, conversationId: "c_echo" }),
  ].join("\n") + "\n");

  const sent = await s.api("POST", "/api/send", { id: deliveryId, botId, text: "hello once", conversationId: "c_echo" });
  assert.equal(sent.status, 200);
  let rec = null;
  for (let i = 0; i < 60; i++) {
    const got = await s.api("GET", `/api/deliveries/${deliveryId}?botId=${botId}`);
    rec = got.json?.delivery;
    if (rec && ["replied", "failed"].includes(rec.state)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(rec, "delivery record exists");
  assert.equal(rec.state, "replied");
  assert.equal(rec.replyMessageId, "am_1");
  // Exactly one user bubble with that delivery id (no duplicate dispatch).
  const lines = fs.readFileSync(path.join(convDir, "c_echo.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.filter((m) => m.role === "user" && m.deliveryId === deliveryId).length, 1);
  assert.equal(lines.length, 2);
  // Re-posting the same id answers duplicate without changing state or adding bubbles.
  const again = await s.api("POST", "/api/send", { id: deliveryId, botId, text: "hello once", conversationId: "c_echo" });
  assert.equal(again.json.duplicate, true);
  assert.equal(again.json.record.state, "replied");
  const lines2 = fs.readFileSync(path.join(convDir, "c_echo.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines2.length, 2);
});

test("MCP wiring resolves $NAME env refs from the vault", async (t) => {
  const s = await boot(t);
  const SECRET = "DUMMY-MCP-SECRET-7";
  assert.equal((await s.api("POST", "/api/vault", { name: "MCP_TOKEN", value: SECRET })).status, 200);
  // The vault singleton persists lazily; ensure the vault file exists via listing.
  await s.api("GET", "/api/vault");
  fs.writeFileSync(path.join(s.dataDir, "mcps.json"), JSON.stringify({
    mcpServers: {
      extra: { command: "x", args: [], env: { API_TOKEN: "$MCP_TOKEN", PLAIN: "plain-value" } },
      notPicked: { command: "y", args: [] },
    },
  }));
  const script = `
    import { wiringFor } from "./core/mcp.mjs";
    const servers = wiringFor({ id: "bot_x", mcps: ["extra"], computer: { hypruse: false, obscura: false, chrome: false } }, { obscura: "/tmp/bw-obscura" });
    console.log(JSON.stringify(servers));
  `;
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO,
      env: { ...process.env, BOTWS_DATA: s.dataDir, BOTWS_VAULT_DISABLE_SECRET_TOOL: "1", HOME: s.homeDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("close", (code) => code === 0 ? resolve(stdout) : reject(new Error(`mcp child failed: ${stderr}`)));
  });
  const servers = JSON.parse(out);
  assert.equal(servers.extra.env.API_TOKEN, SECRET);
  assert.equal(servers.extra.env.PLAIN, "plain-value");
  assert.equal(servers.notPicked, undefined);
  assert.equal(servers.vault.command, "node");
  assert.equal(servers.botnet.command, "node");
});

function rawGet(port, pathUrl) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    let buf = "";
    const done = (status) => { sock.destroy(); resolve({ status }); };
    sock.on("connect", () => sock.write(`GET ${pathUrl} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      const m = buf.match(/^HTTP\/1\.[01] (\d{3})/);
      if (m) done(Number(m[1]));
    });
    sock.on("error", reject);
    sock.setTimeout(3000, () => { sock.destroy(); reject(new Error("raw get timeout")); });
  });
}

function rawUpgrade(port, pathUrl, origin) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const req = [
      `GET ${pathUrl} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      ...(origin ? [`Origin: ${origin}`] : []),
      "\r\n",
    ].join("\r\n");
    const sock = net.connect(port, "127.0.0.1");
    let buf = "";
    const done = (status) => { sock.destroy(); resolve({ status }); };
    sock.on("connect", () => sock.write(req));
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      const m = buf.match(/^HTTP\/1\.[01] (\d{3})/);
      if (m) done(Number(m[1]));
    });
    sock.on("error", reject);
    sock.setTimeout(3000, () => { sock.destroy(); reject(new Error("upgrade timeout")); });
  });
}

test("drive-by browser surface is closed: cross-origin POST and WebSocket upgrades refused", async (t) => {
  const s = await boot(t);
  // A webpage drive-by POST (browsers always attach Origin on cross-site posts).
  const evil = await s.api("POST", "/api/bots", { name: "Evil" }, { origin: "http://evil.example" });
  assert.equal(evil.status, 403);
  assert.equal(evil.json.error, "cross-origin request blocked");
  // Same-origin (the desktop UI is served from this very origin) keeps working.
  const ok = await s.api("POST", "/api/bots", { name: "Local" }, { origin: `http://127.0.0.1:${s.port}` });
  assert.equal(ok.status, 200);
  // Native clients (no Origin header) keep working.
  const native = await s.api("POST", "/api/bots", { name: "Native" });
  assert.equal(native.status, 200);
  // WebSocket: the browser always sends Origin on the handshake — evil refused,
  // same-origin accepted, native (no Origin) accepted.
  const evilWs = await rawUpgrade(s.port, "/ws", "http://evil.example");
  assert.equal(evilWs.status, 403);
  const goodWs = await rawUpgrade(s.port, "/ws", `http://127.0.0.1:${s.port}`);
  assert.equal(goodWs.status, 101);
  const nativeWs = await rawUpgrade(s.port, "/ws", null);
  assert.equal(nativeWs.status, 101);
  // %-encoded dot segments cannot escape the /m surface: the WHATWG URL parser
  // normalizes %2e%2e away, so a tailnet client asking for /m/%2e%2e/app.js is
  // seen as /app.js and fails the tailnet allowlist. Raw-socket check pins that.
  const trav = await rawGet(s.port, "/m/%2e%2e/app.js");
  assert.equal(trav.status, 200); // localhost: normalized to /app.js, desktop surface
  const travDot = await rawGet(s.port, "/m/static/../../app.js");
  assert.notEqual(travDot.status, 500);
});
