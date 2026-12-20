import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDeliveryStore, createDeliveryStore as make, reconcileRecord, deliveryIdFor } from "../core/deliveries.mjs";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "botws-dlv-"));
}

test("delivery state machine happy path and illegal transitions", () => {
  const dir = tmp();
  const events = [];
  const store = make({ dir, notify: (rec, ev) => events.push([ev, rec.state]) });
  const { record, duplicate } = store.create({ id: "dlv_a", botId: "bot_1", conversationId: "c_1", text: "hello" });
  assert.equal(duplicate, false);
  assert.equal(record.state, "pending");
  assert.throws(() => store.transition("dlv_a", "replied"), /illegal/);
  store.markSending("dlv_a");
  assert.equal(store.get("dlv_a").attempts, 1);
  store.markAccepted("dlv_a");
  assert.ok(store.get("dlv_a").acceptedAt);
  store.markReplied("dlv_a", { replyMessageId: "m_1" });
  const done = store.get("dlv_a");
  assert.equal(done.state, "replied");
  assert.equal(done.replyMessageId, "m_1");
  assert.ok(done.repliedAt);
  assert.equal(events.length, 4);
  assert.throws(() => store.retry("dlv_a"), /only failed/);
});

test("duplicate create does not reset state or emit double dispatch", () => {
  const dir = tmp();
  const store = make({ dir });
  store.create({ id: "dlv_dup", botId: "bot_1", text: "hi" });
  store.markSending("dlv_dup");
  store.markAccepted("dlv_dup");
  const again = store.create({ id: "dlv_dup", botId: "bot_1", text: "hi" });
  assert.equal(again.duplicate, true);
  assert.equal(again.record.state, "accepted");
  assert.equal(again.record.attempts, 1);
});

test("persistence reload, mode 0600, scrub and per-bot files", () => {
  const dir = tmp();
  const store = make({ dir });
  store.create({ id: "dlv_p", botId: "bot_2", text: "my key sk-abcdefghijklmnop" });
  const p = path.join(dir, "bot_2.json");
  assert.equal(fs.statSync(p).mode & 0o777, 0o600);
  const raw = fs.readFileSync(p, "utf8");
  assert.ok(!raw.includes("sk-abcdefghijklmnop"));
  store.markSending("dlv_p");
  store.markFailed("dlv_p", "boom sk-abcdefghijklmnop");
  assert.ok(!fs.readFileSync(p, "utf8").includes("sk-abcdefghijklmnop"));
  const reloaded = make({ dir });
  const rec = reloaded.get("dlv_p");
  assert.equal(rec.state, "failed");
  assert.ok(rec.error.includes("***"));
  assert.equal(reloaded.list({ botId: "bot_2" }).length, 1);
  assert.equal(reloaded.list({ status: "failed" }).length, 1);
  assert.equal(reloaded.list({ status: "pending" }).length, 0);
});

test("retry reuses SAME id and dismiss clears on retry", () => {
  const dir = tmp();
  const store = make({ dir });
  store.create({ id: "dlv_r", botId: "bot_1", text: "retry me", conversationId: "c_keep" });
  store.markFailed("dlv_r", "network");
  const dismissed = store.dismiss("dlv_r");
  assert.equal(dismissed.dismissed, true);
  const retried = store.retry("dlv_r");
  assert.equal(retried.id, "dlv_r");
  assert.equal(retried.state, "pending");
  assert.equal(retried.dismissed, false);
  assert.equal(retried.error, null);
  assert.equal(retried.attempts, 0);
  assert.equal(retried.conversationId, "c_keep", "retry stays in the same chat conversation");
  store.markSending("dlv_r");
  assert.equal(store.get("dlv_r").attempts, 1);
  assert.throws(() => store.dismiss("dlv_r"), /only failed/);
});

test("reconcile sending: present => accepted no redispatch, absent => pending redispatch", () => {
  const r = { id: "x", state: "sending", acceptedAt: null };
  const yes = reconcileRecord(r, true);
  assert.equal(yes.record.state, "accepted");
  assert.equal(yes.redispatch, false);
  const no = reconcileRecord(r, false);
  assert.equal(no.record.state, "pending");
  assert.equal(no.redispatch, true);
  const pending = reconcileRecord({ id: "y", state: "pending" }, false);
  assert.equal(pending.redispatch, false);
});

test("deterministic routine delivery id", () => {
  const a = deliveryIdFor("rt_abc", "2026-12-19T12:00:00.000Z");
  const b = deliveryIdFor("rt_abc", "2026-12-19T12:00:00.000Z");
  assert.equal(a, b);
  assert.ok(a.startsWith("rt_rt_abc_"));
  assert.notEqual(a, deliveryIdFor("rt_abc", "2026-12-19T12:01:00.000Z"));
});
