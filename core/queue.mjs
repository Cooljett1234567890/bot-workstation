// Per-bot bounded server-side send queue.
// One turn at a time per bot; extra sends wait in a small FIFO so a quick
// follow-up never races an in-flight turn or gets silently dropped. Bounded
// per bot (MAX_QUEUE waiting jobs) and cancellable.
export const MAX_QUEUE = 8;

const queues = new Map(); // botId -> { items: [], running: null, seq: 0 }
let notify = () => {};

export function setQueueNotifier(fn) {
  notify = typeof fn === "function" ? fn : () => {};
}

function ensure(botId) {
  if (!queues.has(botId)) queues.set(botId, { items: [], running: null, seq: 0 });
  return queues.get(botId);
}

function publicItem(it) {
  return {
    id: it.id,
    text: String(it.text || "").slice(0, 240),
    at: it.at,
    conversationId: it.conversationId || null,
    deliveryId: it.deliveryId || null,
  };
}

export function queueState(botId) {
  const q = queues.get(botId);
  if (!q) return { items: [], running: null, max: MAX_QUEUE };
  return {
    items: q.items.map(publicItem),
    running: q.running ? publicItem(q.running) : null,
    max: MAX_QUEUE,
  };
}

export function queueSnapshot() {
  const out = {};
  for (const botId of queues.keys()) {
    const s = queueState(botId);
    if (s.items.length || s.running) out[botId] = s;
  }
  return out;
}

export function queueDepth(botId) {
  return queues.get(botId)?.items.length || 0;
}

function emit(botId) {
  try {
    notify(botId, queueState(botId));
  } catch {}
}

function drain(botId) {
  const q = queues.get(botId);
  if (!q || q.running || !q.items.length) return;
  const job = q.items.shift();
  q.running = job;
  emit(botId);
  Promise.resolve()
    .then(() => job.run())
    .then(
      (res) => job.resolve(res),
      (err) => job.resolve({ ok: false, error: String(err?.message || err) }),
    )
    .finally(() => {
      q.running = null;
      emit(botId);
      drain(botId);
    });
}

// Enqueue one send for a bot. `run` is the async function that performs the turn.
// Returns a promise resolving to the turn result (or { ok:false, error, queueFull }).
export function enqueue(botId, { text, conversationId, images, groupId, deliveryId } = {}, run) {
  const q = ensure(botId);
  if (q.items.length >= MAX_QUEUE) {
    return Promise.resolve({
      ok: false,
      queueFull: true,
      error: `Send queue is full (${MAX_QUEUE} waiting). Wait for a reply or stop this bot first.`,
    });
  }
  const id = `q_${Date.now().toString(36)}_${++q.seq}`;
  const at = new Date().toISOString();
  return new Promise((resolve) => {
    q.items.push({
      id,
      at,
      text,
      conversationId,
      images,
      groupId,
      deliveryId: deliveryId || null,
      run,
      resolve,
    });
    // Only announce queued state when something is already in flight; an idle
    // bot starts immediately and doesn't need a queue flash in the UI.
    if (q.running) emit(botId);
    drain(botId);
  });
}

// Cancel a waiting (not yet started) message. Returns true if removed.
// Cancel only the queued/active job carrying one delivery id. Leaves other
// queued messages and the driver turn untouched unless the matching delivery is
// the one currently running. Returns { queued, running, itemId }.
export function cancelDelivery(botId, deliveryId) {
  const q = queues.get(botId);
  if (!q || !deliveryId) return { queued: false, running: false, itemId: null };
  const i = q.items.findIndex((it) => it.deliveryId === deliveryId);
  if (i >= 0) {
    const [job] = q.items.splice(i, 1);
    job.resolve({ ok: false, cancelled: true, error: "stopped" });
    emit(botId);
    return { queued: true, running: false, itemId: job.id };
  }
  if (q.running && q.running.deliveryId === deliveryId) {
    return { queued: false, running: true, itemId: q.running.id };
  }
  return { queued: false, running: false, itemId: null };
}

export function cancelQueued(botId, itemId) {
  const q = queues.get(botId);
  if (!q) return false;
  const i = q.items.findIndex((it) => it.id === itemId);
  if (i < 0) return false;
  const [job] = q.items.splice(i, 1);
  job.resolve({ ok: false, cancelled: true, error: "cancelled" });
  emit(botId);
  return true;
}

// Drop all waiting messages for a bot (stop/delete). The in-flight job is left
// for the driver's own stop() to abort, and resolves through its own promise.
export function clearQueue(botId) {
  const q = queues.get(botId);
  if (!q) return 0;
  const jobs = q.items.splice(0);
  for (const job of jobs) job.resolve({ ok: false, cancelled: true, error: "cancelled" });
  if (jobs.length) emit(botId);
  return jobs.length;
}
