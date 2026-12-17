import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const requirement = 'anchor apple generic and ((certificate leaf[field.1.2.840.113635.100.6.1.9] and identifier "io.tailscale.ipn.macos.network-extension") or (certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "W5364U7YZB" and identifier "io.tailscale.ipn.macsys.network-extension"))';

// Inspect the client half of the live TCP connection. The server half is
// Reach itself. A process name, forwarding headers or the route key alone
// cannot establish who owns the client socket.
export function clientPid(table, source, destination) {
  const matches = table.split("\n").map(line => line.trim().split(/\s+/)).filter(cols =>
    cols[0] === "tcp4" && cols[3] === "127.0.0.1." + source &&
    cols[4] === "127.0.0.1." + destination && cols[5] === "ESTABLISHED");
  if (matches.length !== 1) return null;
  const fields = matches[0];
  // Older netstat prints numeric pid and epid columns. Only accept the
  // owning pid in a known layout. The adjacent effective pid can differ.
  const header = table.split("\n", 3).find(line => /^Proto\s+Recv-Q\s+Send-Q\s/.test(line));
  if (header && /\(state\)\s+rxbytes\s+txbytes\s+rhiwat\s+shiwat\s+pid\s+epid\s/.test(header))
    return /^[1-9]\d*$/.test(fields[10]) ? fields[10] : null;
  const pid = /:([1-9]\d*)$/.exec(fields[10])?.[1];
  return pid || null;
}

export async function signedExtension(pid) {
  if (!/^[1-9]\d*$/.test(pid)) return false;
  try {
    await run("/usr/bin/codesign", ["-v", "-R=" + requirement, String(pid)], { timeout: 2500 });
    return true;
  } catch { return false; }
}

export function macPeerCheck({ inspect = async () => (await run("/usr/sbin/netstat",
  ["-anv", "-p", "tcp"], { timeout: 2000, maxBuffer: 8 * 1024 * 1024 })).stdout,
  verify = signedExtension } = {}) {
  return {
    async close() {},
    async check(socket) {
      const { remotePort, localPort } = socket;
      const open = () => !socket.destroyed && socket.remoteAddress === "127.0.0.1" &&
        socket.localAddress === "127.0.0.1" && socket.remotePort === remotePort && socket.localPort === localPort;
      if (!open()) return false;
      const owner = async () => clientPid(await inspect(), remotePort, localPort);
      try {
        const pid = await owner();
        return !!pid && open() && await verify(pid) && await owner() === pid && open();
      } catch { return false; }
    },
  };
}
