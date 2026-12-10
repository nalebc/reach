import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { EphemeralFunnel, exactBackgroundFunnel } from "../scripts/ephemeral-funnel.mjs";
import { FunnelLeaseWorker, serveStatus } from "../scripts/funnel-lease-worker.mjs";

const origin = "https://mac.tail1.ts.net";
const target = "unix:/tmp/reach-test/agent";
const host = "mac.tail1.ts.net:443";
const route = (proxy = target) => ({
  TCP: { 443: { HTTPS: true } },
  Web: { [host]: { Handlers: { "/": { Proxy: proxy } } } },
  AllowFunnel: { [host]: true },
});
const privateRoute = {
  TCP: { 8443: { HTTPS: true } },
  Web: { "mac.tail1.ts.net:8443": { Handlers: { "/": { Proxy: "unix:/tmp/reach-test/private" } } } },
};
const closed = { open: false, until: 0, reason: null };
function clock() {
  let current = 100000;
  let next = 0;
  const timers = new Map();
  const later = (run, ms) => { const id = ++next; timers.set(id, { run, at: current + ms }); return id; };
  return {
    now: () => current,
    later, cancel: (id) => timers.delete(id),
    advance(ms) {
      const until = current + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        current = next[1].at;
        timers.delete(next[0]);
        next[1].run();
      }
      current = until;
    },
  };
}
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.kill = (signal) => { child.signals.push(signal); return true; };
  child.finish = () => { child.exitCode = 0; child.emit("exit", 0); child.emit("close", 0); };
  return child;
}
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reach-ephemeral-"));
  const file = path.join(dir, "funnel-owner.json");
  const timer = clock();
  let active = closed, config = structuredClone(privateRoute), monitor;
  const runs = [], workers = [], reports = [], changes = [];
  // The daemon: a background Funnel appears when switched on and goes when switched off.
  const withFunnel = () => ({ TCP: { ...privateRoute.TCP, ...route().TCP }, Web: { ...privateRoute.Web, ...route().Web }, AllowFunnel: route().AllowFunnel });
  const link = new EphemeralFunnel({
    origin, target, file,
    window: () => active,
    inspect: async () => config,
    run: async (args) => { runs.push(args); config = args.includes("off") ? structuredClone(privateRoute) : withFunnel(); },
    spawnWorker: () => {
      const child = fakeChild();
      child.connected = true;
      child.messages = [];
      child.send = (message, done) => { child.messages.push(message); done?.(null); };
      child.disconnect = () => { child.connected = false; queueMicrotask(() => child.finish()); };
      workers.push(child);
      return child;
    },
    now: timer.now,
    every: (run) => { monitor = run; return { unref() {} }; },
    clearEvery: () => { monitor = null; },
    delay: async (ms) => { timer.advance(ms); },
    report: (message) => reports.push(message),
    changed: (open) => changes.push(open),
    ...options,
  });
  t.after(async () => { await link.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return {
    link, file, runs, workers, reports, changes, timer, withFunnel,
    setWindow: (value) => { active = value; },
    setConfig: (value) => { config = value; },
    getConfig: () => config,
    getMonitor: () => monitor,
  };
}
const on = ["funnel", "--bg", "--https=443", target], off = ["funnel", "--https=443", "off"];

test("startup holds the route on and leases the janitor; an agent link still needs a live window", async (t) => {
  const f = fixture(t);
  assert.equal(await f.link.start(), true);
  assert.deepEqual(f.runs, [on], "the route is daemon state, switched on once");
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, "utf8")), { version: 1, origin, target });
  assert.equal(f.workers.length, 1);
  const init = f.workers[0].messages[0];
  assert.equal(init.type, "init");
  assert.equal(init.target, target);
  assert.equal(init.origin, origin);
  assert.equal(init.leaseUntil, 105000);
  assert.equal(init.windowUntil, Number.MAX_SAFE_INTEGER, "Reach being alive is the window");
  assert.ok(f.reports.some((m) => /Public link on/.test(m)));
  await assert.rejects(f.link.ensure(), /ended/);
  assert.deepEqual(f.changes, [true]);
});

test("an invitation uses the held route, and its end leaves the route on and leased", async (t) => {
  const f = fixture(t);
  await f.link.start();
  f.setWindow({ open: true, until: f.timer.now() + 60000, reason: "invitation" });
  assert.equal(await f.link.ensure(), true);
  // Ticks renew the lease without asking the daemon each time.
  const inspections = [];
  f.link.inspect = async () => { inspections.push(f.timer.now()); return f.getConfig(); };
  const child = f.workers[0];
  for (let i = 0; i < 5; i++) { f.timer.advance(1000); await f.link.sync(); }
  assert.equal(child.messages.filter((m) => m.type === "lease").length >= 5, true);
  assert.equal(inspections.length, 0, "no status read for ten seconds while live");
  f.timer.advance(6000);
  await f.link.sync();
  assert.equal(inspections.length, 1, "then one read");
  f.setWindow(closed);
  f.timer.advance(120000);
  assert.equal(await f.link.sync(), true);
  assert.equal(child.connected, true);
  assert.equal(child.messages.at(-1).type, "lease");
  assert.equal(child.messages.at(-1).leaseUntil, f.timer.now() + 5000);
  assert.deepEqual(f.runs, [on], "never switched off between invitations");
  assert.deepEqual(f.changes, [true]);
  await assert.rejects(f.link.ensure(), /ended/);
});

test("a failed status read while live never tears the route down", async (t) => {
  const f = fixture(t);
  f.setWindow({ open: true, until: f.timer.now() + 60000, reason: "session" });
  await f.link.start();
  await f.link.ensure();
  f.link.inspect = async () => { throw Error("tailscale: unexpected EOF"); };
  f.timer.advance(11000);
  assert.equal(await f.link.sync(), true, "still live");
  assert.deepEqual(f.runs, [on]);
  assert.ok(f.reports.includes("tailscale: unexpected EOF"));
  assert.equal(f.workers[0].connected, true);
});

test("a route that vanished from the daemon is switched on again, once a second at most", async (t) => {
  const f = fixture(t);
  f.setWindow({ open: true, until: f.timer.now() + 60000, reason: "session" });
  await f.link.start();
  await f.link.ensure();
  f.setConfig(structuredClone(privateRoute));
  f.timer.advance(11000);
  await f.link.sync();
  assert.deepEqual(f.runs, [on, on]);
  assert.equal(f.link.live, true);
});

test("stop removes the monitor and switches the route off without touching private Serve", async (t) => {
  const f = fixture(t);
  f.setWindow({ open: true, until: f.timer.now() + 60000, reason: "session" });
  await f.link.start();
  await f.link.ensure();
  await f.link.stop();
  assert.equal(f.getMonitor(), null);
  assert.deepEqual(f.getConfig(), privateRoute);
  assert.deepEqual(f.runs, [on, off]);
  assert.equal(fs.existsSync(f.file), false);
  await assert.rejects(f.link.ensure(), /stopped/);
});

test("startup removes only the exact recorded old background Funnel", async (t) => {
  const f = fixture(t);
  const oldTarget = "unix:/tmp/reach-old/public";
  f.setConfig({ ...route(oldTarget), TCP: { ...route().TCP, ...privateRoute.TCP }, Web: { ...route(oldTarget).Web, ...privateRoute.Web } });
  fs.writeFileSync(f.file, JSON.stringify({ version: 1, origin, target: oldTarget }));
  assert.equal(await f.link.start(), true);
  assert.deepEqual(f.runs, [off, on], "the old route goes, ours comes up");
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, "utf8")), { version: 1, origin, target });
  assert.equal(f.workers.length, 1);
});

test("a recorded route of our own is kept across a restart, window or not", async (t) => {
  for (const window of [{ open: true, until: 160000, reason: "session" }, closed]) {
    const kept = fixture(t);
    kept.setConfig(kept.withFunnel());
    fs.writeFileSync(kept.file, JSON.stringify({ version: 1, origin, target }));
    kept.setWindow(window);
    assert.equal(await kept.link.start(), true, "no blink on restart");
    assert.deepEqual(kept.runs, []);
    assert.equal(kept.workers.length, 1, "the janitor is leased again");
  }
});

test("an exact route of our own is used as is; foreground, extra-handler and unrelated routes are never changed", async (t) => {
  const variants = [
    // Exactly ours, recorded or not: used, never recreated.
    { config: route(), record: null, outcome: "opened" },
    { config: route(), record: { version: 1, origin: "https://other.tail1.ts.net", target }, outcome: "opened" },
    // Somebody else's, or not exactly ours: left alone, reported as a conflict.
    { config: { Foreground: { other: route() } }, record: { version: 1, origin, target }, outcome: /another service/ },
    { config: route("http://127.0.0.1:9000"), record: { version: 1, origin, target }, outcome: /another service/ },
    { config: { ...route(), Web: { [host]: { Handlers: { "/": { Proxy: target }, "/other": { Proxy: target } } } } }, record: { version: 1, origin, target }, outcome: /another service/ },
    { config: { ...route(), TCP: { 443: { HTTPS: true, TerminateTLS: "other" } } }, record: { version: 1, origin, target }, outcome: /another service/ },
  ];
  for (const variant of variants) {
    const f = fixture(t, { run: async (args) => { f.runs.push(args); } });
    f.setConfig(variant.config);
    if (variant.record) fs.writeFileSync(f.file, JSON.stringify(variant.record));
    f.setWindow({ open: true, until: f.timer.now() + 60000, reason: "invitation" });
    await f.link.start();
    const outcome = await f.link.ensure().then(() => "opened", (error) => error.message);
    if (variant.outcome === "opened") assert.equal(outcome, "opened", JSON.stringify(variant.config));
    else assert.match(outcome, variant.outcome, JSON.stringify(variant.config));
    assert.deepEqual(f.runs, [], "nothing on the port is ever changed in these cases");
    assert.deepEqual(f.getConfig(), variant.config);
  }
});

test("background ownership rejects foreground duplicates and preserves port 8443", () => {
  assert.equal(exactBackgroundFunnel(route(), origin, target), true);
  assert.equal(exactBackgroundFunnel({ ...route(), Foreground: { other: route() } }, origin, target), false);
  assert.equal(exactBackgroundFunnel({ Foreground: { other: route() } }, origin, target), false);
  assert.equal(exactBackgroundFunnel({ ...route(), Foreground: { private: privateRoute } }, origin, target), true);
});

test("a route that could not be switched on leaves only a dropped record behind", async (t) => {
  let inspections = 0;
  const f = fixture(t, { inspect: async () => { inspections++; return structuredClone(privateRoute); } });
  f.link.run = async () => { throw Error("tailscale: unexpected EOF"); };
  assert.equal(await f.link.start(), false, "the route could not be switched on");
  assert.ok(f.reports.includes("tailscale: unexpected EOF"));
  const after = inspections;
  await f.link.stop();
  assert.equal(inspections, after + 1, "the record written before the attempt is checked against the daemon");
  assert.equal(fs.existsSync(f.file), false, "a record with no route behind it is dropped");
});

// A stuck Tailscale CLI used to starve the janitor: sync() held the tick
// while `serve status` hung, the five-second lease ran out, and the watchdog
// switched Reach's own live route off (tailscale.log, Dec 4 05:24).
test("a Tailscale daemon that stops answering never starves the janitor's lease", async (t) => {
  let hang = true;
  const f = fixture(t, {
    inspect: async () => {
      if (hang) await new Promise(() => {});
      return structuredClone(privateRoute);
    },
  });
  void f.link.start().catch(() => {});
  await Promise.resolve();
  const child = f.workers[0];
  assert.ok(child, "the janitor is leased before the daemon is ever asked");
  const sent = () => child.messages.filter((m) => m.type === "lease");
  for (let i = 0; i < 8; i++) {
    f.timer.advance(1000);
    f.getMonitor()();
    await Promise.resolve();
  }
  assert.ok(sent().length >= 6, `the lease is renewed every tick while the daemon hangs (${sent().length})`);
  assert.ok(
    sent().at(-1).leaseUntil > f.timer.now(),
    "and the newest lease still has time left, so the route stays on",
  );
  hang = false;
});

// The janitor: a lease that is not renewed switches Reach's own route off.
function janitor(timer, { ours = true } = {}) {
  const runs = [], sent = [];
  const worker = new FunnelLeaseWorker({
    target, origin,
    inspect: async () => (ours ? { TCP: { 443: { HTTPS: true } }, Web: { [host]: { Handlers: { "/": { Proxy: target } } } }, AllowFunnel: { [host]: true } } : privateRoute),
    run: async (args) => { runs.push(args); },
    send: (message) => sent.push(message),
    now: timer.now, monotonic: timer.now, later: timer.later, cancel: timer.cancel,
  });
  return { worker, runs, sent };
}

// Tailscale answers `serve status --json` with plain text when its daemon is
// not up. The janitor used to report "Unexpected token 'T'" and give up, so
// Reach's public route stayed on with nothing behind it (tailscale.log, Dec 3-4).
test("janitor: a daemon that answers with words, then with JSON, still gets the route switched off", async () => {
  const timer = clock();
  const runs = [], sent = [];
  let answers = 0;
  const ours = { TCP: { 443: { HTTPS: true } }, Web: { [host]: { Handlers: { "/": { Proxy: target } } } }, AllowFunnel: { [host]: true } };
  const worker = new FunnelLeaseWorker({
    target, origin,
    inspect: async () => {
      // Twice the daemon is not up, then it answers properly.
      if (++answers <= 2) return serveStatus("The Tailscale daemon is not running.\n");
      return ours;
    },
    run: async (args) => { runs.push(args); },
    send: (message) => sent.push(message),
    now: timer.now, monotonic: timer.now, later: timer.later, cancel: timer.cancel,
    wait: async () => {},
  });
  worker.renew({ leaseUntil: timer.now() + 5000, windowUntil: timer.now() + 90000 });
  timer.advance(5000);
  await worker.closed;
  assert.equal(answers, 3, "the daemon is asked again instead of giving up at the first refusal");
  assert.deepEqual(runs, [off], "and the route is switched off once it can answer");
  assert.deepEqual(sent.map((m) => m.type), ["started", "stopping", "off", "closed"]);
});

test("the serve configuration is only ever read as JSON, with words reported plainly", () => {
  assert.deepEqual(serveStatus('{"TCP":{}}'), { TCP: {} });
  assert.throws(() => serveStatus("The Tailscale daemon is not running."), {
    message: "Tailscale did not answer with its serve configuration.",
  });
});

test("janitor: a lease nobody renews switches the route off after five seconds", async () => {
  const timer = clock();
  const { worker, runs, sent } = janitor(timer);
  assert.equal(worker.renew({ leaseUntil: timer.now() + 50000, windowUntil: timer.now() + 90000 }), true);
  assert.deepEqual(runs, []);
  timer.advance(4999);
  assert.deepEqual(runs, []);
  timer.advance(1);
  await worker.closed;
  assert.deepEqual(runs, [off]);
  assert.equal(worker.renew({ leaseUntil: timer.now() + 5000, windowUntil: timer.now() + 90000 }), false);
  assert.deepEqual(sent.map((m) => m.type), ["started", "stopping", "off", "closed"]);
});

test("janitor: a quiet stop from Reach leaves the route to Reach", async () => {
  const timer = clock();
  const { worker, runs } = janitor(timer);
  worker.renew({ leaseUntil: timer.now() + 5000, windowUntil: timer.now() + 60000 });
  await worker.stop("parent stopped");
  assert.deepEqual(runs, []);
});

test("janitor: never switches off a route that is not exactly Reach's", async () => {
  const timer = clock();
  const { worker, runs, sent } = janitor(timer, { ours: false });
  worker.renew({ leaseUntil: timer.now() + 5000, windowUntil: timer.now() + 60000 });
  timer.advance(5000);
  await worker.closed;
  assert.deepEqual(runs, []);
  assert.ok(sent.some((m) => m.type === "off" && m.changed === false));
});

test("janitor: a queued renewal cannot revive an expired lease before its timer runs", async () => {
  for (const expired of ["lease", "session"]) {
    let wall = 100000, mono = 0;
    const runs = [];
    const worker = new FunnelLeaseWorker({
      target, origin,
      inspect: async () => ({ TCP: { 443: { HTTPS: true } }, Web: { [host]: { Handlers: { "/": { Proxy: target } } } }, AllowFunnel: { [host]: true } }),
      run: async (args) => { runs.push(args); },
      now: () => wall, monotonic: () => mono,
      later: () => 1, cancel: () => {},
    });
    worker.renew({ leaseUntil: wall + 5000, windowUntil: wall + 10000 });
    if (expired === "lease") mono = 5000;
    else wall += 10000;
    assert.equal(worker.renew({ leaseUntil: wall + 5000, windowUntil: wall + 60000 }), false);
    await worker.closed;
    assert.deepEqual(runs, [off]);
  }
});

test("janitor: obeys the absolute window end and renews only while live", async () => {
  const timer = clock();
  const { worker, runs } = janitor(timer);
  const until = timer.now() + 2500;
  worker.renew({ leaseUntil: timer.now() + 5000, windowUntil: until });
  timer.advance(1000);
  worker.renew({ leaseUntil: timer.now() + 5000, windowUntil: until });
  timer.advance(1500);
  await worker.closed;
  assert.deepEqual(runs, [off]);
});

test("janitor: an invalid or expired initial lease ends without touching any route", async () => {
  for (const lease of [{}, { leaseUntil: 0, windowUntil: 0 }, { leaseUntil: Infinity, windowUntil: Infinity }]) {
    const runs = [];
    const worker = new FunnelLeaseWorker({ target, origin, run: async (args) => { runs.push(args); }, inspect: async () => route() });
    assert.equal(worker.renew(lease), false);
    await worker.closed;
    assert.deepEqual(runs, []);
  }
});

// The real janitor process, with a stand-in Tailscale command line that
// reports the route as Reach's own and records being asked to switch it off.
async function realJanitor(t, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reach-funnel-worker-"));
  const cli = path.join(dir, "tailscale-test");
  const marker = path.join(dir, "calls.txt");
  const status = JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: { [host]: { Handlers: { "/": { Proxy: target } } } }, AllowFunnel: { [host]: true } });
  fs.writeFileSync(cli, `#!${process.execPath}\nimport fs from 'node:fs';\nconst args = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify(args) + '\\n');\nif (args.includes('status')) process.stdout.write(${JSON.stringify(status)});\nprocess.exit(0);\n`, { mode: 0o755 });
  const child = fork(fileURLToPath(new URL("../scripts/funnel-lease-worker.mjs", import.meta.url)), [], {
    env: { ...process.env, REACH_TAILSCALE: cli }, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); fs.rmSync(dir, { recursive: true, force: true }); });
  const errors = [];
  child.stderr.on("data", (chunk) => errors.push(String(chunk)));
  const ended = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error("Janitor did not close: " + errors.join(""))), 6000);
    child.once("exit", () => { clearTimeout(timeout); resolve(); });
  });
  const started = new Promise((resolve) => child.on("message", (message) => { if (message.type === "started") resolve(); }));
  child.send({ type: "init", target, origin, leaseUntil: Date.now() + (mode === "disconnect" ? 3000 : 700), windowUntil: Date.now() + 10000 });
  await started;
  if (mode === "disconnect") child.disconnect();
  await ended;
  const calls = fs.readFileSync(marker, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls, [["serve", "status", "--json"], off]);
}

test("actual janitor process switches the route off on IPC disconnect", { skip: process.platform === "win32" ? "POSIX executable fixture" : false }, (t) => realJanitor(t, "disconnect"));
test("actual janitor process switches the route off when a frozen parent stops renewing", { skip: process.platform === "win32" ? "POSIX executable fixture" : false }, (t) => realJanitor(t, "frozen"));
