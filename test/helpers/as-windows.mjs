// Preloaded (`node --import`) into a child Reach so it takes its Windows paths
// on a Mac or Linux: process.platform says win32. Node's path module and the
// programs it can run stay the host's, so only Reach's own branching is tested.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

Object.defineProperty(process, "platform", { value: "win32" });

// On Windows `\\.\pipe\name` is a kernel object, not a file. On a Mac it is
// just a relative path, so listening on one left a socket file called
// `\\.\pipe\reach-agent-hook-…` wherever the child was started: 339 of them
// had piled up in the repo (bug bash #9). The pretence belongs to this shim,
// so the shim keeps its litter out of the repo: every pipe name becomes one
// short socket path under the temp folder, the same one for both ends, so a
// child that listens and a child that connects still meet.
const PIPES = "\\\\.\\pipe\\";
const dir = path.join(os.tmpdir(), "reach-as-windows-pipes");
const socketFor = (name) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Short: a Unix socket path is limited to about 104 characters.
  return path.join(dir, `${crypto.createHash("sha1").update(name).digest("hex").slice(0, 24)}.sock`);
};
const mapped = (value) => (typeof value === "string" && value.startsWith(PIPES) ? socketFor(value) : value);
// A path is given as a string, as options with a path, or (net.connect) as
// the already-normalised array Node hands to Socket.prototype.connect. That
// array carries a private symbol marking it normalised, so it is changed
// where it is rather than copied.
const place = (args) => {
  if (typeof args[0] === "string") args[0] = mapped(args[0]);
  else if (Array.isArray(args[0])) place(args[0]);
  else if (args[0] && typeof args[0] === "object" && typeof args[0].path === "string")
    args[0].path = mapped(args[0].path);
  return args;
};

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  return listen.apply(this, place(args));
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  return connect.apply(this, place(args));
};
