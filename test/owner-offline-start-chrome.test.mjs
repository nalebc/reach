import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import crypto from 'node:crypto';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { build } from 'esbuild';
import { findChrome, launchChrome, openTab, testCertificate } from './helpers/headless-chrome.mjs';

const binary = findChrome();
for (const restart of [false, true]) test(restart ? 'real Chrome rechecks the cached owner link after a host restart' : 'real Chrome keeps the permanent owner link usable after native HTTP is lost, with no in-page Tailscale sign-in', {
  skip: !process.env.CI && !binary && 'Chrome is not installed', timeout: 150000,
}, async t => {
  assert.ok(binary, 'Chrome is required in CI');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-owner-offline-'));
  const host = 'owner.offline.ts.net', origin = `https://${host}`, dist = path.resolve('dist');
  const cert = await testCertificate(dir, host), app = express(), calls = [];
  // A generous limit: this fixture reads files per request (CodeQL js/missing-rate-limiting).
  app.use(rateLimit({ windowMs: 60_000, limit: 10_000, standardHeaders: false, legacyHeaders: false }));
  let browser, tab, offline = false, seed = true, workspace = false;
  const server = https.createServer(cert, (req, res) => {
    calls.push({ path: new URL(req.url, origin).pathname, method: req.method, bearer: !!req.headers.authorization });
    if (offline) return res.destroy();
    app(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await browser?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  const glue = Buffer.from(`
    globalThis.Go = class { importObject={}; run(){ return new Promise(()=>{}); } };
    globalThis.reachTailnet = options => {
      globalThis.fixtureNodeCount = (globalThis.fixtureNodeCount || 0) + 1;
      let events, state='NeedsLogin';
      globalThis.fixtureBrowserRequests=[];
      globalThis.fixtureCompleteSignIn=()=>{
        const hex=value=>Array.from(new TextEncoder().encode(typeof value==='string'?value:JSON.stringify(value)),b=>b.toString(16).padStart(2,'0')).join('');
        const saved={_machinekey:'privkey:'+ '1'.repeat(64),'_current-profile':'profile',_profiles:{fixture:{Key:'profile',NodeID:'browser'}},profile:{Config:{PrivateNodeKey:'privkey:'+ '2'.repeat(64),NodeID:'browser'}}};
        for(const [key,value] of Object.entries(saved)) options.stateStorage.setState(key,hex(value));
        state='Running';events.state(state);
      };
      return {start(cb){events=cb;cb.state(state);},status(){return {self:{state},peers:[]};},
        login(){events.authURL('https://login.tailscale.com/a/fixture');},wake(){},logout(){throw Error('Unexpected logout');},
        fetch(request){
          if(request.headers.some(value=>String(value).toLowerCase()==='authorization')) throw Error('Unapproved browser cannot send credentials');
          const path=new URL(request.url).pathname;
          globalThis.fixtureBrowserRequests.push({path,method:request.method});
          const body=path==='/api/auth/method'?{method:'tailscale',eligible:true}:path==='/api/auth/requests'?{id:'fixture',secret:'pending-secret',expiresAt:Date.now()+60000,verification:'TEST 123'}:{status:'pending'};
          const bytes=new TextEncoder().encode(JSON.stringify(body));let read=false;
          return {abort(){},response:Promise.resolve({status:200,statusText:'OK',headers:[],read:async()=>read?null:(read=true,bytes),cancel(){}})};
        },websocket(){throw Error('Unapproved browser cannot open work sockets');}};
    };
  `);
  const config = { product: 'Reach', origin, home: origin, instance: 'fixture', name: 'Fixture Mac',
    tailnet: { wasm: `reach-tailnet.${hash(wasm).slice(0, 12)}.wasm`, exec: `wasm_exec.${hash(glue).slice(0, 12)}.js` } };
  const bundle = (await build({ stdin: { contents: 'export { watchOwnerEnrollment } from "./src/owner-connection.ts";', resolveDir: process.cwd() },
    bundle: true, write: false, format: 'iife', globalName: 'Fixture', platform: 'browser' })).outputFiles[0].text;
  app.get('/fixture.js', (_req, res) => res.type('js').send(bundle));
  let workerUnavailableUntil = 0, refusedWorkerRequests = 0;
  app.get('/sw.js', (_req, res, next) => {
    if (Date.now() >= workerUnavailableUntil) return next();
    refusedWorkerRequests++;
    res.sendStatus(503);
  });
  let restarted = false, confirmed = false, signedProbes = 0;
  app.get('/reach-start.json', (_req, res) => res.json(confirmed ? { ...config, instance: 'replacement' } : config));
  app.get('/api/health', (req, res) => {
    if (!restarted || !req.get('Reach-Device-Signature')) return res.sendStatus(404);
    signedProbes++;
    res.json({ product: 'Reach', instance: 'replacement' });
  });
  app.post('/api/device/owner-connection', (_req, res) => res.json({ connection: '11111111-1111-4111-8111-111111111111' }));
  app.get('/tailnet/' + config.tailnet.wasm, (_req, res) => res.type('application/wasm').send(wasm));
  app.get('/tailnet/' + config.tailnet.exec, (_req, res) => res.type('js').send(glue));
  app.use((req, res, next) => {
    if (req.path === '/' && seed) return res.type('html').send('<!doctype html><title>Owner setup</title><script src="/fixture.js"></script>');
    if (req.path === '/' || req.path.startsWith('/files/')) return res.sendFile(workspace ? 'index.html' : 'start.html', { root: dist });
    next();
  });
  app.use(express.static(dist));
  app.use((_req, res) => res.sendStatus(404));
  browser = await launchChrome(t, { binary, spki: cert.spki,
    args: [`--host-resolver-rules=MAP ${host}:443 127.0.0.1:${server.address().port}`] });
  const version = await browser.send('Browser.getVersion');
  const fresh = async () => {
    if (tab) {
      const target = await tab.send('Target.getTargetInfo');
      await browser.send('Target.closeTarget', { targetId: target.targetInfo.targetId });
    }
    tab = await openTab(browser); await tab.send('Network.enable');
  };
  // Each expression is fixed test code; it's named on this side if it never holds.
  const wait = async (expression, timeout = 15000) => {
    try {
      // Keep each DevTools command within its own 20 s liveness budget.
      // A long cache retry wait belongs to the test, not one browser RPC.
      for (const until = Date.now() + timeout; Date.now() < until;) {
        try { if (await tab.evaluate(`Boolean(${expression})`)) return; }
        catch (error) { if (!/navigated|Cannot find context|Execution context was destroyed/.test(error.message)) throw error; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw Error('Missing state');
    } catch (error) {
      const state = await tab.evaluate(`(async () => ({
        visibility: document.visibilityState,
        enabled: localStorage.getItem('reach.offline-shell.enabled'),
        setup: globalThis.setupStates?.map(value => value.state),
        workers: (await navigator.serviceWorker.getRegistrations()).map(value => ({ active: value.active?.state, installing: value.installing?.state, waiting: value.waiting?.state })),
        caches: await caches.keys(),
      }))()`).catch(() => null);
      throw Error(`${error.message}: ${expression}; ${JSON.stringify({ state, refusedWorkerRequests, requests: calls.slice(-20), problems: tab.problems })}`);
    }
  };
  // Values go to fixed page code as DevTools call arguments, never spliced in.
  const call = async (fn, ...args) => {
    const { result: page } = await tab.send('Runtime.evaluate', { expression: 'globalThis' });
    const { result, exceptionDetails } = await tab.send('Runtime.callFunctionOn', {
      objectId: page.objectId, functionDeclaration: fn, arguments: args.map(value => ({ value })), awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  await fresh(); await tab.navigate(origin + '/');
  // Startup keeps working and retries its public code cache while the worker
  // endpoint is temporarily unavailable. This exceeds the old 15 s cache wait.
  workerUnavailableUntil = restart ? 0 : Date.now() + 20000;
  const peer = { id: 'fixture', computerId: 'computer', name: 'Mac', platform: process.platform, url: origin, token: 'FIXTURE-NATIVE-ONLY' };
  await call(`function (peer) {
    localStorage.setItem('reach.ways','1');localStorage.setItem('reach.devices',JSON.stringify([peer]));localStorage.setItem('reach.active','fixture');
    globalThis.setupStates=[];globalThis.stopSetup=Fixture.watchOwnerEnrollment(peer,s=>setupStates.push(s),{deferBrowser:true});
  }`, peer);
  // Register proof before asking the owner to start the browser runtime.
  await wait('setupStates.at(-1)?.state === "setup"');
  // prepareOfflineShell has a 90 s deadline. Its worker bootstrap can fail
  // temporarily and retry; keep every recovery/access assertion after readiness.
  await wait('localStorage.getItem("reach.offline-shell.enabled") === "v1"', 90000);
  if (!restart) assert.ok(refusedWorkerRequests >= 2, 'worker startup failures are retried');
  assert.equal(await tab.evaluate('localStorage.getItem("reach.browser.devices")'), null);
  const native = await tab.evaluate('localStorage.getItem("reach.devices")');
  const leaks = await tab.evaluate(`(async()=>{for(const name of await caches.keys()){if(!name.startsWith('reach-static-'))continue;const cache=await caches.open(name);for(const key of await cache.keys()){if((await (await cache.match(key)).text()).includes('FIXTURE-NATIVE-ONLY'))return true}}return false})()`);
  assert.equal(leaks, false);
  const posts = calls.filter(call => call.method !== 'GET').length;
  assert.equal(posts, 1, 'one browser proof registered on the native route');
  await tab.send('Network.clearBrowserCache'); offline = true; seed = false;
  await fresh();
  const address = origin + '/files/example?view=1';
  const navigation = await tab.send('Page.navigate', { url: address });
  assert.equal(navigation.errorText, undefined, 'a genuine new document opens at the unchanged portless URL');
  const signIn = '[...document.querySelectorAll("a")].some(a=>a.href.startsWith("https://login.tailscale.com/"))';
  const startPage = '!!document.getElementById("start") && document.title !== "Reconnecting to Reach"';
  await wait(startPage);
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(await tab.evaluate(signIn), false, 'no Tailscale sign-in beside the app');
  assert.equal(await tab.evaluate('globalThis.fixtureNodeCount || 0'), 0, 'the in-page Tailscale node is never started');
  assert.equal(await tab.evaluate('location.href'), address);
  assert.equal(await tab.evaluate('localStorage.getItem("reach.devices")'), native);
  assert.equal(await tab.evaluate('localStorage.getItem("reach.offline-shell.enabled")'), 'v1');
  assert.equal(calls.filter(call => call.method !== 'GET').length, posts, 'no invitation, command or other action is replayed');
  if (restart) {
    // A restart changes the instance while the cached startup generation stays pinned.
    restarted = true;
    offline = false;
    await tab.evaluate('window.dispatchEvent(new Event("online"))');
    for (const until = Date.now() + 8000; !signedProbes && Date.now() < until;)
      await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(signedProbes);
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(await tab.evaluate(startPage), true, 'health alone cannot replace a pinned instance');
    confirmed = true;
    await tab.evaluate('window.dispatchEvent(new Event("online"))');
    await wait('document.documentElement.dataset.connection === "funnel" && !document.getElementById("start")');
    assert.ok(signedProbes >= 3, 'the fresh instance is checked before opening');
    assert.equal(await tab.evaluate('location.href'), address);
    await fresh();
    assert.ok(calls.filter(call => call.method !== 'GET').slice(posts).every(call =>
      call.method === 'POST' && call.path === '/api/device/ws-ticket'));
    return;
  }
  // Reproduce the reported failure with no snapshot, including cache eviction.
  await tab.evaluate('(async()=>{for(const name of await caches.keys())if(name.startsWith("reach-static-"))await caches.delete(name)})()');
  await fresh();
  const empty = await tab.send('Page.navigate', { url: address });
  assert.equal(empty.errorText, undefined);
  await wait('document.title === "Reconnecting to Reach"');
  assert.equal(await tab.evaluate('location.href'), address);
  assert.match(await tab.evaluate('document.body.textContent'), /retry automatically/);
  offline = false;
  // The retry replaces the document, so poll from outside its execution
  // context instead of losing a page-owned promise during navigation.
  let restored = false;
  for (const until = Date.now() + 18000; Date.now() < until;) {
    // start.html carries #start statically; the retry marker leaves the
    // address once its scripts run.
    try { if (await tab.evaluate(`${startPage} && !location.search.includes("reach-reconnect")`)) { restored = true; break; } }
    catch (error) { if (!/navigated|Cannot find context|Execution context was destroyed/.test(error.message)) throw error; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(restored, 'automatic retry restores the start page');
  assert.equal(await tab.evaluate('location.href'), address, 'automatic GET retry opens the same link when native HTTP returns');
  assert.equal(await tab.evaluate(signIn), false);
  // A cold workspace (including old private-port app shells) can have saved
  // native credentials but no live Device. It must still expose sign-in.
  workspace = true;
  const workspaceAddress = origin + '/'; // installed manifest's start_url
  await fresh();
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenOrientation: { type: 'portraitPrimary', angle: 0 } });
  await tab.send('Page.navigate', { url: workspaceAddress });
  await wait('!!document.querySelector(".connection-state-actions a")');
  assert.match(await tab.evaluate('document.body.textContent'), /One quick sign-in/);
  assert.doesNotMatch(await tab.evaluate('document.body.textContent'), /Your computer is out of reach/);
  assert.equal(await tab.evaluate('!!document.querySelector(".fleet-mesh")'), false, 'connection setup is not buried under the disconnected fleet panel');
  assert.ok(await tab.evaluate('document.querySelector(".connection-state-actions a").getBoundingClientRect().bottom < innerHeight'), 'sign-in is visible on a phone viewport');
  if (process.env.REACH_TEST_RECONNECT_SCREENSHOT) {
    const capture = await tab.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(process.env.REACH_TEST_RECONNECT_SCREENSHOT, Buffer.from(capture.data, 'base64'));
  }
  assert.equal(await tab.evaluate('location.href'), workspaceAddress);
  assert.equal(calls.filter(call => call.method !== 'GET').length, posts, 'a cold workspace resumes its saved proof without source access');
  // Legacy app-only clients also get the initial browser approval flow inside
  // this workspace, with no native bearer sent through the new browser node.
  await call(`function (peers) { localStorage.setItem('reach.devices', JSON.stringify(peers)); }`, [{ ...peer, token: 'FIXTURE-LEGACY-ONLY' }]);
  await fresh(); await tab.send('Page.navigate', { url: workspaceAddress });
  await wait('!!document.querySelector(".connection-state-actions a")');
  await tab.evaluate('fixtureCompleteSignIn()');
  await wait('fixtureBrowserRequests.some(request=>request.path==="/api/auth/requests")');
  await wait('document.body.textContent.includes("TEST 123")');
  assert.equal(await tab.evaluate('location.href'), workspaceAddress);
  assert.equal(await tab.evaluate('localStorage.getItem("reach.browser.devices")'), null, 'initial sign-in is not owner approval');
  assert.equal(await tab.evaluate('JSON.parse(localStorage.getItem("reach.devices"))[0].token'), 'FIXTURE-LEGACY-ONLY');
  assert.equal(await tab.evaluate('fixtureBrowserRequests.filter(request=>request.path==="/api/auth/requests").length'), 1, 'one normal approval request, no command replay');
  t.diagnostic(JSON.stringify({ chrome: version.product, host: process.platform,
    actual: 'Production startup bundle, service worker, CacheStorage, portless HTTPS, cold documents, real connection failures, automatic page recovery',
    modeled: 'Tailscale WASM/sign-in, native owner grant and VPN loss; no physical phone or Windows host' }));
});
