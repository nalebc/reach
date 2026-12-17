import { hash } from "./core.mjs";

// Presence comes from authenticated, live sockets, never saved pairing records.
export class DevicePresence {
  sessions = new Map();
  add(socket, client, kind = "computer") {
    this.sessions.set(socket, {
      client,
      kind: ["phone", "tablet", "computer"].includes(kind) ? kind : "computer",
    });
  }
  remove(socket) {
    this.sessions.delete(socket);
  }
  removeClient(id) {
    for (const [socket, { client }] of this.sessions)
      if (client.id === id) this.sessions.delete(socket);
  }
  snapshot(viewer, activity = () => "connected") {
    const devices = new Map();
    // One device per phone: browsers sharing its Tailscale connection, or
    // approved as the same device (deviceGroup), count once.
    const key = (client) =>
      client.deviceGroup
        ? `node:${hash(`${client.tailscale?.userId}:${client.deviceGroup}`)}`
        : client.tailscale
          ? `node:${hash(`${client.tailscale.userId}:${client.tailscale.nodeId}`)}`
          : `client:${client.id}`;
    const self = key(viewer);
    for (const { client, kind } of this.sessions.values()) {
      if (client.expiresAt <= Date.now()) continue;
      const id = key(client);
      if (!viewer.scopes.includes("admin") && id !== self) continue;
      const status = activity(client.id);
      const old = devices.get(id);
      const access = [...(old?.access || [])];
      const grant = {
        kind:
          client.kind === "guest"
            ? "invited"
            : client.kind === "agent"
              ? "agent"
              : "paired",
        expiresAt: client.expiresAt,
      };
      if (
        !access.some(
          (a) => a.kind === grant.kind && a.expiresAt === grant.expiresAt,
        )
      )
        access.push(grant);
      const rank = { connected: 0, terminal: 1, viewing: 2, controlling: 3 };
      devices.set(id, {
        id,
        name: old?.name || client.name,
        kind: old?.kind || kind,
        self: id === self,
        access,
        activity:
          old && rank[old.activity] > rank[status] ? old.activity : status,
      });
    }
    return { devices: [...devices.values()] };
  }
}

// `changes(client)` returns short fingerprints of what this client may see
// (terminals, chats…). They ride along in the snapshot, so the app refetches
// a list only when it changed instead of polling it. `subscribe(send)` lets
// a change be sent at once rather than at the next 2-second look.
export function presenceConnection(
  ws,
  {
    verify,
    presence,
    activity,
    changes = () => undefined,
    subscribe = () => () => {},
  },
) {
  let lastSnapshot = "";
  let token,
    client,
    alive = true;
  const end = () => {
    presence.remove(ws);
    ws.close(4001, "Presence access ended");
  };
  const deadline = setTimeout(() => ws.terminate(), 5000);
  const send = () => {
    if (!token || ws.readyState !== 1) return;
    client = verify(token);
    if (!client) return end();
    presence.add(ws, client, ws.deviceKind);
    if (ws.bufferedAmount > 256 * 1024) return ws.terminate();
    const snapshot = JSON.stringify({
      type: "presence",
      heartbeat: true,
      ...presence.snapshot(client, activity),
      changes: changes(client),
    });
    if (snapshot !== lastSnapshot) {
      ws.send(snapshot);
      lastSnapshot = snapshot;
    }
  };
  const update = setInterval(send, 2000);
  const unsubscribe = subscribe(send);
  const heartbeat = setInterval(() => {
    if (!alive) {
      presence.remove(ws);
      return ws.terminate();
    }
    alive = false;
    ws.ping();
  }, 10000);
  update.unref();
  heartbeat.unref();
  deadline.unref();
  ws.on("pong", () => {
    alive = true;
  });
  ws.on("message", (buffer, binary) => {
    try {
      if (binary || buffer.length > 1024) return end();
      const message = JSON.parse(buffer.toString());
      if (token) {
        if (message.type === "ping") {
          alive = true;
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: "pong" }));
          return;
        }
        return end();
      }
      if (message.type !== "auth" || typeof message.token !== "string")
        return end();
      client = verify(message.token);
      if (!client) return end();
      token = message.token;
      ws.clientId = client.id;
      ws.deviceKind = message.kind;
      presence.add(ws, client, message.kind);
      clearTimeout(deadline);
      send();
    } catch {
      end();
    }
  });
  ws.once("close", () => {
    clearTimeout(deadline);
    clearInterval(update);
    unsubscribe();
    clearInterval(heartbeat);
    presence.remove(ws);
  });
  ws.on("error", () => {});
}
