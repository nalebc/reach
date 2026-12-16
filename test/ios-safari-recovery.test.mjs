import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { build } from "esbuild";
import { closeServer } from "./helpers/close-server.mjs";

// Disposable Apple simulators only. WebKit, React and storage are real.
// The remote computer, pointer events and Tailscale packet paths are synthetic.
const run = promisify(execFile);
const sim = (...args) => run("xcrun", ["simctl", ...args], { timeout: 150000 });
const enabled = process.platform === "darwin" && process.env.REACH_TEST_SAFARI_RECOVERY === "1";
for (const kind of ["iPhone-16", "iPad-Air-11-inch-M3"]) test(`Safari simulator private handoff and interrupted input on ${kind}`, {
  skip: !enabled && "requires REACH_TEST_SAFARI_RECOVERY=1 and iOS Simulator", timeout: 300000,
}, async t => {
  const source = await build({ entryPoints: ["test/helpers/safari-recovery.tsx"], bundle: true, write: false,
    platform: "browser", target: "safari17", jsx: "automatic", loader: { ".svg": "dataurl", ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"' } });
  const result = Promise.withResolvers();
  let pageRequested = false;
  const server = http.createServer((req, res) => {
    if (req.url === "/") {
      pageRequested = true;
      res.setHeader("Content-Type", "text/html");
      return res.end('<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div><script src="/case.js"></script>');
    }
    if (req.url === "/case.js") {
      res.setHeader("Content-Type", "text/javascript");
      return res.end(source.outputFiles[0].contents);
    }
    if (req.method === "POST" && req.url === "/result") {
      let body = "";
      req.on("data", chunk => { if (body.length < 2048) body += chunk; });
      req.on("end", () => { res.end(); result.resolve(body); });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => closeServer(server));
  const runtimes = JSON.parse((await sim("list", "runtimes", "--json")).stdout).runtimes;
  const runtime = runtimes.filter(r => r.isAvailable && r.identifier.includes(".iOS-")).at(-1);
  assert.ok(runtime, "Install an iOS simulator runtime");
  const id = (await sim("create", "Reach Safari test", "com.apple.CoreSimulator.SimDeviceType." + kind, runtime.identifier)).stdout.trim();
  assert.match(id, /^[a-f0-9-]{36}$/i);
  t.after(async () => {
    await sim("shutdown", id).catch(() => {});
    await sim("delete", id);
  });
  await sim("boot", id);
  await sim("bootstatus", id, "-b");
  // SpringBoard can take a little longer than bootstatus on a cold iPad.
  // An openurl timeout can also arrive after Safari has run the fixture.
  const url = "http://127.0.0.1:" + server.address().port + "/";
  for (let attempt = 0; ; attempt++) {
    try {
      await Promise.race([sim("openurl", id, url), result.promise]);
      break;
    } catch (error) {
      if (error.code !== 60) throw error;
      // Never restart a running test, even if simctl reports a timeout.
      if (pageRequested) break;
      if (attempt >= 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 3000));
      if (pageRequested) break;
      t.diagnostic("Retrying Safari launch before first page request");
    }
  }
  const timer = setTimeout(() => result.reject(Error("Safari did not finish the fixture")), 60000);
  t.after(() => clearTimeout(timer));
  assert.deepEqual(JSON.parse(await result.promise), { paths: ["browser", "native", "browser", "native"], clicks: 1, held: 0, sameOrigin: true });
});
