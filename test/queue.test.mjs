import test from "node:test";
import assert from "node:assert/strict";
import { enqueue, cancelDelivery, queueState } from "../core/queue.mjs";

test("cancelDelivery removes only the matching queued delivery", async () => {
  const botId = `bot_cancel_${Date.now()}`;
  let started;
  const firstStarted = new Promise((r) => { started = r; });
  let finishFirst;
  const p1 = enqueue(botId, { text: "first", deliveryId: "d1" }, () => {
    started();
    return new Promise((resolve) => { finishFirst = resolve; });
  });
  const p2 = enqueue(botId, { text: "second", deliveryId: "d2" }, () => ({ ok: true, text: "should not run" }));
  await firstStarted;
  const hit = cancelDelivery(botId, "d2");
  assert.equal(hit.queued, true);
  assert.equal(hit.running, false);
  const r2 = await p2;
  assert.equal(r2.cancelled, true);
  assert.equal(r2.error, "stopped");
  const st = queueState(botId);
  assert.equal(st.running.deliveryId, "d1");
  assert.equal(st.items.length, 0);
  finishFirst({ ok: true, text: "done" });
  const r1 = await p1;
  assert.equal(r1.ok, true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(queueState(botId).running, null);
  assert.deepEqual(cancelDelivery(botId, "missing"), { queued: false, running: false, itemId: null });
});

test("cancelDelivery identifies a running delivery without touching other jobs", async () => {
  const botId = `bot_cancel_run_${Date.now()}`;
  let started;
  const firstStarted = new Promise((r) => { started = r; });
  let finishFirst;
  const p1 = enqueue(botId, { text: "first", deliveryId: "run1" }, () => {
    started();
    return new Promise((resolve) => { finishFirst = resolve; });
  });
  await firstStarted;
  const p2 = enqueue(botId, { text: "second", deliveryId: "q2" }, () => ({ ok: true }));
  const hit = cancelDelivery(botId, "run1");
  assert.equal(hit.running, true);
  assert.equal(hit.queued, false);
  assert.equal(queueState(botId).items.length, 1);
  finishFirst({ ok: false, cancelled: true, error: "stopped" });
  await p1;
  const r2 = await p2;
  assert.equal(r2.ok, true);
});
