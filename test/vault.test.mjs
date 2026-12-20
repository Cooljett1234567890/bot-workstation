import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createVault } from "../core/vault.mjs";
import { scrub } from "../core/util.mjs";

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "botws-vault-")); }
const SENTINEL = "sentinel-DO-NOT-LEAK-9f3a7c1b";

function makeVault(root, home, extra = {}) {
  return createVault({ dataDir: root, homeDir: home, disableSecretTool: true, httpAllowHosts: ["127.0.0.1"], ...extra });
}

test("set/list never exposes value; disk has zero plaintext hits and 0600", () => {
  const root = tmp(); const home = tmp();
  const v = makeVault(root, home);
  v.set("TEST_API_KEY", SENTINEL);
  assert.equal(v.has("TEST_API_KEY"), true);
  const names = v.names();
  assert.deepEqual(names, ["TEST_API_KEY"]);
  const listed = v.list();
  assert.equal(listed[0].name, "TEST_API_KEY");
  assert.ok(!JSON.stringify(listed).includes(SENTINEL));
  assert.ok(!JSON.stringify(v.status()).includes(SENTINEL));
  assert.equal(v.get("TEST_API_KEY"), SENTINEL);
  assert.equal(v.envText(), `TEST_API_KEY=${SENTINEL}\n`);
  const vaultFile = path.join(root, "vault", "vault.json");
  const raw = fs.readFileSync(vaultFile, "utf8");
  assert.ok(!raw.includes(SENTINEL));
  assert.ok(!raw.includes(Buffer.from(SENTINEL).toString("base64").slice(0, 8)));
  assert.equal(fs.statSync(vaultFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(root, "vault", "key")).mode & 0o777, 0o600);
  const env = JSON.parse(raw).entries.TEST_API_KEY;
  assert.equal(env.alg, "aes-256-gcm");
  assert.equal(Buffer.from(env.iv, "base64").length, 12);
  assert.equal(Buffer.from(env.tag, "base64").length, 16);
  assert.ok(v.getAllKeys === undefined);
  assert.throws(() => v.set("bad-name", "x"), /must match/);
});

test("AES-GCM tamper detection and file key status warning", () => {
  const root = tmp(); const home = tmp();
  const v = makeVault(root, home);
  v.set("K", "value-one");
  const p = path.join(root, "vault", "vault.json");
  const obj = JSON.parse(fs.readFileSync(p, "utf8"));
  const ct = Buffer.from(obj.entries.K.ct, "base64");
  ct[0] ^= 0xff;
  obj.entries.K.ct = ct.toString("base64");
  fs.writeFileSync(p, JSON.stringify(obj));
  const v2 = makeVault(root, home);
  assert.throws(() => v2.get("K"));
  const st = v2.status();
  assert.equal(st.ok, true);
  assert.equal(st.keySource, "file");
  assert.ok(st.warning && /key/i.test(st.warning));
  assert.equal(v2.scrubText(`x ${SENTINEL} y`), `x ${SENTINEL} y`);
});

test("allowlist refusal and broker http injects secret server-side, scrubs echo", async () => {
  const root = tmp(); const home = tmp();
  const v = makeVault(root, home);
  v.set("API_KEY", SENTINEL);
  v.set("OTHER", "other-secret-value-123");
  const bot = { id: "bot_a", vault: ["API_KEY"] };
  const denied = await v.useSecret({ botId: "bot_a", bot, name: "OTHER", action: { type: "http", url: "http://127.0.0.1:1/" }, why: "test" });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /allowlist/);

  let seenAuth = null;
  const server = http.createServer((req, res) => {
    seenAuth = req.headers.authorization;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ auth: seenAuth, leak: SENTINEL, other: "other-secret-value-123", hello: "world" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const r = await v.useSecret({ botId: "bot_a", bot, name: "API_KEY", why: "models list", action: { type: "http", method: "GET", url: `http://127.0.0.1:${port}/models` } });
    assert.equal(seenAuth, `Bearer ${SENTINEL}`);
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
    assert.ok(!JSON.stringify(r).includes(SENTINEL));
    assert.ok(!JSON.stringify(r).includes("other-secret-value-123"));
    assert.ok(r.body.includes("[REDACTED]"));
    assert.ok(r.body.includes("world"));
    assert.ok(v.list().find((s) => s.name === "API_KEY").lastUsedAt);
    // query injection
    let seenQuery = null;
    const s2 = http.createServer((req, res) => { seenQuery = req.url; res.end("ok"); });
    await new Promise((r2) => s2.listen(0, "127.0.0.1", r2));
    const port2 = s2.address().port;
    const rq = await v.useSecret({ botId: "bot_a", bot, name: "API_KEY", action: { type: "http", url: `http://127.0.0.1:${port2}/q`, inject: { in: "query", name: "key" } } });
    assert.ok(seenQuery.includes(`key=${encodeURIComponent(SENTINEL)}`));
    assert.ok(!JSON.stringify(rq).includes(SENTINEL));
    await new Promise((r3) => s2.close(r3));
  } finally {
    await new Promise((r) => server.close(r));
  }
  const audit = v.audit();
  assert.ok(audit.length >= 2);
  assert.ok(!JSON.stringify(audit).includes(SENTINEL));
  assert.ok(!fs.readFileSync(path.join(root, "vault", "audit.jsonl"), "utf8").includes(SENTINEL));
});

test("broker http blocks loopback/private destinations unless explicitly allowlisted", async () => {
  const root = tmp(); const home = tmp();
  // Default vault: no allowlist configured -> loopback and private ranges blocked.
  const v = createVault({ dataDir: root, homeDir: home, disableSecretTool: true });
  v.set("API_KEY", SENTINEL);
  const bot = { id: "bot_a", vault: ["API_KEY"] };
  for (const target of [
    "http://127.0.0.1:7787/api/bots",
    "http://localhost:7787/",
    "http://[::1]:7787/",
    "http://10.0.0.5/",
    "http://172.16.4.2/",
    "http://192.168.1.9/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
  ]) {
    const r = await v.useSecret({ botId: "bot_a", bot, name: "API_KEY", action: { type: "http", url: target } });
    assert.equal(r.ok, false, target);
    assert.match(r.error, /blocked|https|allowed|bad url/i, target);
  }
  const insecure = await v.useSecret({ botId: "bot_a", bot, name: "API_KEY", action: { type: "http", url: "http://example.com/" } });
  assert.equal(insecure.ok, false);
  assert.match(insecure.error, /https/i);
  // Explicitly allowlisted loopback is not rejected by the SSRF guard (the
  // request itself may still fail to connect, which is fine here).
  const v2 = makeVault(tmp(), tmp());
  v2.set("API_KEY", SENTINEL);
  const allowed = await v2.useSecret({ botId: "bot_a", bot, name: "API_KEY", action: { type: "http", url: "http://127.0.0.1:1/", timeoutMs: 1000 } });
  assert.equal(allowed.ok, false);
  assert.doesNotMatch(String(allowed.error || ""), /blocked/i);
});

test("broker exec injects env only, scrubs stdout/stderr, enforces workspace cwd", async () => {
  const root = tmp(); const home = tmp();
  const v = makeVault(root, home);
  v.set("API_KEY", SENTINEL);
  const bot = { id: "bot_a", vault: ["API_KEY"] };
  const r = await v.useSecret({
    botId: "bot_a", bot, name: "API_KEY", why: "print test",
    action: { type: "exec", command: process.execPath, args: ["-e", "console.log('out:' + process.env.API_KEY); console.error('err:' + process.env.API_KEY)"] },
  });
  assert.equal(r.ok, true);
  assert.ok(!r.stdout.includes(SENTINEL));
  assert.ok(!r.stderr.includes(SENTINEL));
  assert.ok(r.stdout.includes("[REDACTED]"));
  const escape = await v.useSecret({
    botId: "bot_a", bot, name: "API_KEY",
    action: { type: "exec", command: process.execPath, args: ["-e", "0"], cwd: "../../.." },
  });
  assert.equal(escape.ok, false);
  assert.match(escape.error, /outside/);
  const other = await v.useSecret({
    botId: "bot_a", bot, name: "API_KEY",
    action: { type: "exec", command: "cat", args: ["/tmp/data/bots/bot_b/lane.env"] },
  });
  assert.equal(other.ok, false);
  assert.match(other.error, /isolation guard/);
});

test("global scrub() redacts registered vault values", () => {
  const root = tmp(); const home = tmp();
  const v = makeVault(root, home);
  v.set("SENTINEL_KEY", SENTINEL);
  try {
    assert.ok(scrub(`before ${SENTINEL} after`).includes("[REDACTED]"));
    assert.ok(!scrub(`before ${SENTINEL} after`).includes(SENTINEL));
  } finally {
    v._unregister?.();
  }
});

test("migration imports lane.env, bot.json, data json and external env; removes data plaintext; leaves external; backups encrypted", () => {
  const root = tmp(); const home = tmp();
  fs.mkdirSync(path.join(root, "bots", "bot_a"), { recursive: true });
  fs.writeFileSync(path.join(root, "bots", "bot_a", "lane.env"), `TOKENROUTER_API_KEY=${SENTINEL}\n# comment\nOTHER_KEY=other-dummy-2\n`);
  fs.writeFileSync(path.join(root, "bots", "bot_a", "bot.json"), JSON.stringify({ id: "bot_a", name: "A", apiKey: "BOTJSON-SENTINEL-3", vault: ["TOKENROUTER_API_KEY"] }, null, 2));
  fs.writeFileSync(path.join(root, "voice.json"), JSON.stringify({ groqApiKey: "VOICE-SENTINEL-4", voice: "x" }, null, 2));
  fs.writeFileSync(path.join(root, "mobile.json"), JSON.stringify({ enabled: true, tokens: [{ id: "tok_1", tokenHash: "ab".repeat(32), label: "Phone" }], codes: [] }, null, 2));
  fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
  fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config", "opencode", "env"), `EXT_API_KEY=EXT-SENTINEL-5\n`);
  fs.writeFileSync(path.join(home, ".hermes", ".env"), `HERMES_TOKEN=HERMES-SENTINEL-6\n`);
  const v = makeVault(root, home);
  const res = v.migrate();
  assert.ok(res.imported.includes("TOKENROUTER_API_KEY"));
  assert.ok(res.imported.includes("API_KEY"));
  assert.ok(res.imported.includes("GROQ_API_KEY"));
  assert.ok(res.removed.some((p) => p.endsWith("lane.env")));
  assert.ok(res.removed.some((p) => p.endsWith("bot.json")));
  assert.ok(res.removed.some((p) => p.endsWith("voice.json")));
  assert.ok(res.external.includes("EXT_API_KEY"));
  assert.ok(res.external.includes("HERMES_TOKEN"));
  assert.equal(fs.existsSync(path.join(root, "bots", "bot_a", "lane.env")), false);
  const botJson = fs.readFileSync(path.join(root, "bots", "bot_a", "bot.json"), "utf8");
  assert.ok(!botJson.includes("BOTJSON-SENTINEL-3"));
  assert.ok(botJson.includes("vault"));
  const voice = JSON.parse(fs.readFileSync(path.join(root, "voice.json"), "utf8"));
  assert.equal(voice.groqApiKey, undefined);
  assert.equal(voice.voice, "x");
  const mobile = JSON.parse(fs.readFileSync(path.join(root, "mobile.json"), "utf8"));
  assert.equal(mobile.tokens[0].tokenHash, "ab".repeat(32));
  assert.equal(v.has("TOKEN_HASH"), false);
  assert.ok(fs.existsSync(path.join(home, ".config", "opencode", "env")));
  assert.ok(fs.existsSync(path.join(home, ".hermes", ".env")));
  assert.equal(v.get("TOKENROUTER_API_KEY"), SENTINEL);
  assert.equal(v.get("OTHER_KEY"), "other-dummy-2");
  assert.equal(v.get("API_KEY"), "BOTJSON-SENTINEL-3");
  assert.equal(v.get("GROQ_API_KEY"), "VOICE-SENTINEL-4");
  assert.ok(res.backupDir && fs.existsSync(res.backupDir));
  for (const f of fs.readdirSync(res.backupDir)) {
    const p = path.join(res.backupDir, f);
    const raw = fs.readFileSync(p, "utf8");
    assert.equal(fs.statSync(p).mode & 0o777, 0o600);
    for (const s of [SENTINEL, "BOTJSON-SENTINEL-3", "VOICE-SENTINEL-4", "other-dummy-2"]) assert.ok(!raw.includes(s), `backup leaked ${s}`);
  }
  // whole data dir has zero sentinel hits
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const f of walk(root)) {
    const buf = fs.readFileSync(f);
    for (const s of [SENTINEL, "BOTJSON-SENTINEL-3", "VOICE-SENTINEL-4", "other-dummy-2"]) {
      assert.ok(!buf.includes(s), `${f} leaked ${s}`);
      assert.ok(!buf.includes(Buffer.from(s).toString("base64").slice(0, 10)), `${f} leaked b64 of ${s}`);
    }
  }
  const again = v.migrate();
  assert.deepEqual(again.imported, []);
  assert.deepEqual(again.removed, []);
  const env = v.laneEnv();
  assert.equal(env.TOKENROUTER_API_KEY, SENTINEL);
  assert.equal(env.EXT_API_KEY, "EXT-SENTINEL-5");
  assert.equal(env.HERMES_TOKEN, "HERMES-SENTINEL-6");
});
