import { createOutbox } from "../agent-sessions/outbox.mjs";

const conflict = () => Object.assign(new Error("The queue changed. Check the waiting messages."), { status: 409 });

// One scheduler per adapter. read, send and subscribe are the only session
// primitives needed. Native hosts with their own queue retain its semantics.
export function createTurns(adapter, file = null) {
  const box = createOutbox({ file, validSession: id => /^[\w-]{1,80}$/.test(id) });
  const sending = new Set();
  const timers = new Map();
  const waits = new Map();
  const revisions = new Map();
  let closed = false;
  box.onChange(id => revisions.set(id, (revisions.get(id) || 0) + 1));
  const busy = id => adapter.busy?.(id) ?? (adapter.read(id, { limit: 1 }).session.status === "running");

  function clearWait(id) {
    waits.get(id)?.();
    waits.delete(id);
  }

  function schedule(id, delay = 0) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    clearWait(id);
    if (closed || sending.has(id) || !box.list(id).length) return;
    if (delay > 0 && adapter.subscribe) {
      waits.set(id, adapter.subscribe(id, () => {
        if (!closed && !sending.has(id) && !busy(id)) schedule(id, 0);
      }));
    }
    const timer = setTimeout(() => drain(id), delay);
    timer.unref();
    timers.set(id, timer);
  }

  async function drain(id) {
    timers.delete(id);
    clearWait(id);
    const first = box.list(id)[0];
    if (closed || sending.has(id) || !first || first.delivery) return;
    try {
      if (busy(id)) return schedule(id, 500);
      if (!box.begin(id, first.id)) return;
      sending.add(id);
      await adapter.send(id, { ...first.options, text: first.text, images: first.images });
      box.remove(id, first.id);
    } catch (error) {
      // Delivery may already have happened. Never retry on a transport error.
      box.pause(id, first.id, error.message || "Check the conversation before resending.");
    } finally {
      if (sending.delete(id)) schedule(id);
    }
  }
  for (const id of box.sessions()) schedule(id);

  function snapshot(id) {
    const { session, items } = adapter.read(id, { limit: 200 });
    const active = items.filter(i => i.role === "assistant" && i.status === "running");
    const outbox = box.list(id).map(({ id, text, images, at, error, delivery }) =>
      ({ id, text, images: images.length, at, error, sendNext: true, paused: delivery === "paused", sending: delivery === "sending" }));
    return {
      version: (adapter.version?.(id) || session.rev || session.updatedAt || 1) + (revisions.get(id) || 0),
      status: session.status, running: session.status === "running",
      streaming: active.findLast(i => i.kind === "text")?.text || "",
      thinking: active.findLast(i => i.kind === "thinking")?.text || "",
      items: (Number(session.itemCount) || items.length) - items.filter(i => i.status === "running").length,
      prompts: [], waiting: [], queued: outbox.length, outbox,
    };
  }

  return {
    async send(id, { text, images = [], ...options }) {
      if (!String(text || "").trim() && !images.length)
        throw Object.assign(new Error("Enter a message."), { status: 400 });
      if (sending.has(id) || box.list(id).length || busy(id)) {
        const message = box.add(id, { text, images, options });
        schedule(id);
        return { queued: true, messageId: message.id };
      }
      sending.add(id);
      try { return await adapter.send(id, { text, images, ...options }); }
      finally { sending.delete(id); schedule(id); }
    },
    async live(id, since, signal) {
      let view = snapshot(id);
      const end = Date.now() + 25000;
      while (view.version === since && !signal.aborted && Date.now() < end) {
        await new Promise(resolve => {
          const done = () => {
            clearTimeout(timer);
            off?.();
            offQueue();
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, Math.min(2000, end - Date.now()));
          const offQueue = box.onChange(key => key === id && done());
          const off = adapter.subscribe?.(id, done);
          signal.addEventListener("abort", done, { once: true });
        });
        if (!signal.aborted) view = snapshot(id);
      }
      return view;
    },
    editQueued(_, id, key, text) {
      const entry = box.list(id).find(m => m.id === key);
      if (!entry || entry.delivery || !box.edit(id, key, text)) throw conflict();
      return { edited: true };
    },
    cancelQueued(_, id, key) {
      if (!box.list(id).some(m => m.id === key && m.delivery !== "sending")) throw conflict();
      box.remove(id, key, { durable: true });
      schedule(id);
      return { cancelled: true };
    },
    reorderQueued(_, id, order) {
      const list = box.list(id);
      if (!Array.isArray(order) || order.length !== list.length ||
          !box.reorder(id, order, list.find(m => m.delivery === "sending")?.id)) throw conflict();
      schedule(id);
      return { reordered: true };
    },
    sendQueuedNow(_, id, key) {
      if (sending.has(id) || !box.hurry(id, key)) throw conflict();
      schedule(id);
      return { queued: true };
    },
    clear(id) {
      clearWait(id);
      for (const entry of box.list(id)) box.remove(id, entry.id, { durable: true });
      schedule(id);
      revisions.delete(id);
    },
    close() {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const off of waits.values()) off();
      waits.clear();
    },
  };
}
