import test from "node:test";
import assert from "node:assert/strict";
import { Terminals } from "../server/terminal.mjs";

test("closing a terminal then shutting down kills its native handle only once and waits for exit", async () => {
  const terminals = new Terminals();
  let kills = 0, finish;
  const ended = new Promise((resolve) => { finish = resolve; });
  terminals.sessions.set("one", { status: "running", proc: { kill: () => kills++ }, ended });
  terminals.close("one");
  let disposed = false;
  const shutdown = terminals.dispose().then(() => { disposed = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(kills, 1);
  assert.equal(disposed, false);
  finish();
  await shutdown;
  assert.equal(disposed, true);
});

test("host close retires a live POSIX shell after startup", {
  skip: process.platform === "win32" && "ConPTY has separate native lifecycle coverage",
}, async t => {
  const terminals = new Terminals();
  const { id } = terminals.create({ cwd: process.cwd(), clientId: "fixture" });
  const session = terminals.get(id);
  t.after(async () => {
    if (session.status === "running") session.proc.write("exit 0\r");
    await terminals.dispose();
  });
  const ready = new Promise(resolve => {
    const check = () => {
      if (session.buffer.includes("shell-ready-42")) {
        session.listeners.delete(check);
        resolve();
      }
    };
    session.listeners.add(check);
  });
  session.proc.write("echo shell-ready-$((6*7))\r");
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(session.closing
        ? "Host close did not stop the ready shell"
        : "Shell did not execute the readiness command")), 10000);
    });
    await Promise.race([ready, deadline]);
    assert.equal(session.status, "running");
    await Promise.race([terminals.close(id), deadline]);
    assert.equal(session.status, "exited");
  } finally {
    clearTimeout(timer);
  }
});
