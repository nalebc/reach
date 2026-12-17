import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { startCleanReach } from "./helpers/clean-machine.mjs";
import { fakeTailscale, tailnetPreload, HOST } from "./helpers/fake-tailscale.mjs";

// First-run matrix T16, W1, W5, W6: ./reach in Tailscale mode, as a new
// person runs it, against a stand-in Tailscale (this computer's own is never
// asked or changed). What the terminal says, and whether the start page opens
// for a phone without the Tailscale app.
const mac = { skip: process.platform !== "darwin" && process.platform !== "linux", timeout: 60000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tailscaleMode = (scenario = {}, env = {}) => async (root, home) => {
  const fake = await fakeTailscale(root, scenario);
  await fs.mkdir(path.join(root, ".reach"), { recursive: true });
  await fs.writeFile(
    path.join(root, ".reach", "preferences.json"),
    JSON.stringify({ version: 1, owner: { userId: "42", login: "owner@example.test" }, folders: [home], stayAwake: "always", httpsPort: 8443 }),
  );
  return { env: { REACH_TAILSCALE: fake.cli, ...env }, preloads: [tailnetPreload(fake.state)], fake };
};
const start = (t, scenario, env) => {
  let fake;
  const prepare = tailscaleMode(scenario, env);
  return startCleanReach(t, {
    args: { local: false, stayAwake: false },
    pair: false,
    ready: /Approve new devices here|Preparing your permanent phone link/,
    // Public DNS/TLS readiness has its own browser-link contract tests.
    // This disposable launcher never contacts the host's real public network.
    launchCode: 'browserCheck: async () => process.env.FAKE_DNS === "missing" ? { ready: false, reason: "Tailscale is still publishing this computer’s public address." } : { ready: true }',
    prepare: async (root, home) => {
      const prepared = await prepare(root, home);
      fake = prepared.fake;
      return prepared;
    },
  }).then((reach) => ({ ...reach, fake }));
};
const windowFile = (root) => path.join(root, ".reach", "quick", "pairing-window.json");
const exists = (file) => fs.access(file).then(() => true, () => false);

test("someone at the terminal: the one address, its QR, both ways in, and a pairing window", mac, async (t) => {
  const reach = await start(t, {}, { FAKE_TTY: "1" });
  const text = reach.output();
  assert.ok(text.includes(`Open on your phone: https://${HOST}\n`), text);
  assert.match(text, /With the Tailscale app on your phone, it connects privately straight away/);
  assert.match(text, /No Tailscale app\? Open this link in any browser to connect securely and approve the code here/);
  assert.match(text, /▄|█/, "a QR");
  assert.equal(await exists(windowFile(reach.root)), true, "the start page answers for now");
  const state = await reach.fake.read();
  // Its own routes, through the stand-in only.
  assert.equal(state.serve.Web[`${HOST}:8443`].Handlers["/"].Proxy.startsWith("unix:"), true);
  assert.equal(state.serve.AllowFunnel[`${HOST}:443`], true);
  // On a Mac the private route stays Tailscale's own (a background route to
  // its owner-only socket); only Windows holds it in the foreground.
  assert.ok(state.calls.some((args) => args[0] === "serve" && args[1] === "--bg" && args.at(-1).startsWith("unix:")), "a background route");
  assert.equal(state.serve.Foreground, undefined);
  const status = JSON.parse(await fs.readFile(path.join(reach.root, ".reach", "host-status.json"), "utf8"));
  assert.equal(status.link, `https://${HOST}`, "./reach status and ./reach pair know the one address");
});

test("nobody at the terminal (piped, or the background service): no window by itself", mac, async (t) => {
  const reach = await start(t, {});
  assert.match(reach.output(), /same link reconnects automatically with the phone app on or off/);
  assert.equal(await exists(windowFile(reach.root)), false);
});

test("Funnel not allowed: keep the permanent owner link and explain the required host setup", mac, async (t) => {
  const reach = await start(t, { funnelDenied: true }, { FAKE_TTY: "1" });
  const text = reach.output();
  assert.ok(text.includes(`Preparing your permanent phone link: https://${HOST}\n`), text);
  assert.doesNotMatch(text, /Your phone needs the Tailscale app|▄|█/);
  // Tailscale's own words and the page that allows it; no internal paths.
  assert.match(text, /Funnel is not enabled on your tailnet\./);
  assert.match(text, /Reach: finish Tailscale setup: https:\/\/login\.tailscale\.com\/f\/funnel\?node=nMac/);
  const why = text.split("\n").find((line) => line.includes("Funnel is not enabled"));
  assert.doesNotMatch(why, /Command failed|tailscale funnel|unix:/);
  assert.equal(await exists(windowFile(reach.root)), true, "startup records its bounded pairing window while Funnel is unavailable");
});

test("Funnel enabled later: an unattended start updates its link without opening pairing by itself", mac, async t => {
  const reach = await start(t, { funnelDenied: true });
  await reach.fake.setStatus({ funnelDenied: false });
  const deadline = Date.now() + 8000;
  // Recovery prints a heading, QR and instructions in separate writes. Wait
  // for the final instruction, not an earlier stdout chunk.
  while (!/same link reconnects automatically with the phone app on or off/.test(reach.output()) && Date.now() < deadline) await sleep(30);
  assert.match(reach.output(), /browser connection is ready/);
  assert.match(reach.output(), /same link reconnects automatically with the phone app on or off/);
  const status = JSON.parse(await fs.readFile(path.join(reach.root, ".reach", "host-status.json"), "utf8"));
  assert.equal(status.link, `https://${HOST}`);
  assert.equal(await exists(windowFile(reach.root)), false, "no automatic window on unattended recovery");
});

test("Funnel enabled after the original pairing window expires does not renew it", mac, async t => {
  const reach = await start(t, { funnelDenied: true }, { FAKE_TTY: "1" });
  const expired = { until: Date.now() - 1000 };
  await fs.writeFile(windowFile(reach.root), JSON.stringify(expired));
  await reach.fake.setStatus({ funnelDenied: false });
  const deadline = Date.now() + 8000;
  while (!/same link reconnects automatically with the phone app on or off/.test(reach.output()) && Date.now() < deadline) await sleep(30);
  assert.match(reach.output(), /browser connection is ready/);
  assert.match(reach.output(), /same link reconnects automatically with the phone app on or off/);
  assert.deepEqual(JSON.parse(await fs.readFile(windowFile(reach.root), "utf8")), expired);
});

test("port 443 used by another service: left alone while permanent owner setup waits", mac, async (t) => {
  const other = { TCP: { 443: { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } };
  const reach = await start(t, { serve: other }, { FAKE_TTY: "1" });
  assert.match(reach.output(), /Preparing your permanent phone link/);
  assert.doesNotMatch(reach.output(), /▄|█/);
  assert.match(reach.output(), /used by another service/);
  const state = await reach.fake.read();
  assert.equal(state.serve.Web[`${HOST}:443`].Handlers["/"].Proxy, "http://127.0.0.1:3000", "never replaced");
  await sleep(10);
});

test("a Terminal window Reach opened by itself (a restart from the phone) opens no window", mac, async (t) => {
  const reach = await start(t, {}, { FAKE_TTY: "1", REACH_OPENED_BY: "restart" });
  assert.match(reach.output(), /same link reconnects automatically with the phone app on or off/);
  assert.equal(await exists(windowFile(reach.root)), false);
});

test("the restart and sign-in scripts say Reach was opened for you", async () => {
  const { loginScript } = await import("../scripts/login-start.mjs");
  assert.match(loginScript("/r", "/n", { restart: true, env: {} }), /^export REACH_OPENED_BY=restart$/m);
  assert.match(loginScript("/r", "/n", { env: {} }), /^export REACH_OPENED_BY=login$/m);
});

// T15: the Tailscale command line and its daemon at different versions drop
// long connections; said once, at start.
test("Tailscale's command line and daemon at different versions: said at start", mac, async (t) => {
  const reach = await start(t, { version: "1.90.0", daemonVersion: "1.84.2" });
  assert.match(reach.output(), /Tailscale's command line \(1\.90\.0\) and its daemon \(1\.84\.2\) are different versions/);
});

// W7: Tailscale hasn't published the one address on the internet yet: the
// phone with the app is fine, browser sign-in waits; said next to the link.
test("the public name not published yet: said next to the link", mac, async (t) => {
  const reach = await start(t, {}, { FAKE_TTY: "1", FAKE_DNS: "missing" });
  const deadline = Date.now() + 5000;
  while (!/still publishing this computer/.test(reach.output()) && Date.now() < deadline) await sleep(50);
  assert.match(reach.output(), /Tailscale is still publishing this computer/);
});

test("the public name published (or unknown): nothing is said", mac, async (t) => {
  const reach = await start(t, {}, { FAKE_TTY: "1" });
  await sleep(500);
  assert.doesNotMatch(reach.output(), /hasn't published/);
});

test("sandboxed macOS Serve rejection explains private phone pairing without silently switching modes", mac, async t => {
  await assert.rejects(start(t, { sandboxedMac: true }), /--phone-app/);
});

test("phone app mode verifies the account and serves only a temporary private route with single-use pairing", mac, async t => {
  let fake;
  const prepare = tailscaleMode({ sandboxedMac: true });
  const reach = await startCleanReach(t, {
    args: { local: false, phoneApp: true, stayAwake: false, healthWaitMs: 5000 },
    prepare: async (...args) => {
      const result = await prepare(...args);
      fake = result.fake;
      return result;
    },
    pair: false, ready: /First, on your phone/,
  });
  const state = await fake.read();
  assert.ok(!state.calls.some(args => args[0] === "funnel" || args.includes("--bg")));
  const sessions = Object.values(state.serve.Foreground);
  assert.equal(sessions.length, 1);
  const target = sessions[0].Web[HOST + ":8443"].Handlers["/"].Proxy;
  assert.match(target, /^http:\/\/127\.0\.0\.1:\d+$/);
  const [, a, b] = reach.output().match(/Pairing code: (\d{4}) (\d{4})/);
  const pair = () => fetch(target + "/api/pair", {
    method: "POST", headers: { "Content-Type": "application/json", Host: HOST + ":8443" },
    body: JSON.stringify({ code: a + b, name: "phone" }),
  });
  const first = await pair();
  assert.ok((await first.json()).token);
  assert.equal((await pair()).ok, false);
  reach.child.kill("SIGTERM");
  await reach.exited;
  assert.deepEqual((await fake.read()).serve, {});
});

test("after a sandboxed Mac rejects Serve, choose private pairing in the same terminal and get a QR", mac, async t => {
  const prepare = tailscaleMode({ sandboxedMac: true }, { FAKE_TTY: "1", TERM: "dumb" });
  const reach = await startCleanReach(t, {
    args: { local: false, stayAwake: false, phoneStep: true, healthWaitMs: 5000 },
    prepare: async (...args) => {
      const result = await prepare(...args);
      result.preloads.push("data:text/javascript," + encodeURIComponent('Object.defineProperty(process.stdin,"isTTY",{value:true});'));
      return result;
    },
    pair: false, ready: /Stop here/,
  });
  assert.doesNotMatch(reach.output(), /Pairing code:/);
  // A failed launch used to exit the whole process five seconds later.
  await sleep(5500);
  assert.doesNotMatch(reach.output(), /shutdown took too long/);
  assert.equal(reach.child.exitCode, null);
  const start = Date.now();
  reach.stdin.write("1\n");
  while (!reach.output().includes("Scan with your phone camera") && Date.now() - start < 12000 && reach.child.exitCode === null) await sleep(25);
  t.diagnostic("Choice to QR in simulated Tailscale setup: " + (Date.now() - start) + "ms");
  assert.match(reach.output(), /▄|█/, reach.output());
  assert.match(reach.output(), /Pairing code:/);
  reach.child.kill("SIGTERM");
  await reach.exited;
});

test("an occupied local port is left intact and the new listener can pair", mac, async t => {
  const { createServer } = await import("node:http");
  const occupied = createServer((req, res) => res.end("original"));
  await new Promise(resolve => occupied.listen(0, "127.0.0.1", resolve));
  t.after(() => occupied.close());
  const port = occupied.address().port;
  const reach = await startCleanReach(t, { args: { port } });
  assert.match(reach.output(), /local port .* is busy/);
  assert.equal(await (await fetch("http://127.0.0.1:" + port)).text(), "original");
  assert.ok(reach.token);
});

test("sandboxed Serve uses verified foreground routes for browser and phone after a 501", mac, async t => {
  const prepare = tailscaleMode({ sandboxedMac: true, version: "1.104.0" }, { FAKE_TTY: "1" });
  let fake;
  const reach = await startCleanReach(t, {
    args: { local: false, stayAwake: false, healthWaitMs: 6000 },
    launchCode: 'macPeerCheck: { check: async () => true, close: async () => {} }, browserCheck: async () => ({ ready: true })',
    pair: false, ready: /Approve new devices here/,
    prepare: async (...args) => { const result = await prepare(...args); fake = result.fake; return result; },
  });
  assert.match(reach.output(), /verified Tailscale port/);
  await sleep(5500);
  assert.doesNotMatch(reach.output(), /shutdown took too long/);
  assert.equal(reach.child.exitCode, null);
  assert.match(reach.output(), /No Tailscale app/);
  assert.doesNotMatch(reach.output(), /\/r-[A-Za-z0-9_-]{43}/);
  const sessions = Object.values((await fake.read()).serve.Foreground);
  assert.equal(sessions.length, 2);
  for (const port of [443, 8443]) {
    const target = sessions.find(s => s.Web?.[HOST + ":" + port]).Web[HOST + ":" + port].Handlers["/"].Proxy;
    assert.match(target, /^http:\/\/127\.0\.0\.1:\d+\/r-/);
  }
  const http = await import("node:http");
  const through = async (port, path) => {
    const session = (await fake.sessions()).find(s => s.config.TCP?.[port]);
    return new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: session.proxy, path, agent: false,
        headers: { Host: port === 443 ? HOST : HOST + ":" + port } }, res => {
        let body = "";
        res.on("data", chunk => body += chunk);
        res.on("end", () => resolve({ status: res.statusCode, body }));
      }).on("error", reject);
    });
  };
  const privateLogin = await through(8443, "/api/auth/method");
  assert.equal(JSON.parse(privateLogin.body).eligible, true);
  const browser = await through(443, "/reach-start.json");
  assert.equal(JSON.parse(browser.body).product, "Reach");
  assert.ok((await through(443, "/api/device")).status >= 400);
  reach.child.kill("SIGTERM");
  await reach.exited;
  assert.deepEqual((await fake.read()).serve, {});
});
