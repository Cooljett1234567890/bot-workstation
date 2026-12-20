import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { createMobile, qrSvg, rateLimit, createRateLimiter } from "../core/mobile.mjs";

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-mobile-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readState(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, "mobile.json"), "utf8"));
}

function modeOf(file) {
  return fs.statSync(file).mode & 0o777;
}

test("defaults to disabled and creates a 0600 mobile.json", (t) => {
  const dir = tmpDir(t);
  const m = createMobile({ dataDir: dir });
  assert.equal(m.enabled(), false);
  const file = path.join(dir, "mobile.json");
  assert.equal(fs.existsSync(file), true);
  assert.equal(modeOf(file), 0o600);
  assert.deepEqual(readState(dir), { enabled: false, tokens: [], codes: [] });
  assert.throws(() => m.pair(), (err) => err.code === "DISABLED" && err.status === 403);
});

test("setEnabled persists, pair returns code/token/url/svg, exchange is single-use", (t) => {
  const dir = tmpDir(t);
  let now = 1_700_000_000_000;
  const m = createMobile({ dataDir: dir, now: () => now });
  assert.equal(m.setEnabled(true), true);
  assert.equal(m.enabled(), true);
  assert.equal(readState(dir).enabled, true);
  assert.equal(modeOf(path.join(dir, "mobile.json")), 0o600);

  const p = m.pair({ label: "Phone", baseUrl: "https://box.tailnet.ts.net/", ttlMs: 60_000 });
  assert.match(p.code, /^[A-Z2-9]{8}$/);
  assert.equal(p.token, p.code);
  assert.equal(p.url, `https://box.tailnet.ts.net/m/#pair=${p.code}`);
  assert.equal(p.expiresAt, new Date(now + 60_000).toISOString());
  assert.match(p.qrSvg, /<svg\b/);
  assert.match(p.qrSvg, /<\/svg>\s*$/);
  assert.match(p.qrSvg, /<rect[^>]*fill="#fff"/);

  // Pairing codes are stored hashed, never plaintext.
  const rawAfterPair = fs.readFileSync(path.join(dir, "mobile.json"), "utf8");
  assert.equal(rawAfterPair.includes(p.code), false);
  assert.equal(readState(dir).codes.length, 1);

  const ex = m.exchange(p.code.toLowerCase());
  assert.match(ex.sessionToken, /^mob_/);
  assert.match(ex.tokenId, /^tok_/);
  assert.equal(ex.expiresAt, new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString());

  // Code is single use.
  assert.throws(() => m.exchange(p.code), (err) => err.code === "INVALID_CODE" && err.status === 400);

  // Session metadata is readable, and only hashes are persisted.
  const v = m.verify(ex.sessionToken);
  assert.equal(v.id, ex.tokenId);
  assert.equal(v.label, "Phone");
  assert.equal("tokenHash" in v, false);
  assert.equal("sessionToken" in v, false);
  assert.equal(m.sessions().length, 1);
  assert.equal(m.sessions()[0].tokenHash, undefined);

  const raw = fs.readFileSync(path.join(dir, "mobile.json"), "utf8");
  const sentinel = ex.sessionToken;
  assert.equal(raw.includes(sentinel), false);
  const expectedHash = crypto.createHash("sha256").update(sentinel).digest("hex");
  const state = JSON.parse(raw);
  assert.equal(state.tokens[0].tokenHash, expectedHash);
  assert.equal(raw.includes(expectedHash), true);
  assert.equal(modeOf(path.join(dir, "mobile.json")), 0o600);
});

test("verify updates lastUsedAt in memory but persists at most once per minute", (t) => {
  const dir = tmpDir(t);
  let now = 1_700_000_000_000;
  const m = createMobile({ dataDir: dir, now: () => now });
  m.setEnabled(true);
  const p = m.pair({ label: "Phone", ttlMs: 60_000 });
  const ex = m.exchange(p.code);
  // First verify persists the used timestamp.
  let v = m.verify(ex.sessionToken);
  assert.equal(v.lastUsedAt, new Date(now).toISOString());
  now += 10_000;
  v = m.verify(ex.sessionToken);
  assert.equal(v.lastUsedAt, new Date(now).toISOString(), "in-memory metadata is fresh");
  let disk = readState(dir);
  let stored = disk.tokens.find((x) => x.id === ex.tokenId);
  assert.equal(stored.lastUsedAt, new Date(now - 10_000).toISOString(), "disk write throttled");
  now += 61_000;
  v = m.verify(ex.sessionToken);
  assert.equal(v.lastUsedAt, new Date(now).toISOString());
  disk = readState(dir);
  stored = disk.tokens.find((x) => x.id === ex.tokenId);
  assert.equal(stored.lastUsedAt, new Date(now).toISOString(), "persisted after throttle window");
});

test("rate limits after five wrong codes per key", (t) => {
  const dir = tmpDir(t);
  let now = 1_700_000_000_000;
  const m = createMobile({ dataDir: dir, now: () => now });
  m.setEnabled(true);
  const p = m.pair({ ttlMs: 60_000 });

  for (let i = 0; i < 5; i++) {
    assert.throws(() => m.exchange("WRONG234", "attacker"), (err) => err.code === "INVALID_CODE" && err.status === 400);
  }
  // Even the valid code is blocked on that key once five failures are recorded.
  assert.throws(() => m.exchange(p.code, "attacker"), (err) => err.code === "RATE_LIMITED" && err.status === 429);

  // A different key is unaffected, and the valid code still works there.
  const ex = m.exchange(p.code, "other-device");
  assert.match(ex.sessionToken, /^mob_/);

  // Once the window passes, the rate-limited key is allowed again.
  now += 60_001;
  // Code was consumed by the other key, so this fails as invalid, not rate-limited.
  assert.throws(() => m.exchange("ZZZZZZZZ", "attacker"), (err) => err.code === "INVALID_CODE");
});

test("verify and revoke invalidate sessions and revokeAll clears all", (t) => {
  const dir = tmpDir(t);
  const m = createMobile({ dataDir: dir });
  m.setEnabled(true);
  const p1 = m.pair();
  const p2 = m.pair();
  const a = m.exchange(p1.code, "k1");
  const b = m.exchange(p2.code, "k2");

  assert.equal(m.verify("not-a-token"), null);
  assert.equal(m.verify(""), null);
  assert.equal(m.verify(a.sessionToken).id, a.tokenId);
  assert.equal(m.sessions().length, 2);

  assert.equal(m.revoke(a.tokenId), true);
  assert.equal(m.revoke(a.tokenId), false);
  assert.equal(m.verify(a.sessionToken), null);
  assert.equal(m.verify(b.sessionToken).id, b.tokenId);
  assert.equal(m.sessions().length, 1);

  const p3 = m.pair();
  const c = m.exchange(p3.code, "k3");
  assert.equal(m.sessions().length, 2);
  assert.equal(m.revokeAll(), 2);
  assert.equal(m.verify(b.sessionToken), null);
  assert.equal(m.verify(c.sessionToken), null);
  assert.equal(m.sessions().length, 0);
});

test("pairing code and session expiry use injected now", (t) => {
  const dir = tmpDir(t);
  let now = 1_700_000_000_000;
  const m = createMobile({ dataDir: dir, now: () => now, sessionTtlMs: 10_000 });
  m.setEnabled(true);

  const expiredPair = m.pair({ ttlMs: 1_000 });
  now += 1_001;
  assert.throws(() => m.exchange(expiredPair.code), (err) => err.code === "EXPIRED" && err.status === 400);

  const p = m.pair({ ttlMs: 60_000 });
  const ex = m.exchange(p.code, "device");
  assert.ok(m.verify(ex.sessionToken));
  now += 10_001;
  assert.equal(m.verify(ex.sessionToken), null);
  assert.deepEqual(m.sessions(), []);
});

test("disabling mobile clears pairing codes and blocks exchange", (t) => {
  const dir = tmpDir(t);
  let now = 1_700_000_000_000;
  const m = createMobile({ dataDir: dir, now: () => now });
  m.setEnabled(true);
  const p = m.pair();
  const p2 = m.pair();
  const ex = m.exchange(p.code, "device");
  assert.equal(m.activePairing().length, 1);
  assert.ok(m.verify(ex.sessionToken));

  m.setEnabled(false);
  assert.equal(m.enabled(), false);
  assert.equal(m.activePairing().length, 0);
  assert.deepEqual(readState(dir).codes, []);
  assert.equal(m.verify(ex.sessionToken), null);
  assert.equal(m.sessions().length, 1);
  assert.throws(() => m.exchange(p2.code), (err) => err.code === "DISABLED" && err.status === 403);

  m.setEnabled(true);
  assert.ok(m.verify(ex.sessionToken));
  assert.throws(() => m.exchange(p2.code), (err) => err.code === "INVALID_CODE" && err.status === 400);
});

test("qrSvg is deterministic, differs by payload, and includes a quiet zone", (t) => {
  const a1 = qrSvg("https://box.tailnet.ts.net/m/#pair=ABCD2345");
  const a2 = qrSvg("https://box.tailnet.ts.net/m/#pair=ABCD2345");
  const b = qrSvg("https://box.tailnet.ts.net/m/#pair=WXYZ6789");
  assert.equal(a1, a2);
  assert.notEqual(a1, b);
  assert.match(a1, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

  for (const text of [a1, b, qrSvg("HELLO"), qrSvg(`https://example.com/${"x".repeat(120)}`)]) {
    const vb = text.match(/viewBox="0 0 (\d+) (\d+)"/);
    assert.ok(vb, "viewBox present");
    const size = Number(vb[1]);
    assert.equal(size, Number(vb[2]));
    assert.ok(size >= 29, "minimum QR size with quiet zone");
    const d = text.match(/<path[^>]* d="([^"]+)"/);
    assert.ok(d, "data path present");
    const cells = [...d[1].matchAll(/M(\d+) (\d+)h1v1h-1z/g)];
    assert.ok(cells.length > 0, "has dark modules");
    let maxX = 0;
    let maxY = 0;
    for (const [, xs, ys] of cells) {
      const x = Number(xs);
      const y = Number(ys);
      assert.ok(x >= 4, "left quiet zone of 4 modules");
      assert.ok(y >= 4, "top quiet zone of 4 modules");
      assert.ok(x + 1 <= size - 4, "right quiet zone of 4 modules");
      assert.ok(y + 1 <= size - 4, "bottom quiet zone of 4 modules");
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    assert.ok(maxX + 1 <= size - 4);
    assert.ok(maxY + 1 <= size - 4);
    // Finder pattern starts at the first non-quiet row/column.
    assert.ok(cells.some(([, xs, ys]) => Number(xs) === 4 && Number(ys) === 4));
  }

  // Real readers must decode the generated QR payloads (quiet zone included).
  const hasRsvg = spawnSync("rsvg-convert", ["--version"], { encoding: "utf8" }).status === 0;
  const hasZbar = spawnSync("zbarimg", ["--version"], { encoding: "utf8" }).status === 0;
  if (!hasRsvg || !hasZbar) {
    t.skip("rsvg-convert and zbarimg are required for real QR decode checks");
    return;
  }
  const dir = tmpDir(t);
  for (const payload of [
    "https://box.tailnet.ts.net/m/#pair=ABCD2345",
    "HELLO",
    `https://example.com/${"x".repeat(120)}`,
  ]) {
    const svg = path.join(dir, `qr-${crypto.randomBytes(4).toString("hex")}.svg`);
    const png = svg.replace(/\.svg$/, ".png");
    fs.writeFileSync(svg, qrSvg(payload));
    const rsvg = spawnSync("rsvg-convert", ["-w", "480", "-o", png, svg], { encoding: "utf8" });
    assert.equal(rsvg.status, 0, rsvg.stderr || "rsvg-convert failed");
    const dec = spawnSync("zbarimg", ["--quiet", "--raw", png], { encoding: "utf8" });
    assert.equal(dec.status, 0, dec.stderr || "zbarimg failed to decode QR");
    assert.equal(dec.stdout.trim(), payload);
  }
});

test("rateLimit helper records failures, clears on success, and expires by window", () => {
  let now = 1_000_000;
  const rl = createRateLimiter({ now: () => now, maxFailures: 3, windowMs: 1_000 });
  assert.equal(rl("k"), true);
  assert.equal(rl("k", false), true);
  assert.equal(rl("k", false), true);
  assert.equal(rl("k", false), false);
  assert.equal(rl("k"), false);
  assert.equal(rl("other"), true);
  now += 1_000;
  assert.equal(rl("k"), true);
  rl("k", false);
  rl("k", false);
  assert.equal(rl("k", false), false);
  assert.equal(rl("k", true), true); // success clears failures
  assert.equal(rl("k"), true);
  assert.equal(typeof rl.reset, "function");
  rl.reset();
  assert.equal(rl("k"), true);

  // The exported standalone rateLimit is a usable function with the same shape.
  assert.equal(typeof rateLimit, "function");
  const key = `test-${process.pid}-${Date.now()}`;
  assert.equal(rateLimit(key), true);
  rateLimit.reset();
});
