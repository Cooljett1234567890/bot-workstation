import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listArtifacts, resolveArtifactPath } from "../core/needs.mjs";

function tmpBot(t, id = "bot_a", existingRoot = null) {
  const root = existingRoot || fs.mkdtempSync(path.join(os.tmpdir(), "bw-needs-test-"));
  if (!existingRoot) t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "bots", id);
  fs.mkdirSync(path.join(dir, "workspace"), { recursive: true });
  fs.mkdirSync(path.join(dir, "attachments"), { recursive: true });
  fs.mkdirSync(path.join(dir, "conversations"), { recursive: true });
  return { root, dir, bot: { id, name: id === "bot_a" ? "Alpha" : "Beta" } };
}

test("artifacts include workspace and conversation attachments, confined per bot", (t) => {
  const { root, dir, bot } = tmpBot(t);
  const other = tmpBot(t, "bot_b", root);
  fs.writeFileSync(path.join(dir, "workspace", "report.txt"), "workspace data");
  fs.writeFileSync(path.join(dir, "attachments", "shot.png"), "png-bytes");
  fs.writeFileSync(path.join(dir, "conversations", "c_1.jsonl"), JSON.stringify({
    role: "user", text: "look", at: new Date().toISOString(),
    attachments: [{ name: "shot.png", relPath: "attachments/shot.png" }],
  }) + "\n");
  fs.writeFileSync(path.join(other.dir, "workspace", "secret.txt"), "other bot");

  const { artifacts, total } = listArtifacts({ dataDir: root, bots: [bot, other.bot] });
  assert.equal(total, 3);
  const mine = artifacts.filter((a) => a.botId === "bot_a");
  assert.ok(mine.some((a) => a.kind === "workspace" && a.name === "report.txt"));
  const att = mine.find((a) => a.kind === "attachment" && a.name === "shot.png");
  assert.ok(att, "attachment entry present");
  assert.equal(att.relPath, "shot.png");
  assert.match(att.url, /kind=attachment/);
  assert.ok(!artifacts.some((a) => a.botId === "bot_a" && a.name === "secret.txt"));

  assert.equal(resolveArtifactPath({ dataDir: root, bot, relPath: "report.txt" }), fs.realpathSync(path.join(dir, "workspace", "report.txt")));
  assert.equal(resolveArtifactPath({ dataDir: root, bot, relPath: "shot.png", kind: "attachment" }), fs.realpathSync(path.join(dir, "attachments", "shot.png")));

  assert.throws(() => resolveArtifactPath({ dataDir: root, bot, relPath: "../attachments/shot.png" }), /outside workspace/);
  assert.throws(() => resolveArtifactPath({ dataDir: root, bot, relPath: "../bot_b/workspace/secret.txt" }), /outside workspace/);
  assert.throws(() => resolveArtifactPath({ dataDir: root, bot, relPath: "shot.png" }), /file not found/);
  assert.throws(() => resolveArtifactPath({ dataDir: root, bot, relPath: "../workspace/report.txt", kind: "attachment" }), /outside attachment/);
});

test("symlinks cannot escape a bot workspace or attachment root", (t) => {
  const { root, dir, bot } = tmpBot(t);
  const outside = path.join(root, "vault", "key");
  fs.mkdirSync(path.dirname(outside), { recursive: true });
  fs.writeFileSync(outside, "TOPSECRET");
  fs.symlinkSync(outside, path.join(dir, "workspace", "leak.txt"));
  fs.symlinkSync(outside, path.join(dir, "attachments", "leak.png"));
  fs.symlinkSync(path.dirname(outside), path.join(dir, "workspace", "etc-link"));
  fs.writeFileSync(path.join(dir, "conversations", "c_1.jsonl"), JSON.stringify({
    role: "user", text: "leak", attachments: [{ relPath: "leak.png" }],
  }) + "\n");

  const { artifacts } = listArtifacts({ dataDir: root, bots: [bot] });
  assert.deepEqual(artifacts, []);

  assert.throws(() => resolveArtifactPath({ dataDir: root, bot, relPath: "leak.txt" }), /outside workspace/);
  assert.throws(() => resolveArtifactPath({ dataDir: root, bot, relPath: "etc-link/key" }), /outside workspace/);
  assert.throws(() => resolveArtifactPath({ dataDir: root, bot, relPath: "leak.png", kind: "attachment" }), /outside attachment/);
});

test("artifact listing is cached until a bot's files change", async (t) => {
  const { root, dir, bot } = tmpBot(t);
  const file = path.join(dir, "workspace", "one.txt");
  fs.writeFileSync(file, "v1");
  const first = listArtifacts({ dataDir: root, bots: [bot] });
  assert.equal(first.artifacts.length, 1);
  const second = listArtifacts({ dataDir: root, bots: [bot] });
  assert.equal(second.artifacts.length, 1);
  assert.equal(second.artifacts[0].mtime, first.artifacts[0].mtime);
  fs.writeFileSync(path.join(dir, "workspace", "two.txt"), "v2");
  const third = listArtifacts({ dataDir: root, bots: [bot] });
  assert.equal(third.artifacts.length, 2);
  // In-place edit of a file in a nested directory must invalidate the cache.
  fs.mkdirSync(path.join(dir, "workspace", "nested"), { recursive: true });
  fs.writeFileSync(path.join(dir, "workspace", "nested", "deep.txt"), "deep-v1");
  const deep1 = listArtifacts({ dataDir: root, bots: [bot] });
  const deepItem1 = deep1.artifacts.find((a) => a.name === "deep.txt");
  assert.ok(deepItem1);
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(path.join(dir, "workspace", "nested", "deep.txt"), "deep-v2-edited");
  const deep2 = listArtifacts({ dataDir: root, bots: [bot] });
  const deepItem2 = deep2.artifacts.find((a) => a.name === "deep.txt");
  assert.notEqual(deepItem2.mtime, deepItem1.mtime);
  assert.notEqual(deepItem2.size, deepItem1.size);
  // New conversation jsonl with attachment invalidates the cache for that bot.
  fs.writeFileSync(path.join(dir, "attachments", "att.txt"), "hello");
  fs.writeFileSync(path.join(dir, "conversations", "c_2.jsonl"), JSON.stringify({
    role: "user", text: "see", at: new Date().toISOString(), attachments: [{ relPath: "att.txt" }],
  }) + "\n");
  const fourth = listArtifacts({ dataDir: root, bots: [bot] });
  assert.ok(fourth.artifacts.some((a) => a.kind === "attachment" && a.name === "att.txt"));
});

test("failed delivery needs card carries its conversationId for in-chat retry", async (t) => {
  const { buildNeeds } = await import("../core/needs.mjs");
  const { root } = tmpBot(t);
  const bots = [{ id: "bot_a", name: "Alpha" }];
  const deliveryStore = {
    list: () => [{ id: "dlv_f", botId: "bot_a", conversationId: "c_keep", text: "hello", error: "boom", state: "failed", dismissed: false, failedAt: "2026-12-19T12:00:00.000Z" }],
  };
  const needs = buildNeeds({ dataDir: root, bots, messagesForBot: () => [], deliveryStore, now: new Date("2026-12-19T12:01:00.000Z") });
  const item = needs.blocked.find((b) => b.kind === "delivery-failed");
  assert.ok(item);
  assert.equal(item.conversationId, "c_keep");
});

test("routine conversations do not create unread cards; normal unread respects message id marker", async (t) => {
  const { buildNeeds, markConversationRead } = await import("../core/needs.mjs");
  const { root } = tmpBot(t);
  const bots = [{ id: "bot_a", name: "Alpha" }];
  const msgs = [
    { id: "m1", role: "user", text: "run", at: "2026-12-19T12:00:00.000Z", conversationId: "routine_rt_x" },
    { id: "m2", role: "assistant", text: "ROUTINE-OK", at: "2026-12-19T12:00:01.000Z", conversationId: "routine_rt_x" },
    { id: "m3", role: "assistant", text: "real reply", at: "2026-12-19T12:00:02.000Z", conversationId: "c_1" },
    { id: "m4", role: "assistant", text: "same ms reply", at: "2026-12-19T12:00:02.000Z", conversationId: "c_1" },
  ];
  const needs = buildNeeds({ dataDir: root, bots, messagesForBot: () => msgs, now: new Date("2026-12-19T12:01:00.000Z") });
  const unread = needs.unread;
  assert.ok(!unread.some((u) => u.conversationId === "routine_rt_x"));
  // Both same-millisecond replies appear when nothing is marked read.
  assert.equal(unread.filter((u) => u.conversationId === "c_1").length, 2);
  // Marking read up to m3 must leave m4 unread (same timestamp, different id).
  markConversationRead({ dataDir: root, botId: "bot_a", conversationId: "c_1", upTo: "m3", at: "2026-12-19T12:00:02.000Z" });
  const after = buildNeeds({ dataDir: root, bots, messagesForBot: () => msgs, now: new Date("2026-12-19T12:01:00.000Z") });
  assert.deepEqual(after.unread.filter((u) => u.conversationId === "c_1").map((u) => u.messageId), ["m4"]);
});
