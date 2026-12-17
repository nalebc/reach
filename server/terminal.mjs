import { loadPty, releaseExitedPty } from "./pty-helper.mjs";
import os from "node:os";
import { id, fail } from "./core.mjs";
import { powershellCall } from "./powershell.mjs";
import { windowsTerminal } from "./windows-shell.mjs";
const pty = loadPty();
// The last lines a shell printed, as plain text, for the Home cards. Full-screen
// programs (Codex, vim) redraw with cursor moves, so they get no preview.
export function terminalPreview(buffer, lines = 2) {
  const tail = String(buffer || "").slice(-8000);
  const left = tail.lastIndexOf("\x1b[?1049l");
  if (tail.lastIndexOf("\x1b[?1049h") > left) return null;
  // Only what the shell printed after a full-screen program closed.
  return (left >= 0 ? tail.slice(left + 8) : tail)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .split("\n")
    .map((line) =>
      // A carriage return redraws the line; keep what is left visible.
      (line.split("\r").filter((part) => part.trim()).pop() || "")
        .replace(/[\x00-\x1f\x7f]/g, "")
        .trimEnd(),
    )
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
    .slice(-lines)
    .map((line) => line.slice(0, 120));
}
// ConPTY can discard input sent before the interactive shell starts.
// Keep the first write ahead of user keystrokes, and never resend it.
export function firstTerminalWrite(proc, text) {
  let pending = true;
  const cancel = () => {
    pending = false;
    clearTimeout(timer);
    data.dispose();
    exit.dispose();
  };
  const flush = () => {
    if (!pending) return;
    cancel();
    proc.write(text);
  };
  const data = proc.onData(chunk => {
    if (terminalPreview(chunk)?.length) flush();
  });
  const exit = proc.onExit(cancel);
  // Custom prompts can be entirely escape sequences or silent.
  const timer = setTimeout(flush, 3000);
  timer.unref();
  return flush;
}

export class Terminals {
  sessions = new Map();
  create({ cwd, name, clientId, cols = 90, rows = 28, command = "", input = "", powershell = false }) {
    if (
      [...this.sessions.values()].filter((s) => s.status === "running")
        .length >= 12
    )
      throw fail(
        409,
        "You already have 12 running terminals. Close one first.",
      );
    for (const [key, session] of this.sessions) {
      if (this.sessions.size < 50) break;
      if (session.status !== "running" && session.listeners.size === 0)
        this.sessions.delete(key);
    }
    if (this.sessions.size >= 50)
      throw fail(
        409,
        "Too many terminal sessions. Disconnect completed sessions first.",
      );
    // Shells inherit the user's login environment, never the companion's pairing configuration.
    const env = {
      ...process.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    };
    for (const k of Object.keys(env)) if (k.startsWith("REACH_")) delete env[k];
    // Windows: the owner's own shell, as $SHELL is on a Mac (windows-shell.mjs).
    // An agent's command needs one that runs a program by its path:
    // PowerShell or cmd; with another (bash, WSL), PowerShell opens for it.
    // An install or update is PowerShell's own text (agent-install.mjs):
    // always PowerShell, whatever the owner's shell.
    const chosen = process.platform === "win32" ? windowsTerminal({ command, powershell, call: powershellCall }) : null;
    const windows = chosen?.shell;
    const typed = chosen ? chosen.typed : command;
    const shell = windows
      ? windows.file
      : process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
    const proc = pty.spawn(
      shell,
      windows ? windows.args : ["-l"],
      {
        name: "xterm-256color", cols, rows, cwd, env,
        // The bundled ConPTY releases its native host on natural shell exit.
        // Windows' inbox backend in node-pty 1.1.0 leaks that host per session.
        ...(process.platform === "win32" ? { useConptyDll: true } : {}),
      },
    );
    const session = {
      id: id(),
      clientId,
      name: String(name || `Terminal ${this.sessions.size + 1}`).slice(0, 80),
      cwd,
      createdAt: new Date().toISOString(),
      status: "running",
      closing: false,
      buffer: "",
      proc,
      listeners: new Set(),
      seq: 0,
    };
    proc.onData((data) => {
      session.buffer = (session.buffer + data).slice(-256000);
      session.seq++;
      for (const fn of session.listeners)
        fn({ type: "data", data, seq: session.seq });
    });
    let finished;
    session.ended = new Promise((resolve) => { finished = resolve; });
    proc.onExit(({ exitCode }) => {
      releaseExitedPty(proc);
      finished();
      session.status = "exited";
      session.exitCode = exitCode;
      for (const fn of session.listeners) fn({ type: "exit", exitCode });
    });
    this.sessions.set(session.id, session);
    // Server-resolved agent command (never client text), run once the shell
    // starts, written as that shell runs a program (& in PowerShell).
    if (command) proc.write(`${typed}\r`);
    // Or text the person chose to run (a chat's play button), typed as they
    // would type it: each line ends with Enter.
    else if (input) {
      const text = input.replace(/\r?\n/g, "\r") + "\r";
      if (windows) session.flushInitial = firstTerminalWrite(proc, text);
      else proc.write(text);
    }
    return this.meta(session);
  }
  meta(s) {
    return {
      id: s.id,
      clientId: s.clientId,
      name: s.name,
      cwd: s.cwd,
      status: s.status,
      createdAt: s.createdAt,
      exitCode: s.exitCode,
      preview: terminalPreview(s.buffer),
    };
  }
  list() {
    return [...this.sessions.values()].map((s) => this.meta(s)).reverse();
  }
  get(id) {
    const s = this.sessions.get(id);
    if (!s)
      throw fail(
        404,
        "Terminal not found. Sessions end when the companion restarts.",
      );
    return s;
  }
  close(id) {
    const s = this.get(id);
    // DELETE followed immediately by shutdown must not kill the same native
    // ConPTY handle twice. That can crash the Windows companion.
    if (s.status === "running" && !s.closing) {
      s.closing = true;
      s.proc.kill();
    }
    return s.ended;
  }
  async dispose() {
    const ended = [...this.sessions.keys()].map((id) => this.close(id));
    let timer;
    try {
      await Promise.race([
        Promise.all(ended),
        new Promise((resolve) => { timer = setTimeout(resolve, 6000); timer.unref(); }),
      ]);
    } finally { clearTimeout(timer); }
  }
}
