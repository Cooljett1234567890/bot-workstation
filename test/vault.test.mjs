import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import dns from "node:dns";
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

test("broker http pins the validated DNS address into the socket lookup", async () => {
  const root = tmp(); const home = tmp();
  const v = makeVault(root, home, { httpAllowHosts: ["pinned.localhost"] });
  v.set("API_KEY", SENTINEL);
  const bot = { id: "bot_a", vault: ["API_KEY"] };
  let hostHeader = null;
  const server = http.createServer((req, res) => { hostHeader = req.headers.host; res.end("pinned-ok"); });
  await new Promise((r) => server.listen(0, "127.0.0.2", r));
  const port = server.address().port;
  const orig = dns.promises.lookup;
  dns.promises.lookup = async (host) => {
    assert.equal(host, "pinned.localhost");
    return [{ address: "127.0.0.2", family: 4 }];
  };
  try {
    const r = await v.useSecret({ botId: "bot_a", bot, name: "API_KEY", action: { type: "http", url: `http://pinned.localhost:${port}/pinned` } });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.body, "pinned-ok");
    assert.match(String(hostHeader), /^pinned\.localhost:/);
  } finally {
    dns.promises.lookup = orig;
    await new Promise((r) => server.close(r));
  }
});

test("broker exec is template-only, injects env only, scrubs output, confines cwd", async () => {
  const root = tmp(); const home = tmp();
  process.env.BW_LEAK_CANARY = "must-not-reach-child";
  const templates = {
    echo: {
      command: process.execPath,
      args: ["-e", "console.log('out:' + process.env.API_KEY); console.error('err:' + process.env.API_KEY); console.log('keys:' + Object.keys(process.env).sort().join(',')); console.log('cwd:' + process.cwd())"],
      envName: "API_KEY",
    },
    leaky: { command: process.execPath, args: ["-e", "0"], envName: "bad-name" },
    rel: { command: "node", args: ["-e", "0"], envName: "API_KEY" },
    other: { command: "/bin/cat", args: ["/tmp/data/bots/bot_b/lane.env"], envName: "API_KEY" },
  };
  try {
    const v = makeVault(root, home, { execTemplates: templates });
    v.set("API_KEY", SENTINEL);
    const bot = { id: "bot_a", vault: ["API_KEY"] };

    const arbitrary = await v.useSecret({
      botId: "bot_a", bot, name: "API_KEY",
      action: { type: "exec", command: process.execPath, args: ["-e", "console.log(process.env.API_KEY)"] },
    });
    assert.equal(arbitrary.ok, false);
    assert.match(arbitrary.error, /operator-declared template/);

    const r = await v.useSecret({ botId: "bot_a", bot, name: "API_KEY", why: "print test", action: { type: "exec", template: "echo" } });
    assert.equal(r.ok, true);
    assert.ok(!r.stdout.includes(SENTINEL));
    assert.ok(!r.stderr.includes(SENTINEL));
    assert.ok(r.stdout.includes("[REDACTED]"));
    assert.ok(r.stdout.includes("keys:"));
    assert.ok(!r.stdout.includes("BW_LEAK_CANARY"), "child must not inherit arbitrary parent env");
    const childKeys = (r.stdout.split("\n").find((l) => l.startsWith("keys:")) || "").slice(5).split(",");
    assert.ok(childKeys.includes("API_KEY"));
    assert.ok(childKeys.includes("BOTWS_BOT_ID"));
    assert.ok(r.stdout.includes(`cwd:${path.join(root, "bots", "bot_a", "workspace")}`));

    const missing = await v.useSecret({ botId: "bot_a", bot, name: "API_KEY", action: { type: "exec", template: "nope" } });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /template not found/);

    const rel = await v.useSecret({ botId: "bot_a", bot, name: "API_KEY", action: { type: "exec", template: "rel" } });
    assert.equal(rel.ok, false);
    assert.match(rel.error, /absolute path/);

    const badEnv = await v.useSecret({ botId: "bot_a", bot, name: "API_KEY", action: { type: "exec", template: "leaky" } });
    assert.equal(badEnv.ok, false);
    assert.match(badEnv.error, /invalid exec template envName/);

    const other = await v.useSecret({ botId: "bot_a", bot, name: "API_KEY", action: { type: "exec", template: "other" } });
    assert.equal(other.ok, false);
    assert.match(other.error, /isolation guard/);
  } finally {
    delete process.env.BW_LEAK_CANARY;
  }
  // Templates may also be declared by the operator on disk at data/vault/exec.json.
  const root2 = tmp(); const home2 = tmp();
  fs.mkdirSync(path.join(root2, "vault"), { recursive: true });
  fs.writeFileSync(path.join(root2, "vault", "exec.json"), JSON.stringify({
    templates: { plain: { command: process.execPath, args: ["-e", "console.log('ok:' + (process.env.TOKEN === process.env.DUMMY ? 'same' : 'set'))"], envName: "DUMMY" } },
  }));
  const v2 = makeVault(root2, home2);
  v2.set("DUMMY", "dummy-template-value");
  const disk = await v2.useSecret({ botId: "bot_a", bot: { id: "bot_a", vault: ["DUMMY"] }, name: "DUMMY", action: { type: "exec", template: "plain" } });
  assert.equal(disk.ok, true);
  assert.match(disk.stdout, /ok:set/);
});

test("broker token is deterministic per bot and allowlist supports wildcard", async () => {
  const root = tmp(); const home = tmp();
  const v = makeVault(root, home);
  v.set("A_KEY", "dummy-a");
  v.set("B_KEY", "dummy-b");
  const t1 = v.brokerToken("bot_a");
  const t2 = v.brokerToken("bot_a");
  const t3 = v.brokerToken("bot_b");
  assert.equal(t1, t2);
  assert.notEqual(t1, t3);
  assert.match(t1, /^[A-Za-z0-9_-]{43}$/);
  const all = await v.useSecret({ botId: "bot_wild", bot: { id: "bot_wild", vault: ["*"] }, name: "B_KEY", action: { type: "exec" } });
  // allowlist accepted B_KEY (fails later for missing template, not allowlist)
  assert.doesNotMatch(String(all.error || ""), /allowlist/);
  const allowed = v.allowlistFor({ id: "bot_x", vault: ["A_KEY"] });
  const filtered = v.list().filter((x) => allowed.includes(x.name));
  assert.deepEqual(filtered.map((x) => x.name), ["A_KEY"]);
  assert.deepEqual(v.allowlistFor({ id: "bot_y", vault: ["*"] }).sort(), ["A_KEY", "B_KEY"]);
});

test("scrubText redacts encoded forms (base64, base64url, hex, url-encoded, short values)", () => {
  const root = tmp(); const home = tmp();
  const v = makeVault(root, home);
  const secret = "encoded-secret-value-77";
  v.set("ENC_KEY", secret);
  v.set("SHORT_KEY", "xy");
  try {
    const b64 = Buffer.from(secret, "utf8").toString("base64");
    const b64url = Buffer.from(secret, "utf8").toString("base64url");
    const hex = Buffer.from(secret, "utf8").toString("hex");
    const url = encodeURIComponent(secret + "/+=");
    v.set("SLASH_KEY", secret + "/+=");
    for (const form of [secret, b64, b64.replace(/=+$/, ""), b64url, hex, Buffer.from(secret + "/+=").toString("hex"), url, encodeURIComponent(secret + "/+=")]) {
      const out = scrub(`prefix ${form} suffix`);
      assert.ok(!out.includes(form), `leaked form ${form}`);
    }
    const out2 = v.scrubText ? v.scrubText("value=xy") : scrub("value=xy");
    assert.equal(out2, "value=[REDACTED]");
  } finally {
    v._unregister?.();
  }
});

test("migration reports conflicts without clobbering, scopes bot secrets, keeps mcps refs", () => {
  const root = tmp(); const home = tmp();
  fs.mkdirSync(path.join(root, "bots", "bot_c"), { recursive: true });
  fs.writeFileSync(path.join(root, "bots", "bot_c", "lane.env"), `SHARED_KEY=from-lane\nFRESH_KEY=fresh-dummy\n`);
  fs.writeFileSync(path.join(root, "bots", "bot_c", "bot.json"), JSON.stringify({ id: "bot_c", name: "C", apiKey: "BOTJSON-C-DUMMY", vault: [] }, null, 2));
  fs.writeFileSync(path.join(root, "mcps.json"), JSON.stringify({ mcpServers: { extra: { command: "x", env: { API_TOKEN: "MCP-DUMMY-TOKEN", PLAIN: "visible" } } } }, null, 2));
  const v = makeVault(root, home);
  v.set("BOT_BOT_C_SHARED_KEY", "already-in-vault");
  const res = v.migrate();
  assert.equal(v.get("BOT_BOT_C_SHARED_KEY"), "already-in-vault");
  assert.ok(res.conflicts.some((c) => c.name === "BOT_BOT_C_SHARED_KEY" && c.kept === "vault"));
  // A conflicting lane.env must stay on disk so this bot's credential is not lost.
  assert.equal(fs.existsSync(path.join(root, "bots", "bot_c", "lane.env")), true);
  assert.equal(v.get("BOT_BOT_C_FRESH_KEY"), "fresh-dummy");
  assert.equal(v.get("API_TOKEN"), "MCP-DUMMY-TOKEN");
  assert.equal(v.get("BOT_BOT_C_API_KEY"), "BOTJSON-C-DUMMY");
  const botJson = JSON.parse(fs.readFileSync(path.join(root, "bots", "bot_c", "bot.json"), "utf8"));
  assert.equal(botJson.apiKey, undefined);
  assert.ok(botJson.vault.includes("BOT_BOT_C_API_KEY"));
  assert.ok(botJson.vault.includes("BOT_BOT_C_FRESH_KEY"));
  const mcps = JSON.parse(fs.readFileSync(path.join(root, "mcps.json"), "utf8"));
  assert.equal(mcps.mcpServers.extra.env.API_TOKEN, "$API_TOKEN");
  assert.equal(mcps.mcpServers.extra.env.PLAIN, "visible");
  // second run is idempotent (only the unresolved source conflict reports again)
  const again = v.migrate();
  assert.deepEqual(again.imported, []);
  assert.deepEqual(again.removed, []);
});

test("migration scopes lane.env per bot so identical key names keep separate values", () => {
  const root = tmp(); const home = tmp();
  for (const [id, key] of [["bot_c", "key-c-dummy"], ["bot_d", "key-d-dummy"]]) {
    fs.mkdirSync(path.join(root, "bots", id), { recursive: true });
    fs.writeFileSync(path.join(root, "bots", id, "lane.env"), `API_KEY=${key}\n`);
    fs.writeFileSync(path.join(root, "bots", id, "bot.json"), JSON.stringify({ id, name: id, vault: [] }, null, 2));
  }
  const v = makeVault(root, home);
  const res = v.migrate();
  assert.equal(v.get("BOT_BOT_C_API_KEY"), "key-c-dummy");
  assert.equal(v.get("BOT_BOT_D_API_KEY"), "key-d-dummy");
  assert.equal(v.has("API_KEY"), false);
  assert.ok(res.removed.some((p) => p.includes("bot_c") && p.endsWith("lane.env")));
  assert.ok(res.removed.some((p) => p.includes("bot_d") && p.endsWith("lane.env")));
  for (const id of ["bot_c", "bot_d"]) {
    const bj = JSON.parse(fs.readFileSync(path.join(root, "bots", id, "bot.json"), "utf8"));
    assert.ok(bj.vault.includes(`BOT_${id.toUpperCase()}_API_KEY`));
  }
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
  assert.ok(res.imported.includes("BOT_BOT_A_TOKENROUTER_API_KEY"));
  assert.ok(res.imported.includes("BOT_BOT_A_OTHER_KEY"));
  assert.ok(res.imported.includes("BOT_BOT_A_API_KEY"));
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
  assert.ok(JSON.parse(botJson).vault.includes("BOT_BOT_A_API_KEY"));
  const voice = JSON.parse(fs.readFileSync(path.join(root, "voice.json"), "utf8"));
  assert.equal(voice.groqApiKey, undefined);
  assert.equal(voice.voice, "x");
  const mobile = JSON.parse(fs.readFileSync(path.join(root, "mobile.json"), "utf8"));
  assert.equal(mobile.tokens[0].tokenHash, "ab".repeat(32));
  assert.equal(v.has("TOKEN_HASH"), false);
  assert.ok(fs.existsSync(path.join(home, ".config", "opencode", "env")));
  assert.ok(fs.existsSync(path.join(home, ".hermes", ".env")));
  assert.equal(v.get("BOT_BOT_A_TOKENROUTER_API_KEY"), SENTINEL);
  assert.equal(v.get("BOT_BOT_A_OTHER_KEY"), "other-dummy-2");
  assert.equal(v.get("BOT_BOT_A_API_KEY"), "BOTJSON-SENTINEL-3");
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
  assert.equal(env.BOT_BOT_A_TOKENROUTER_API_KEY, SENTINEL);
  assert.equal(env.EXT_API_KEY, "EXT-SENTINEL-5");
  assert.equal(env.HERMES_TOKEN, "HERMES-SENTINEL-6");
});
