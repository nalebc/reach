import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";

// The phone's stream keeps smooth H.264 video. A server asking it to
// reconnect (a restart, an app's window being refit) must never switch it to
// still images: that once left phones on 20 fps JPEG after every Reach
// restart. Only this phone's decoder failing before a single frame, three
// times in a minute, does, and the computer is told why. A decoder that fails
// is replaced on the same connection: reconnecting took a second or two, and
// Reach's log said only "Decoder failure".
class FakeSocket {
  static OPEN = 1;
  static all = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeSocket.all.push(this);
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(data) {
    this.sent.push(typeof data === "string" ? JSON.parse(data) : data);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setTimeout(() => this.onclose?.({ code: 1000, reason: "" }), 0);
  }
  says(message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  frame(id, meta) {
    const json = Buffer.from(JSON.stringify(meta));
    const packet = Buffer.alloc(8 + json.length + 4);
    packet.writeUInt32BE(id, 0);
    packet.writeUInt32BE(json.length, 4);
    json.copy(packet, 8);
    this.onmessage?.({ data: packet.buffer.slice(packet.byteOffset, packet.byteOffset + packet.length) });
  }
}
class FakeDecoder {
  static all = [];
  constructor(init) {
    this.init = init;
    this.state = "unconfigured";
    this.decodeQueueSize = 0;
    FakeDecoder.all.push(this);
  }
  configure(config) {
    this.config = config;
    this.state = "configured";
  }
  decode(chunk) {
    if (this.state !== "configured") throw new Error("VideoDecoder is not configured");
    (this.chunks ??= []).push(chunk);
  }
  reset() {
    this.state = "unconfigured";
  }
  // Safari closes a decoder before telling the page it failed.
  fails(message = "Decoder failure") {
    this.state = "closed";
    this.init.error(new Error(message));
  }
  shows() {
    this.init.output({ displayWidth: 1320, displayHeight: 2868, close() {} });
  }
  close() {
    this.state = "closed";
  }
}
const keyframe = { key: true, timestamp: 0, width: 1320, height: 2868, codec: "avc1.64002a" };
const delta = { ...keyframe, key: false };

let dom, React, useRemoteScreen, forgetStepDowns, PHONE_START_WIDTH, saved;
before(async () => {
  dom = await startDom({ mobile: true });
  // These stream tests require a drawable surface. The default jsdom
  // context is null, covered separately in screen-decoder-drip.test.mjs.
  dom.window.HTMLCanvasElement.prototype.getContext = function (type) {
    return type === "2d" ? { drawImage: () => { this.dataset.painted = "true"; } } : null;
  };
  saved = { WebSocket: globalThis.WebSocket };
  globalThis.WebSocket = FakeSocket;
  globalThis.VideoDecoder = dom.window.VideoDecoder = FakeDecoder;
  globalThis.EncodedVideoChunk = class {
    constructor(init) {
      Object.assign(this, init);
    }
  };
  Object.defineProperty(dom.window.screen, "width", { value: 440, configurable: true });
  Object.defineProperty(dom.window.screen, "height", { value: 956, configurable: true });
  Object.defineProperty(dom.window, "devicePixelRatio", { value: 3, configurable: true });
  React = dom.React;
  ({ useRemoteScreen, forgetStepDowns, PHONE_START_WIDTH } = await dom.load("/src/useRemoteScreen.ts"));
});
after(async () => {
  globalThis.WebSocket = saved.WebSocket;
  delete globalThis.VideoDecoder;
  delete globalThis.EncodedVideoChunk;
  await dom?.close();
});

async function watch(platform = "darwin", { remember = false } = {}) {
  // Each test starts fresh unless it checks what the page remembered.
  if (!remember) forgetStepDowns();
  FakeSocket.all.length = 0;
  FakeDecoder.all.length = 0;
  let stream;
  function Host() {
    stream = useRemoteScreen(
      { url: "https://reach.test", token: "t", platform },
      true,
      true,
      "primary",
      "auto",
      0,
      false,
    );
    return React.createElement("canvas", { ref: stream.canvas });
  }
  const view = await dom.render(React.createElement(Host));
  await dom.waitFor(() => FakeSocket.all[0]?.sent.length);
  return { view, state: () => stream };
}
const auth = (i) => FakeSocket.all[i].sent.find((m) => m.type === "auth");

// Oct 12: the full 2868×1862 stream restarted the iPhone's decoder every
// 10–25 s. A phone starts at 1920 across (it shows about 2000 px even on its
// side); a tablet or a computer keeps its full resolution.
test("the stream starts at a size a phone decodes reliably, on H.264; tablets keep their full resolution", async () => {
  const { view } = await watch();
  assert.equal(PHONE_START_WIDTH, 1920);
  assert.deepEqual(
    { format: auth(0).format, maxWidth: auth(0).maxWidth, maxFps: auth(0).maxFps },
    { format: "h264", maxWidth: 1920, maxFps: 30 },
  );
  await view.unmount();
  Object.defineProperty(dom.window.screen, "width", { value: 1024, configurable: true });
  Object.defineProperty(dom.window.screen, "height", { value: 1366, configurable: true });
  try {
    const tablet = await watch();
    assert.equal(auth(0).maxWidth, Math.min(3840, 1366 * 3), "its full resolution");
    assert.equal(auth(0).maxFps, undefined, "and its full frame rate");
    await tablet.view.unmount();
  } finally {
    Object.defineProperty(dom.window.screen, "width", { value: 440, configurable: true });
    Object.defineProperty(dom.window.screen, "height", { value: 956, configurable: true });
  }
});

test("a server asking to reconnect keeps H.264, never still images", async () => {
  const { view, state } = await watch();
  FakeSocket.all[0].says({ type: "ready", format: "h264", display: "1" });
  FakeSocket.all[0].says({ type: "error", error: "Reach is shutting down.", retryable: true });
  await dom.waitFor(() => FakeSocket.all[1]?.sent.length, 3000);
  assert.equal(auth(1).format, "h264");
  assert.equal(state().fallback, false);
  await view.unmount();
});

test("a failed decoder is replaced on the same connection, from the next keyframe", async () => {
  const { view, state } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1" });
  socket.frame(1, keyframe);
  const first = FakeDecoder.all[0];
  first.shows();
  socket.frame(2, delta);
  first.fails();
  const told = socket.sent.find((m) => m.type === "diagnostic");
  assert.match(told.text, /decoder restarted \(1 in five minutes\): Video decoder: Decoder failure/);
  assert.match(told.text, /screen 1320×2868 avc1\.64002a · after 1 frames · 2 chunks since its keyframe, the last a delta · \d+ queued then/, "the log says what failed");
  socket.frame(3, delta);
  assert.equal(FakeDecoder.all.length, 2, "a new decoder");
  assert.deepEqual(socket.sent.at(-1), { type: "ack", id: 3, keyframe: true }, "asks for a keyframe");
  socket.frame(4, keyframe);
  assert.equal(FakeDecoder.all[1].chunks.length, 1, "decodes from the keyframe");
  // Safari's late word about the old decoder doesn't touch the new one.
  first.init.error(new Error("Decoder failure"));
  socket.frame(5, delta);
  assert.equal(FakeDecoder.all.length, 2);
  assert.equal(FakeDecoder.all[1].chunks.length, 2);
  await settle(50);
  assert.equal(FakeSocket.all.length, 1, "no reconnect");
  assert.equal(socket.readyState, 1);
  assert.equal(state().fallback, false);
  await view.unmount();
});

test("a decode into a decoder Safari already closed restarts it the same way", async () => {
  const { view } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1" });
  socket.frame(1, keyframe);
  FakeDecoder.all[0].shows();
  FakeDecoder.all[0].state = "closed"; // its error event is still on the way
  socket.frame(2, delta);
  socket.frame(3, delta);
  assert.equal(FakeDecoder.all.length, 2);
  assert.match(socket.sent.find((m) => m.type === "diagnostic").text, /decoder restarted .*after 1 frames/);
  assert.deepEqual(socket.sent.at(-1), { type: "ack", id: 3, keyframe: true });
  await settle(50);
  assert.equal(FakeSocket.all.length, 1, "no reconnect");
  await view.unmount();
});

test("a decoder still starting up is not reset for its queue, nor the stream stepped down", async () => {
  const { view } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1" });
  socket.frame(1, keyframe);
  const starting = FakeDecoder.all[0];
  for (let id = 2; id < 20; id++) {
    starting.decodeQueueSize = id; // Safari holds chunks until its decoder exists
    socket.frame(id, delta);
  }
  assert.equal(starting.state, "configured", "never reset");
  assert.equal(starting.chunks.length, 19, "every chunk kept");
  assert.equal(socket.sent.filter((m) => m.type === "diagnostic").length, 0);
  // Once it shows frames, a growing queue is a phone falling behind again.
  starting.shows();
  starting.decodeQueueSize = 5;
  socket.frame(20, delta);
  assert.equal(starting.state, "unconfigured");
  await view.unmount();
  assert.equal(auth(0).maxWidth, 1920);
});

test("a decoder failing before its first frame gets the phone a moment before the next", async () => {
  const { view, state } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1" });
  socket.frame(1, keyframe);
  FakeDecoder.all[0].fails();
  socket.frame(2, delta);
  socket.frame(3, keyframe);
  assert.equal(FakeDecoder.all.length, 1, "no new decoder straight away");
  assert.deepEqual(socket.sent.at(-1), { type: "ack", id: 3, keyframe: false }, "the stream carries on");
  await settle(1100);
  socket.frame(4, delta);
  assert.equal(FakeDecoder.all.length, 2, "then a new one");
  assert.deepEqual(socket.sent.at(-1), { type: "ack", id: 4, keyframe: true });
  assert.equal(state().fallback, false);
  assert.equal(FakeSocket.all.length, 1);
  await view.unmount();
});

test("only decoders failing before their first frame switch to still images, and the computer hears why", async () => {
  const { view, state } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1" });
  let id = 1;
  for (let round = 0; round < 3; round++) {
    if (round) await settle(round === 1 ? 1100 : 2100);
    socket.frame(id++, delta); // a new decoder asks for a keyframe
    socket.frame(id++, keyframe);
    FakeDecoder.all.at(-1).fails();
    const told = socket.sent.filter((m) => m.type === "diagnostic").at(-1);
    assert.match(
      told.text,
      round < 2 ? /decoder restarted .*before its first frame/ : /switching to still images: Video decoder: Decoder failure/,
    );
  }
  assert.equal(FakeDecoder.all.length, 3);
  await dom.waitFor(() => FakeSocket.all[1]?.sent.length, 3000);
  assert.equal(state().fallback, true);
  assert.equal(auth(1).format, "jpeg");
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

test("decoders that fail mid-stream keep the video", async () => {
  const { view, state } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1" });
  for (let id = 1; id <= 2; id++) {
    socket.frame(id, keyframe);
    FakeDecoder.all.at(-1).shows();
    FakeDecoder.all.at(-1).fails();
  }
  assert.equal(FakeDecoder.all.length, 2, "each failure gets a new decoder");
  await settle(50);
  assert.equal(FakeSocket.all.length, 1);
  assert.equal(FakeSocket.all[0].readyState, 1, "the connection stays open");
  assert.equal(state().fallback, false);
  await view.unmount();
});

// The phone's decoder failing mid-stream again and again at full size (the
// log showed it at 2868×1862): one size smaller, still video, never still
// images for that.
test("a third mid-stream decoder failure in a minute steps the video down a size", async () => {
  const { view, state } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1" });
  for (let id = 1; id <= 3; id++) {
    socket.frame(id, keyframe);
    FakeDecoder.all.at(-1).shows();
    FakeDecoder.all.at(-1).fails();
  }
  assert.match(socket.sent.filter((m) => m.type === "diagnostic").at(-1).text, /stepping down from 1320×2868/);
  await dom.waitFor(() => FakeSocket.all[1]?.sent.length, 3000);
  assert.equal(auth(1).format, "h264", "still video");
  assert.equal(auth(1).maxWidth, Math.round(1920 * 0.75), "one size smaller");
  assert.equal(state().fallback, false);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

// "The live screen degrades and never stops": a step down keeps the last
// picture as it was (not dimmed, no "Reconnecting…", still usable), and the
// page remembers it, so the Screen reopened doesn't climb back into failures.
test("a step down keeps the picture crisp while the smaller stream starts, and is remembered", async () => {
  const { view, state } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1" });
  for (let id = 1; id <= 3; id++) {
    socket.frame(id, keyframe);
    FakeDecoder.all.at(-1).shows();
    if (id === 1) await settle(20);
    FakeDecoder.all.at(-1).fails();
  }
  await dom.waitFor(() => FakeSocket.all[1]?.sent.length, 3000);
  assert.equal(state().ready, true, "the last picture stays");
  assert.equal(state().connecting, false, "not dimmed, nothing to say");
  assert.equal(state().cause, "");
  // The smaller stream's first picture: on with it, still quiet.
  const next = FakeSocket.all[1];
  next.says({ type: "ready", format: "h264", display: "1" });
  next.frame(1, { ...keyframe, width: 990, height: 2151 });
  FakeDecoder.all.at(-1).init.output({ displayWidth: 990, displayHeight: 2151, close() {} });
  await dom.waitFor(() => state().width === 990);
  assert.equal(state().connecting, false);
  await view.unmount();
  // Reopened: it starts at the size that worked.
  const again = await watch("darwin", { remember: true });
  assert.equal(auth(0).maxWidth, Math.round(1920 * 0.75));
  await again.view.unmount();
  // A step down that takes long says so (then the picture dims).
  forgetStepDowns();
});

// A blip used to blank the screen into the loading scene, wait up to 30 s,
// and leave nothing in Reach's log. Now the last picture stays (the toolbar
// says "Connecting…"), the retry comes within seconds, and the new connection
// tells the computer why the old one ended.
test("a dropped stream keeps the last picture, retries soon and says why", async () => {
  const { view, state } = await watch();
  try {
    const socket = FakeSocket.all[0];
    socket.says({ type: "ready", format: "h264", display: "1" });
    socket.frame(1, keyframe);
    FakeDecoder.all[0].shows();
    await dom.waitFor(() => state().ready);
    assert.equal(dom.document.querySelector("canvas").dataset.painted, "true");
    socket.close();
    // A slow runner can take longer than a fixed pause to re-render.
    await dom.waitFor(() => state().connecting, 1500);
    assert.equal(state().ready, true, "the picture stays");
    assert.equal(state().width, 1320);
    await dom.waitFor(() => FakeSocket.all[1]?.sent.length >= 2, 1500);
    const told = FakeSocket.all[1].sent.find((m) => m.type === "diagnostic");
    assert.match(told.text, /^screen reconnecting \(1× since the last frame\) after: Screen connection ended\. Reconnecting… · closed 1000 · /);
    assert.match(told.text, /last frame \d+\.\d s ago/);
    // Back: the next frame takes over with no loading scene in between.
    FakeSocket.all[1].says({ type: "ready", format: "h264", display: "1" });
    FakeSocket.all[1].frame(1, keyframe);
    FakeDecoder.all.at(-1).shows();
    await dom.waitFor(() => !state().connecting);
    assert.equal(state().ready, true);
  } finally {
    await view.unmount();
  }
});

test("the computer's quality reports say when the link is slow, without flickering", async () => {
  const { view, state } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1", fps: 60 });
  socket.frame(1, keyframe);
  FakeDecoder.all[0].shows();
  await dom.waitFor(() => state().ready);
  const report = (ackLatency, targetFps) =>
    socket.says({ type: "quality", fps: 20, bitrate: 1500000, ackLatency, targetFps });
  // One late acknowledgment is not a slow link.
  report(450, 60);
  await settle(5);
  assert.equal(state().slow, false);
  assert.equal(state().latency, 450);
  report(80, 60);
  report(90, 60);
  await settle(5);
  assert.equal(state().slow, false);
  // Two struggling seconds in a row are: here the computer had to lower the
  // frame rate well below what it aims for.
  report(120, 30);
  report(130, 30);
  await settle(5);
  assert.equal(state().slow, true);
  // It takes three fine seconds to call the link fine again.
  report(70, 60);
  report(60, 60);
  await settle(5);
  assert.equal(state().slow, true);
  report(60, 60);
  await settle(5);
  assert.equal(state().slow, false);
  assert.equal(state().latency, 60);
  await view.unmount();
});

test("batched quality reports keep their own slow-link and recovery transitions", async () => {
  const { view, state } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1", fps: 60 });
  socket.frame(1, keyframe);
  FakeDecoder.all[0].shows();
  await dom.waitFor(() => state().ready);
  const report = (ackLatency) => socket.says({ type: "quality", ackLatency, targetFps: 60 });
  try {
    report(450);
    await settle(10);
    assert.equal(state().slow, false, "one poor report does not cross the threshold");
    report(50);
    await settle(10);
    assert.equal(state().slow, false);

    report(450);
    report(450);
    report(50);
    await settle(10);
    assert.equal(state().slow, true, "two poor reports followed by only one good report stay slow");
    assert.equal(state().latency, 50);

    report(50);
    report(50);
    report(450);
    await settle(10);
    assert.equal(state().slow, false, "three good reports recover before the next single poor report");
    assert.equal(state().latency, 450);

    report(450);
    report(450);
    report(50);
    report(50);
    await settle(10);
    assert.equal(state().slow, true, "repeated poor reports remain slow through only two good reports");
    report(50);
    await settle(10);
    assert.equal(state().slow, false, "the third good report completes recovery");
  } finally {
    await view.unmount();
  }
});

test("no fresh picture keeps the last picture and names the cause while reconnecting", async () => {
  const { view, state } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1" });
  socket.frame(1, keyframe);
  FakeDecoder.all[0].shows();
  await dom.waitFor(() => state().ready);
  globalThis.WebSocket = class extends FakeSocket {
    constructor(url) {
      super(url);
      setTimeout(() => this.close(), 5);
    }
  };
  try {
    socket.close();
    await settle(3000);
    assert.equal(state().ready, true, "still the last picture at 3 s");
    await settle(3500);
    assert.equal(state().ready, true, "still the last picture past 5 s");
    assert.equal(state().connecting, true);
    assert.ok(state().cause, "the cause is named");
  } finally {
    globalThis.WebSocket = FakeSocket;
  }
  await view.unmount();
});

// A Mac that sleeps or locks has no picture to send; its helper says so about
// once a second. That used to be silence: "stalled, reconnecting" every 15 s.
test("a sleeping or locked Mac keeps the last picture, says why, and never counts as a stall", { timeout: 20000 }, async () => {
  const { view, state } = await watch();
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1" });
  socket.frame(1, keyframe);
  FakeDecoder.all[0].shows();
  await dom.waitFor(() => state().ready);
  try {
    // Past the 10 s watchdog, told every 2 s.
    for (let i = 0; i < 6; i++) {
      socket.says({ type: "status", idle: i < 3 ? "asleep" : "locked" });
      await settle(5);
      if (i === 0)
        assert.deepEqual(
          { idle: state().idle, cause: state().cause, ready: state().ready, connecting: state().connecting },
          { idle: "asleep", cause: "Mac asleep", ready: true, connecting: true },
        );
      await settle(2000);
    }
    assert.equal(FakeSocket.all.length, 1, "the same connection throughout");
    assert.equal(socket.readyState, 1);
    assert.equal(state().idle, "locked");
    assert.equal(state().cause, "Mac locked");
    assert.equal(state().ready, true, "the last picture stays");
    assert.equal(state().error, "");
    // Pictures again: live, nothing to say.
    socket.says({ type: "status", idle: "" });
    socket.frame(2, keyframe);
    FakeDecoder.all.at(-1).shows();
    await dom.waitFor(() => !state().connecting);
    assert.equal(state().idle, "");
    assert.equal(state().cause, "");
  } finally {
    await view.unmount();
  }
});

test("a locked Windows PC is said as one", async () => {
  const { view, state } = await watch("win32");
  const socket = FakeSocket.all[0];
  socket.says({ type: "ready", format: "h264", display: "1" });
  socket.frame(1, keyframe);
  FakeDecoder.all[0].shows();
  await dom.waitFor(() => state().ready);
  try {
    socket.says({ type: "status", idle: "locked" });
    await settle(5);
    assert.equal(state().cause, "Windows PC locked");
  } finally {
    await view.unmount();
  }
});

// A Windows PC without an H.264 encoder sends still images (audit #26):
// the phone hears which video the computer sends and why not a better one,
// in the computer's own words, as plain text.
test("the computer's word for its video, and why it isn't better, reach the Screen page as plain text", async () => {
  const { view, state } = await watch("win32");
  const socket = FakeSocket.all[0];
  try {
    const why = "This N edition of Windows has no H.264 video encoder: it comes with the Media Feature Pack (Settings, Apps, Optional features). Until then, the screen comes as still images.";
    socket.says({ type: "ready", format: "jpeg", fps: 20, display: "DISPLAY1", video: "Still images", videoWhy: why });
    await dom.waitFor(() => state().video === "Still images");
    assert.equal(state().videoWhy, why);
    assert.equal(state().format, "jpeg");
    // A newer stream says it's H.264 from Windows itself; no why.
    socket.says({ type: "ready", format: "h264", fps: 60, display: "DISPLAY1", video: "H.264, hardware" });
    await dom.waitFor(() => state().video === "H.264, hardware");
    assert.equal(state().videoWhy, "");
    // Never markup or control characters, never a page of text.
    socket.says({ type: "ready", format: "h264", fps: 60, display: "DISPLAY1", video: { html: "<b>" }, videoWhy: `\u001b[2J${"x".repeat(1000)}` });
    await dom.waitFor(() => state().video === "");
    assert.equal(state().videoWhy.length, 400);
    assert.doesNotMatch(state().videoWhy, /\u001b/);
  } finally {
    await view.unmount();
  }
});

// Each interface edit (agents edit it all day) reloaded an open phone, mid-
// stream, back to the loading scene.
test("a live screen holds off the new-interface reload until it closes", async () => {
  const { busyHere } = await dom.load("/src/build-reload.ts");
  const { view } = await watch();
  assert.equal(busyHere(dom.document), true, "busy while the screen is open");
  await view.unmount();
  assert.equal(busyHere(dom.document), false, "free once it's closed");
});
