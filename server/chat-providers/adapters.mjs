import path from "node:path";
import { createTurns } from "./turns.mjs";

// Model IDs from the shared picker include the connection so two servers
// offering the same model remain distinct. Preserve :: inside model names.
function apiOptions(body) {
  let providerId = typeof body.providerId === "string" ? body.providerId : undefined;
  let model = typeof body.model === "string" ? body.model : undefined;
  const separator = model?.indexOf("::") ?? -1;
  if (!providerId && separator > 0) {
    providerId = model.slice(0, separator);
    model = model.slice(separator + 2);
  }
  return {
    providerId, model,
    ...(typeof body.systemPrompt === "string" ? { systemPrompt: body.systemPrompt } : {}),
    ...(body.temperature === null || typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
    ...(typeof body.veniceWebSearch === "boolean" ? { veniceWebSearch: body.veniceWebSearch } : {}),
  };
}

export function apiAdapter(chats, providers) {
  return {
    ...chats,
    // API chats load image bytes from upload IDs, CLI sessions use file paths.
    prepare(body) {
      return { ...apiOptions(body), text: body.text, images: Array.isArray(body.images) ? body.images : [] };
    },
    async models({ refresh }) {
      const connections = await providers.list({ discover: true, refresh });
      const models = connections.filter(p => p.configured || p.reachable).flatMap(p =>
        (p.models || []).map(m => ({
          id: `${p.id}::${m.id}`, modelId: m.id, providerId: p.id,
          providerName: p.name, providerKind: p.kind, name: m.name || m.id,
          description: m.description ? `${p.name} · ${m.description}` : p.name,
          isDefault: false, efforts: [], defaultEffort: null,
        })));
      return { models, mode: null };
    },
    async importHistory(options) {
      const { providerId } = options;
      let { model } = options;
      if (!model && providerId) {
        const discovered = await providers.listModels(providerId).catch(() => ({ models: [] }));
        model = discovered.models?.[0]?.id || providers.getInternal(providerId)?.defaultModel || "";
      }
      return chats.importHistory({ ...options, model });
    },
    async setModel(id, body) {
      const { session } = await chats.setModel(id, apiOptions(body));
      const { model, providerId, providerName } = session;
      return { applied: true, model, providerId, providerName, session };
    },
    ...(chats.onListChange ? { onChange: (listener) => chats.onListChange(listener) } : {}),
  };
}

// A direct adapter owns its transport, history, and native settings. A host
// that already owns delivery (Claude or Codex) uses its native queue instead.
export function registerChats(entries, dataDir) {
  const adapters = new Map(Object.entries(entries));
  const turns = new Map([...adapters].map(([name, adapter]) => [
    name, createTurns(adapter, dataDir ? path.join(dataDir, name + "-outbox.json") : null),
  ]));
  const sources = Object.fromEntries([...adapters].map(([name, adapter]) =>
    [name, { history: async id => wholeChat(adapter, id) }]));
  return { adapters, turns, sources };
}

// A whole chat from a paged reader (Antigravity's or API chats' read(), at
// most 500 items a page) as a fork source for agent-sessions' history():
// every page, oldest first. Thinking stays behind (a fork would otherwise
// replay it as words the agent said), and pictures these readers don't keep
// are named in the message instead of failing the fork.
export function wholeChat(reader, id) {
  const pages = [];
  let before;
  let session = null;
  const seen = new Set();
  for (;;) {
    const page = reader.read(id, { limit: 500, ...(before != null ? { before } : {}) });
    session ??= page.session;
    pages.unshift(page.items || []);
    if (page.before == null || seen.has(page.before)) break;
    seen.add(page.before);
    before = page.before;
  }
  const items = pages.flat().filter((i) => i.kind !== "thinking").map((i) => {
    if (!i.images) return i;
    const { images, ...rest } = i;
    const note = `[${images} image${images > 1 ? "s" : ""} not carried over]`;
    return { ...rest, text: [rest.text, note].filter(Boolean).join("\n") };
  });
  return { session: { ...session, cwd: session?.cwd || "" }, items, memory: null };
}

// Quota discovery must never prevent the other agents from loading.
export async function adapterHealth(adapters, native, label, options = {}) {
  const byName = new Map(native.map(h => [h.agent, { ...h }]));
  await Promise.all([...adapters].map(async ([agent, adapter]) => {
    const existing = byName.get(agent);
    const health = existing || { agent, name: label(agent) };
    try {
      if (adapter.hasCli) {
        const canReply = adapter.hasCli() === true;
        if (!canReply && !health.installed && !adapter.list().length) return;
        Object.assign(health, { installed: true, signedIn: true, usable: true, supported: true, canReply });
      } else if (!adapter.health && !existing) return;
      if (adapter.health) Object.assign(health, await adapter.health(options));
      byName.set(agent, health);
      if (adapter.usage && health.canReply !== false) {
        health.usage = await adapter.usage(options);
        if (health.usage?.signedOut) {
          health.signedIn = false;
          health.usable = false;
        } else if (health.usage?.available) {
          const exhausted = (health.usage.windows || []).filter(w => !w.scoped && w.usedPercent >= 100);
          if (exhausted.length) {
            health.usable = false;
            const reset = exhausted.map(w => w.resetsAt).filter(t => Number.isFinite(t)).sort((a, b) => b - a)[0];
            if (reset) health.resetsAt = reset;
          }
        }
      }
    } catch {
      health.usage = { available: false, windows: [], error: "Usage could not be refreshed." };
    }
  }));
  return [...byName.values()];
}
