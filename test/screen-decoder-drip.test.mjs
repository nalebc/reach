import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";

// Dec 7, from Reach's own log on this computer: this iPhone's decoder failed
// mid-stream about once a minute, hour after hour, 72 times in one session,
// always "decoder restarted (1 this minute)" at 1920×1246. The rule that
// eases the stream counted three failures within one minute, so a steady drip
// one a minute never reached three in time: the picture never stepped down,
// the phone restarted its decoder for good, and every restart froze the
// picture until the next keyframe. Counted over five minutes, the drip is
// what it is: a stream this phone cannot decode at this size.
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
    this.onmessage?.({
      data: packet.buffer.slice(packet.byteOffset, packet.byteOffset + packet.length),
    });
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
  decode() {
    this.decoded = (this.decoded || 0) + 1;
  }
  reset() {
    this.state = "unconfigured";
  }
  close() {
    this.state = "closed";
  }
  shows() {
    this.init.output({ displayWidth: 1920, displayHeight: 1246, close() {} });
  }
  // Safari closes a decoder before telling the page it failed.
  fails() {
    this.state = "closed";
    this.init.error(new Error("Decoder failure"));
  }
}
const keyframe = { key: true, timestamp: 0, width: 1920, height: 1246, codec: "avc1.640032" };
const delta = { ...keyframe, key: false };

let dom, React, useRemoteScreen, forgetStepDowns, saved;
before(async () => {
  dom = await startDom({ mobile: true });
  saved = { WebSocket: globalThis.WebSocket, now: Date.now, windowNow: dom.window.Date.now };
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
  ({ useRemoteScreen, forgetStepDowns } = await dom.load("/src/useRemoteScreen.ts"));
});
after(async () => {
  globalThis.WebSocket = saved.WebSocket;
  Date.now = saved.now;
  dom.window.Date.now = saved.windowNow;
  delete globalThis.VideoDecoder;
  delete globalThis.EncodedVideoChunk;
  await dom?.close();
});

test("a decoder failing once a minute, hour after hour, steps the picture down", async () => {
  forgetStepDowns();
  FakeSocket.all.length = 0;
  FakeDecoder.all.length = 0;
  function Host() {
    const stream = useRemoteScreen(
      { url: "https://reach.test", token: "t", platform: "darwin" },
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
  const socket = FakeSocket.all[0];
  assert.equal(socket.sent.find((m) => m.type === "auth").maxWidth, 1920);
  socket.says({ type: "ready", format: "h264", display: "1" });

  // Each failure is more than a minute after the one before it, as this
  // phone's are: the old rule had forgotten every earlier one by then.
  let id = 1,
    ahead = 0;
  const travel = (ms) => {
    ahead += ms;
    const real = saved.now;
    const fake = () => real() + ahead;
    Date.now = fake;
    dom.window.Date.now = fake;
  };
  try {
    for (let round = 0; round < 3; round++) {
      socket.frame(id++, keyframe);
      const decoder = FakeDecoder.all.at(-1);
      decoder.shows();
      socket.frame(id++, delta);
      decoder.fails();
      travel(70000);
    }
  } finally {
    Date.now = saved.now;
    dom.window.Date.now = saved.windowNow;
  }

  const said = socket.sent.filter((m) => m.type === "diagnostic").map((m) => m.text);
  assert.equal(said.length, 3, "each failure is reported");
  assert.match(
    said.at(-1),
    /stepping down from 1920×1246 after 3 decoder restarts in five minutes/,
    "the third failure eases the stream instead of restarting the decoder again",
  );

  await settle(50);
  await dom.waitFor(() => FakeSocket.all[1]?.sent.length, 3000);
  const next = FakeSocket.all[1].sent.find((m) => m.type === "auth");
  assert.ok(
    next.maxWidth < 1920,
    `the new stream is smaller than 1920 (asked for ${next.maxWidth})`,
  );
  await view.unmount();
});

test("a missing canvas context after wake cannot count as a frame or prevent recovery", async () => {
  forgetStepDowns();
  FakeSocket.all.length = 0;
  let stream;
  function Host() {
    stream = useRemoteScreen({ url: "https://reach.test", token: "t", platform: "darwin" },
      true, true, "primary", "auto", 0, false);
    return React.createElement("canvas", { ref: stream.canvas });
  }
  const view = await dom.render(React.createElement(Host));
  try {
    await dom.waitFor(() => FakeSocket.all[0]?.sent.length);
    const socket = FakeSocket.all[0];
    socket.says({ type: "ready", format: "h264", display: "1" });
    let calls = 0, draws = 0;
    stream.canvas.current.getContext = () => ++calls === 1 ? null : {
      isContextLost: () => calls === 2, drawImage: () => draws++,
    };
    socket.frame(1, keyframe);
    const decoder = FakeDecoder.all.at(-1);
    for (let i = 1; i <= 3; i++) {
      decoder.shows();
      await settle(70);
      assert.equal(stream.ready, i === 3);
      assert.equal(draws, i === 3 ? 1 : 0);
    }
  } finally { await view.unmount(); }
});
