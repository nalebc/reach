import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import { macPeerCheck, signedExtension } from "../server/mac-tailscaled-peer.mjs";

test("the signed Mac proxy must own the exact client socket throughout verification", async () => {
  const socket = { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 4567, remotePort: 7654 };
  const row = "tcp4 0 0 127.0.0.1.7654 127.0.0.1.4567 ESTABLISHED 0 0 1 1 sample:123";
  const probe = (first, second = first, verify = async pid => pid === "123") => {
    const tables = [first, second];
    return macPeerCheck({ inspect: async () => tables.shift(), verify }).check(socket);
  };
  assert.equal(await probe(row), true);
  const legacy = "Proto Recv-Q Send-Q Local Address Foreign Address (state) rxbytes txbytes rhiwat shiwat pid epid state options\n";
  const numeric = row.replace("sample:123", "123 456 00102 00000");
  assert.equal(await probe(legacy + numeric), true);
  assert.equal(await probe(legacy + numeric.replace("123 456", "456 123")), false, "epid cannot stand in for pid");
  assert.equal(await probe(numeric), false, "unknown numeric layout");
  assert.equal(await probe(legacy + numeric.replace("123 456", "0 123")), false);
  assert.equal(await probe(row, row.replace("123", "124")), false);
  assert.equal(await probe(row + "\n" + row), false);
  assert.equal(await probe(row.replace("7654", "7655")), false);
  assert.equal(await probe(row.replace("ESTABLISHED", "TIME_WAIT")), false);
  assert.equal(await probe(row, row, async () => { throw Error("not signed"); }), false);
  assert.equal(await probe(row, row, async () => { socket.destroyed = true; return true; }), false);
});

test("real Mac loopback identifies the peer and rejects a non-Tailscale process", {skip:process.platform !== "darwin"}, async t => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = net.connect(server.address().port, "127.0.0.1");
  const [socket] = await once(server, "connection");
  t.after(() => { socket.destroy(); client.destroy(); server.close(); });
  const check = macPeerCheck({verify: async pid => Number(pid) === process.pid});
  assert.equal(await check.check(socket), true);
  assert.equal(await signedExtension(process.pid), false);
  assert.equal(await macPeerCheck().check(socket), false);
});
