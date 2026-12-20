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
