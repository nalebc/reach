import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { atomicJson, loadJson } from "../core.mjs";
import { wholeChat } from "../chat-providers/adapters.mjs";
import { createAntigravityAccountUsage } from "./account-usage.mjs";

export { wholeChat };

// Antigravity local conversation reader & live CLI runner:
// Scans Antigravity CLI and IDE brain directories (~/.gemini/antigravity-cli/brain
// and ~/.gemini/antigravity/brain) AND drives live interactive turns + new Gemini /
// Antigravity conversations via the local `agy` CLI (`--output-format stream-json`).

const execFileAsync = promisify(execFile);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_SUFFIX_RE = /^(.+?)-(none|minimal|low|medium|high|xhigh|max)$/i;
const NAME_EFFORT_RE = /\s*\((none|minimal|low|medium|high|xhigh|extra\s+high|max)\)\s*$/i;

const FALLBACK_RAW_MODELS = [
  { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { id: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
];

export const ANTIGRAVITY_MODES = [
  { id: "auto", label: "Auto" },
  { id: "accept-edits", label: "Accept edits" },
  { id: "plan", label: "Plan" },
];
const VALID_MODES = new Set(ANTIGRAVITY_MODES.map((m) => m.id));

// Splits an Antigravity model ID like "gemini-4-neon-high" into its base model
// ("gemini-4-neon") and effort level ("high"). Models without an effort suffix
// (like "gemini-pro-orchestrator-neon") keep effort: null.
export function parseAntigravityModelVariant(rawId, rawName = "") {
  const id = String(rawId || "").trim();
  const name = String(rawName || "").trim();
  if (!id) return { baseId: "", effort: null, baseName: "" };
  const m = EFFORT_SUFFIX_RE.exec(id);
  if (m) {
    const baseId = m[1];
    const effort = m[2].toLowerCase();
    const cleanedName = name ? name.replace(NAME_EFFORT_RE, "").trim() : "";
    return { baseId, effort, baseName: cleanedName || baseId };
  }
  return { baseId: id, effort: null, baseName: name || id };
}

// Groups effort-suffixed CLI models (e.g. sample-high, sample-low) into one
// catalog entry per family, keyed by its default variant ID with a `variants`
// map so the shared picker and setModel resolve exact CLI variant IDs.
export function groupAntigravityModels(rawEntries = []) {
  const groups = new Map();
  const order = [];
  for (const raw of rawEntries) {
    if (!raw?.id) continue;
    const { baseId, effort, baseName } = parseAntigravityModelVariant(raw.id, raw.name);
    if (!baseId) continue;
    let entry = groups.get(baseId);
    if (!entry) {
      entry = {
        id: raw.id,
        name: baseName || baseId,
        description: "Antigravity",
        efforts: [],
        defaultEffort: effort,
        variants: {},
        images: true,
        isDefault: order.length === 0,
      };
      groups.set(baseId, entry);
      order.push(entry);
    }
    if (effort) {
      if (!entry.efforts.includes(effort)) entry.efforts.push(effort);
      entry.variants[effort] = raw.id;
      if (!entry.defaultEffort) entry.defaultEffort = effort;
    }
  }
  for (const entry of order) {
    if (entry.efforts.length > 1) {
      entry.efforts.sort((a, b) => {
        const ai = EFFORT_ORDER.indexOf(a);
        const bi = EFFORT_ORDER.indexOf(b);
        return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
      });
    }
    if (entry.defaultEffort && entry.variants[entry.defaultEffort]) {
      entry.id = entry.variants[entry.defaultEffort];
    }
  }
  return order;
}

const FALLBACK_MODELS = groupAntigravityModels(FALLBACK_RAW_MODELS);

function findCatalogEntry(catalog, modelId) {
  if (!modelId || !Array.isArray(catalog)) return null;
  const direct = catalog.find(
    (m) => m.id === modelId || Object.values(m.variants || {}).includes(modelId),
  );
  if (direct) return direct;
  const parsed = parseAntigravityModelVariant(modelId);
  if (parsed.baseId) {
    return (
      catalog.find((m) => parseAntigravityModelVariant(m.id).baseId === parsed.baseId) || null
    );
  }
  return null;
}

// Resolves a requested (model, effort) pair against the chat's current state
// and cached catalog so variant IDs ("sample-high" -> "sample-low") and effort
// levels stay strictly in sync.
export function resolveAntigravityModelSelection({
  currentModel = null,
  currentEffort = null,
  model,
  effort,
  catalog = null,
  strict = false,
} = {}) {
  const curRaw = currentModel ? String(currentModel).trim() : null;
  const curParsed = parseAntigravityModelVariant(curRaw || "");
  const curEff = currentEffort || curParsed.effort || null;

  const hasModel = model !== undefined && model !== null && String(model).trim() !== "";
  const reqModel = hasModel ? String(model).trim() : null;
  const hasEffort = effort !== undefined && effort !== null && String(effort).trim() !== "";
  const reqEffort = hasEffort ? String(effort).trim().toLowerCase() : effort === null ? null : undefined;

  if (strict && reqEffort && !EFFORT_ORDER.includes(reqEffort)) {
    throw Object.assign(new Error("That thinking level isn't available for this model."), { status: 400 });
  }

  const targetRaw = reqModel || curRaw;
  const targetParsed = parseAntigravityModelVariant(targetRaw || "");
  const entry = Array.isArray(catalog) && catalog.length && targetRaw
    ? findCatalogEntry(catalog, targetRaw)
    : null;

  let nextEffort;
  if (reqEffort !== undefined) {
    nextEffort = reqEffort;
  } else if (hasModel) {
    if (targetParsed.effort) {
      nextEffort = targetParsed.effort;
    } else if (entry) {
      nextEffort = curEff && entry.efforts.includes(curEff) ? curEff : entry.defaultEffort || null;
    } else {
      nextEffort = null;
    }
  } else {
    nextEffort = curEff;
  }

  if (entry) {
    if (!entry.efforts.length) {
      if (strict && reqEffort) {
        throw Object.assign(new Error("That thinking level isn't available for this model."), { status: 400 });
      }
      nextEffort = null;
    } else if (nextEffort && !entry.efforts.includes(nextEffort)) {
      if (strict && reqEffort) {
        throw Object.assign(new Error("That thinking level isn't available for this model."), { status: 400 });
      }
      nextEffort = entry.defaultEffort || entry.efforts[0] || null;
    }
  }

  let resolvedModel = targetRaw || null;
  if (entry) {
    if (nextEffort && entry.variants?.[nextEffort]) {
      resolvedModel = entry.variants[nextEffort];
    } else {
      resolvedModel = entry.id;
    }
  } else if (targetRaw && nextEffort && EFFORT_ORDER.includes(nextEffort)) {
    // Unknown model outside cached catalog: swap the variant suffix if the
    // model ID already carries one so effort switching works immediately.
    if (targetParsed.effort && targetParsed.baseId) {
      resolvedModel = `${targetParsed.baseId}-${nextEffort}`;
    }
  }

  return {
    model: resolvedModel,
    effort: nextEffort || null,
  };
}

function cleanUserContent(raw) {
  const text = String(raw || "");
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  const body = match ? match[1] : text;
  const cleaned = body
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .trim();
  const handoffMarker = "\n---\nNew user message:\n";
  const idx = cleaned.indexOf(handoffMarker);
  if (idx >= 0 && cleaned.startsWith("Context from earlier ")) {
    return cleaned.slice(idx + handoffMarker.length).trim();
  }
  return cleaned;
}

function titleFromText(text) {
  const line = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!line) return "Antigravity conversation";
  return line.length > 72 ? `${line.slice(0, 71)}…` : line;
}

const transcriptCache = new Map(); // file -> { mtimeMs, size, parsed }

function readCachedTranscript(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) return null;
    const hit = transcriptCache.get(file);
    if (hit && hit.mtimeMs === fstat.mtimeMs && hit.size === fstat.size) {
      return { stat: fstat, parsed: hit.parsed };
    }
    const content = fs.readFileSync(fd, "utf8");
    const parsed = parseAntigravityTranscript(content);
    if (transcriptCache.size > 200) {
      transcriptCache.delete(transcriptCache.keys().next().value);
    }
    transcriptCache.set(file, { mtimeMs: fstat.mtimeMs, size: fstat.size, parsed });
    return { stat: fstat, parsed };
  } catch {
    transcriptCache.delete(file);
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

// Antigravity writes each tool call's arguments as JSON inside a JSON string
// ("Path": "\"/a/b.ts\""), so a string argument carries its own quotes.
const argText = (value) => {
  const raw = typeof value === "string" ? value : value == null ? "" : String(value);
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length > 1) {
    try {
      return String(JSON.parse(raw));
    } catch {
      /* not a quoted string */
    }
  }
  return raw;
};
const jsonArg = (value) => {
  try {
    const parsed = JSON.parse(argText(value));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};
const clipText = (value, max) => {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
};
const shortPath = (value) => {
  const p = argText(value).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!p) return "";
  const parts = p.split("/").filter(Boolean);
  return parts.slice(-2).join("/") || p;
};
const lineRange = (args) => {
  const from = argText(args?.StartLine),
    to = argText(args?.EndLine);
  return from && to ? ` (lines ${from}–${to})` : "";
};

// One tool call as the conversation shows it, in the same shapes as the other
// agents' (claude-transcript.mjs toolItem): a command, a file change, a web
// look, or a plain tool line. Its output arrives in the step after it.
export function antigravityToolItem(call, id, at) {
  const name = String(call?.name || "tool");
  const args = call?.args && typeof call.args === "object" ? call.args : {};
  const base = { id, role: "tool", status: "done", ...(at ? { at } : {}) };
  if (name === "run_command")
    return {
      ...base,
      kind: "command",
      text: argText(args.CommandLine),
      detail: "",
      outputTruncated: null,
      exitCode: null,
    };
  if (name === "edit_file")
    return {
      ...base,
      kind: "file-change",
      text: shortPath(args.Path),
      detail:
        clipText(
          [
            argText(args.Target) && `- ${argText(args.Target)}`,
            argText(args.Replacement) && `+ ${argText(args.Replacement)}`,
          ]
            .filter(Boolean)
            .join("\n"),
          4000,
        ) || "Edited file",
    };
  if (name === "write_file")
    return {
      ...base,
      kind: "file-change",
      text: shortPath(args.Path),
      detail: argText(args.Append) === "true" ? "Added to file" : "Wrote file",
    };
  if (name === "read_file")
    return { ...base, kind: "tool", text: `Read ${shortPath(args.Path)}${lineRange(args)}`.trim() };
  if (name === "grep_search")
    return { ...base, kind: "tool", text: `Searched for ${argText(args.Query)}`.trim() };
  if (name === "search_web")
    return { ...base, kind: "web", text: argText(args.query) || "Searched the web", detail: "" };
  if (name === "ask_question") {
    const asked = jsonArg(args.questions);
    const lines = asked
      .map((q) =>
        [
          `**${String(q?.question || "").trim()}**`,
          ...(Array.isArray(q?.options) ? q.options.map((o) => `- ${String(o).trim()}`) : []),
        ].join("\n"),
      )
      .filter((block) => block.trim() && block.trim() !== "****");
    return {
      ...base,
      kind: "tool",
      text:
        asked.length > 1
          ? `Asked ${asked.length} questions`
          : String(asked[0]?.question || "Asked a question").trim() || "Asked a question",
      detail: clipText(lines.join("\n\n"), 4000),
    };
  }
  if (name === "update_steps") {
    const steps = jsonArg(args.steps);
    const open = steps.find((s) => s?.status === "in_progress");
    const line = (s) =>
      `- [${s?.status === "done" ? "x" : " "}] ${String(s?.title || "").trim()}${s?.status === "in_progress" ? " — now" : ""}`;
    return {
      ...base,
      kind: "tool",
      text: open?.title ? String(open.title).trim() : "Updated the plan",
      detail: clipText(steps.map(line).join("\n"), 4000),
    };
  }
  if (name === "manage_task")
    return { ...base, kind: "tool", text: `Task ${argText(args.Action) || "updated"}`.trim() };
  const summary = argText(args.toolSummary);
  return {
    ...base,
    kind: "tool",
    text: summary || name,
    ...(summary ? {} : { detail: clipText(JSON.stringify(args), 600) }),
  };
}

export function parseAntigravityTranscript(source) {
  const items = [];
  let rawModel = null;
  let createdAt = 0;
  let updatedAt = 0;
  let firstUser = "";
  let context = null;
  let lastTurnOpen = false;
  let awaiting = [];

  for (const line of String(source || "").split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const at = entry.created_at ? Date.parse(entry.created_at) : 0;
    if (Number.isFinite(at) && at > 0) {
      if (!createdAt || at < createdAt) createdAt = at;
      if (at > updatedAt) updatedAt = at;
    }
    if (typeof entry.model === "string" && entry.model) rawModel = entry.model;

    if (entry.type === "USER_INPUT" && entry.source === "USER_EXPLICIT") {
      const text = cleanUserContent(entry.content);
      if (!text) continue;
      if (!firstUser) firstUser = text;
      items.push({
        id: `ag-u-${entry.step_index ?? items.length}`,
        role: "user",
        kind: "text",
        text,
        ...(at ? { at } : {}),
      });
      lastTurnOpen = true;
    } else if (entry.type === "PLANNER_RESPONSE") {
      if (Number.isFinite(entry.input_tokens) || Number.isFinite(entry.cache_read_tokens)) {
        const used = (Number(entry.input_tokens) || 0) + (Number(entry.cache_read_tokens) || 0);
        if (used > 0) context = { used, window: null };
      }
      if (typeof entry.thinking === "string" && entry.thinking.trim()) {
        items.push({
          id: `ag-t-${entry.step_index ?? items.length}`,
          role: "assistant",
          kind: "thinking",
          text: entry.thinking.trim().slice(0, 4000),
          status: "done",
          ...(at ? { at } : {}),
        });
      }
      if (typeof entry.content === "string" && entry.content.trim()) {
        items.push({
          id: `ag-a-${entry.step_index ?? items.length}`,
          role: "assistant",
          kind: "text",
          text: entry.content.trim(),
          status: "done",
          ...(entry.model ? { detail: entry.model } : {}),
          ...(at ? { at } : {}),
        });
      }
      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      awaiting = calls.map((call, n) => {
        const item = antigravityToolItem(call, `ag-c-${entry.step_index ?? items.length}-${n}`, at);
        items.push(item);
        return item;
      });
      lastTurnOpen = calls.length > 0 || !(typeof entry.content === "string" && entry.content.trim());
    } else if (entry.type === "GENERIC" && typeof entry.content === "string" && entry.content.trim()) {
      const truncated = Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes("content");
      const text = entry.content.trim();
      if (awaiting.length === 1) {
        awaiting[0].detail = clipText(text, 20_000);
        if (awaiting[0].kind === "command") {
          awaiting[0].outputTruncated = truncated;
          if (Number.isInteger(entry.exit_code)) {
            awaiting[0].exitCode = entry.exit_code;
            if (entry.exit_code !== 0) awaiting[0].status = "failed";
          }
        }
      } else if (awaiting.length > 1) {
        items.push({
          id: `ag-o-${entry.step_index ?? items.length}`,
          role: "tool",
          kind: "tool",
          status: "done",
          text: `Output of ${awaiting.length} tools`,
          detail: clipText(text, 20_000),
          ...(at ? { at } : {}),
        });
      }
      awaiting = [];
      lastTurnOpen = true;
    } else if (entry.type === "CHECKPOINT") {
      items.push({
        id: `ag-k-${entry.step_index ?? items.length}`,
        role: "system",
        kind: "notice",
        text: "Earlier messages were summarized",
        ...(at ? { at } : {}),
      });
      awaiting = [];
    }
  }

  const parsedModel = parseAntigravityModelVariant(rawModel || "");
  return {
    items,
    model: rawModel,
    effort: parsedModel.effort || null,
    context,
    lastTurnOpen,
    createdAt,
    updatedAt,
    firstUser,
  };
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function createAntigravitySessions({
  home = os.homedir(),
  roots,
  settingsFile = null,
  dataDir = null,
  agyBin,
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
  env = process.env,
  platform = process.platform,
  now = Date.now,
  usageReader = null,
} = {}) {
  const dirs = roots || [
    path.join(home, ".gemini", "antigravity-cli", "brain"),
    path.join(home, ".gemini", "antigravity", "brain"),
  ];

  // Persists ONLY per-chat settings (model, effort, mode, title, archived, cwd)
  // — never transcript content, prompts, or messages.
  const prefFile = settingsFile || (dataDir ? path.join(dataDir, "antigravity-settings.json") : null);
  const sessionMeta = new Map();
  if (prefFile) {
    const saved = loadJson(prefFile, null);
    const source = saved && typeof saved === "object"
      ? (saved.sessions && typeof saved.sessions === "object" ? saved.sessions : saved)
      : null;
    if (source) {
      for (const [id, entry] of Object.entries(source)) {
        if (UUID_RE.test(id) && entry && typeof entry === "object") {
          sessionMeta.set(id, {
            ...(typeof entry.model === "string" ? { model: entry.model } : {}),
            ...(entry.effort === null || typeof entry.effort === "string" ? { effort: entry.effort } : {}),
            ...(typeof entry.mode === "string" ? { mode: entry.mode } : {}),
            ...(typeof entry.title === "string" ? { title: entry.title } : {}),
            ...(typeof entry.archived === "boolean" ? { archived: entry.archived } : {}),
            ...(typeof entry.cwd === "string" ? { cwd: entry.cwd } : {}),
          });
        }
      }
    }
  }

  const persistMeta = () => {
    if (!prefFile) return;
    try {
      const serializable = {};
      for (const [id, entry] of sessionMeta.entries()) {
        const clean = {};
        if (typeof entry.model === "string") clean.model = entry.model;
        if (entry.effort === null || typeof entry.effort === "string") clean.effort = entry.effort;
        if (typeof entry.mode === "string") clean.mode = entry.mode;
        if (typeof entry.title === "string") clean.title = entry.title;
        if (typeof entry.archived === "boolean") clean.archived = entry.archived;
        if (typeof entry.cwd === "string") clean.cwd = entry.cwd;
        if (Object.keys(clean).length) serializable[id] = clean;
      }
      atomicJson(prefFile, { version: 1, sessions: serializable });
    } catch {
      /* read-only disk must not break chat operations */
    }
  };

  let cachedCli = undefined;
  let modelsCache = { at: 0, models: null };
  const activeRuns = new Map(); // id -> run state
  const subscribers = new Map(); // id -> Set<() => void>
  const changeListeners = new Set(); // (id) => void
  let versionCounter = 1000;

  const nextVersion = () => {
    versionCounter = Math.max(versionCounter + 1, now());
    return versionCounter;
  };

  const notify = (id) => {
    const subs = subscribers.get(id);
    if (subs) {
      for (const fn of [...subs]) {
        try {
          fn();
        } catch {}
      }
    }
    for (const fn of [...changeListeners]) {
      try {
        fn(id);
      } catch {}
    }
  };

  const updateMeta = (id, patch, { persist = true } = {}) => {
    const prev = sessionMeta.get(id) || {};
    const next = {
      ...prev,
      ...patch,
      metaVersion: nextVersion(),
    };
    sessionMeta.set(id, next);
    if (persist) persistMeta();
    notify(id);
    return next;
  };

  const resolveCliSync = () => {
    if (agyBin !== undefined) return agyBin || null;
    if (cachedCli !== undefined) return cachedCli;
    const candidates = [
      path.join(home, ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
      ...String(env.PATH || "")
        .split(path.delimiter)
        .filter(Boolean)
        .map((dir) => path.join(dir, platform === "win32" ? "agy.exe" : "agy")),
    ];
    for (const file of candidates) {
      if (isExecutable(file)) {
        cachedCli = file;
        return file;
      }
    }
    return null;
  };

  const resolveCli = async () => {
    const sync = resolveCliSync();
    if (sync || agyBin !== undefined) return sync;
    if (platform !== "win32") {
      try {
        const { stdout } = await execFileImpl(env.SHELL || "/bin/zsh", ["-lc", "command -v agy"], { timeout: 5000 });
        const found = String(stdout || "").trim().split("\n").pop() || "";
        if (found.startsWith("/") && isExecutable(found)) {
          cachedCli = found;
          return found;
        }
      } catch {}
    }
    cachedCli = null;
    return null;
  };

  const readUsage =
    usageReader ||
    createAntigravityAccountUsage({
      resolveCli,
      run: execFileImpl,
      env,
      now,
    });

  const candidateTranscripts = () => {
    const found = new Map();
    for (const root of dirs) {
      let names = [];
      try {
        names = fs.readdirSync(root);
      } catch {
        continue;
      }
      for (const entry of names) {
        if (!UUID_RE.test(entry)) continue;
        const file = path.join(root, entry, ".system_generated", "logs", "transcript.jsonl");
        if (!found.has(entry)) found.set(entry, []);
        found.get(entry).push(file);
      }
    }
    return found;
  };

  const openTranscriptById = (id) => {
    const files = candidateTranscripts().get(id) || [];
    for (const file of files) {
      const opened = readCachedTranscript(file);
      if (opened) return { ...opened, file };
    }
    return null;
  };

  const mergedItemsFor = (id, diskItems, parsedUpdatedAt = 0) => {
    const meta = sessionMeta.get(id);
    const items = [...(meta?.priorItems || []), ...diskItems];
    const run = activeRuns.get(id);
    if (!run) return items;

    if (run.status !== "running" && !run.error && parsedUpdatedAt > run.startedAt) {
      const hasReplyAfter = diskItems.some(
        (i) => i.role === "assistant" && i.kind === "text" && (!i.at || i.at >= run.startedAt - 2000),
      );
      if (hasReplyAfter) return items;
    }

    const shownUser = run.displayUserText || run.userText;
    if (shownUser) {
      const lastUser = [...items].reverse().find((i) => i.role === "user" && i.kind === "text");
      if (!lastUser || lastUser.text.trim() !== shownUser.trim()) {
        items.push({
          id: `ag-live-u-${run.startedAt}`,
          role: "user",
          kind: "text",
          text: shownUser,
          at: run.userAt,
        });
      }
    }
    if (run.status === "running") {
      if (run.thinking) {
        items.push({
          id: `ag-live-t-${run.startedAt}`,
          role: "assistant",
          kind: "thinking",
          text: run.thinking,
          status: "running",
          at: run.updatedAt,
        });
      }
      if (run.streaming) {
        items.push({
          id: `ag-live-a-${run.startedAt}`,
          role: "assistant",
          kind: "text",
          text: run.streaming,
          status: "running",
          at: run.updatedAt,
        });
      }
    } else if (run.error) {
      const lastAssistant = [...items].reverse().find((i) => i.role === "assistant" && i.kind === "text");
      if (!lastAssistant || (lastAssistant.at && lastAssistant.at < run.startedAt)) {
        items.push({
          id: `ag-err-${run.startedAt}`,
          role: "system",
          kind: "error",
          text: run.error,
          at: run.updatedAt,
        });
      }
    } else if (run.finalReply) {
      const lastAssistant = [...items].reverse().find((i) => i.role === "assistant" && i.kind === "text");
      if (!lastAssistant || lastAssistant.text.trim() !== run.finalReply.trim()) {
        items.push({
          id: `ag-done-a-${run.startedAt}`,
          role: "assistant",
          kind: "text",
          text: run.finalReply,
          status: "done",
          at: run.updatedAt,
        });
      }
    }
    return items;
  };

  const sessionObject = (id, { parsed, stat } = {}) => {
    const meta = sessionMeta.get(id) || {};
    const run = activeRuns.get(id);
    const items = mergedItemsFor(id, parsed?.items || [], parsed?.updatedAt || stat?.mtimeMs || 0);
    const lastText = [...items].reverse().find((i) => i.kind === "text" && i.text)?.text || "";
    const updatedAt = Math.max(parsed?.updatedAt || 0, stat?.mtimeMs || 0, run?.updatedAt || 0, meta.createdAt || 0);
    const createdAt = parsed?.createdAt || stat?.birthtimeMs || meta.createdAt || updatedAt || now();
    const isRunning = run
      ? run.status === "running"
      : stat
        ? now() - stat.mtimeMs < 15000 && parsed?.lastTurnOpen !== false
        : false;
    const model = meta.model || parsed?.model || null;
    const parsedM = parseAntigravityModelVariant(model || "");
    const effort = meta.effort !== undefined ? meta.effort : parsed?.effort || parsedM.effort || null;
    const rev = Math.max(
      run?.version || 0,
      meta.metaVersion || 0,
      stat ? Math.floor(stat.mtimeMs) + stat.size : 0,
      Math.floor(updatedAt || 1),
    );
    return {
      session: {
        agent: "antigravity",
        id,
        title: meta.title || titleFromText(parsed?.firstUser || run?.displayUserText || run?.userText || ""),
        cwd: meta.cwd || "",
        branch: "",
        origin: meta.origin || "app",
        inApp: true,
        updatedAt,
        createdAt,
        rev,
        itemCount: items.length,
        status: isRunning ? "running" : "idle",
        preview: lastText.replace(/\s+/g, " ").trim().slice(0, 140),
        archived: Boolean(meta.archived),
        model,
        effort,
        mode: meta.mode || "auto",
        ...(parsed?.context ? { context: parsed.context } : {}),
        providerName: "Antigravity",
      },
      items,
    };
  };

  const buildPrompt = (text, { files = [], images = [] } = {}) => {
    const clean = String(text || "").trim();
    const attachments = [...images, ...files].filter(Boolean);
    if (!attachments.length) return clean;
    return [clean, attachments.map((p) => `@${p}`).join("\n")].filter(Boolean).join("\n\n");
  };

  const normalizeMode = (mode) => {
    if (mode == null || mode === "") return undefined;
    const s = String(mode);
    if (s === "default") return "auto";
    return VALID_MODES.has(s) ? s : undefined;
  };

  const spawnTurn = async ({ conversationId = null, prompt, displayUserText, priorItems, cwd, model, effort, mode }) => {
    const cli = await resolveCli();
    if (!cli) {
      throw Object.assign(new Error("Antigravity CLI (agy) isn't installed on this computer."), { status: 503 });
    }
    if (!prompt) {
      throw Object.assign(new Error("Write a message first."), { status: 400 });
    }
    if (conversationId && activeRuns.get(conversationId)?.status === "running") {
      throw Object.assign(new Error("Antigravity is still answering. Wait a moment or tap Stop first."), { status: 409 });
    }

    const existingMeta = conversationId ? sessionMeta.get(conversationId) || {} : {};
    const existingParsed = conversationId ? openTranscriptById(conversationId)?.parsed : null;
    const resolved = resolveAntigravityModelSelection({
      currentModel: existingMeta.model || existingParsed?.model || null,
      currentEffort: existingMeta.effort !== undefined ? existingMeta.effort : existingParsed?.effort || null,
      model,
      effort,
      catalog: modelsCache.models,
      strict: false,
    });
    const effectiveMode = normalizeMode(mode) || normalizeMode(existingMeta.mode) || "auto";

    const args = [];
    if (conversationId) args.push("--conversation", conversationId);
    args.push("-p", prompt, "--output-format", "stream-json", "--dangerously-skip-permissions");
    if (resolved.model) args.push("--model", resolved.model);
    if (resolved.effort && EFFORT_ORDER.includes(resolved.effort)) args.push("--effort", resolved.effort);
    if (effectiveMode && VALID_MODES.has(effectiveMode)) args.push("--mode", effectiveMode);

    const workDir = cwd && fs.existsSync(cwd) ? cwd : existingMeta.cwd && fs.existsSync(existingMeta.cwd) ? existingMeta.cwd : home;
    const childEnv = {
      ...env,
      PATH: [path.dirname(cli), path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", env.PATH]
        .filter(Boolean)
        .join(path.delimiter),
    };

    const startedAt = now();
    const run = {
      status: "running",
      streaming: "",
      thinking: "",
      finalReply: "",
      error: null,
      userText: prompt,
      displayUserText: displayUserText || prompt,
      userAt: startedAt,
      startedAt,
      updatedAt: startedAt,
      version: nextVersion(),
      child: null,
    };

    const child = spawnImpl(cli, args, {
      cwd: workDir,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    run.child = child;

    let resolvedId = conversationId;
    if (resolvedId) {
      activeRuns.set(resolvedId, run);
      updateMeta(resolvedId, {
        cwd: workDir,
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(resolved.effort !== null ? { effort: resolved.effort } : {}),
        mode: effectiveMode,
      });
    }

    let initResolved = false;
    let resolveInit;
    let rejectInit;
    const initPromise = conversationId
      ? Promise.resolve(conversationId)
      : new Promise((resolve, reject) => {
          resolveInit = resolve;
          rejectInit = reject;
        });

    let stderrBuf = "";
    let stdoutBuf = "";

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }
      const cid = ev?.conversation_id || ev?.step_update?.conversation_id || ev?.result?.conversation_id;
      if (cid && UUID_RE.test(cid) && !resolvedId) {
        resolvedId = cid;
        activeRuns.set(cid, run);
        updateMeta(cid, {
          cwd: ev?.init?.cwd || workDir,
          model: resolved.model || null,
          effort: resolved.effort || null,
          mode: effectiveMode,
          origin: "reach",
          createdAt: startedAt,
          ...(Array.isArray(priorItems) && priorItems.length ? { priorItems } : {}),
        });
        if (!initResolved) {
          initResolved = true;
          resolveInit?.(cid);
        }
      }
      if (ev?.event === "step_update" && ev.step_update) {
        const su = ev.step_update;
        if (su.step_type === "agent_response" && typeof su.text_delta === "string") {
          run.streaming += su.text_delta;
        }
        if (typeof su.thinking_delta === "string") {
          run.thinking += su.thinking_delta;
        }
        run.updatedAt = now();
        run.version = nextVersion();
        if (resolvedId) notify(resolvedId);
      } else if (ev?.event === "result" && ev.result) {
        if (typeof ev.result.response === "string" && ev.result.response.trim()) {
          run.finalReply = ev.result.response.trim();
        } else if (run.streaming.trim()) {
          run.finalReply = run.streaming.trim();
        }
        if (ev.result.status && ev.result.status !== "SUCCESS" && ev.result.error) {
          run.error = String(ev.result.error);
        }
        run.status = "idle";
        run.streaming = "";
        run.updatedAt = now();
        run.version = nextVersion();
        if (resolvedId) notify(resolvedId);
      } else if (ev?.event === "error" || ev?.error) {
        run.error = String(ev?.error?.message || ev?.error || "Antigravity encountered an error.");
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        handleLine(line);
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      if (stderrBuf.length < 8192) stderrBuf += chunk;
    });

    child.on("error", (err) => {
      run.status = "idle";
      run.error = err.message || "Failed to launch Antigravity CLI.";
      run.updatedAt = now();
      run.version = nextVersion();
      if (resolvedId) notify(resolvedId);
      if (!initResolved) {
        initResolved = true;
        rejectInit?.(Object.assign(new Error(run.error), { status: 502 }));
      }
    });

    child.on("close", (code) => {
      if (stdoutBuf.trim()) {
        handleLine(stdoutBuf);
        stdoutBuf = "";
      }
      if (run.status === "running") {
        if (run.streaming.trim() && !run.finalReply) run.finalReply = run.streaming.trim();
        if (code && code !== 0 && !run.finalReply && !run.error && !run.stopped) {
          run.error =
            stderrBuf.trim().split("\n").slice(-3).join(" ").slice(0, 400) ||
            `Antigravity exited with code ${code}.`;
        }
        run.status = "idle";
        run.streaming = "";
      }
      run.child = null;
      run.updatedAt = now();
      run.version = nextVersion();
      if (resolvedId) notify(resolvedId);
      if (!initResolved) {
        initResolved = true;
        rejectInit?.(
          Object.assign(
            new Error(run.error || stderrBuf.trim().slice(0, 300) || "Antigravity did not start a conversation."),
            { status: 502 },
          ),
        );
      }
    });

    if (!conversationId) {
      const timer = setTimeout(() => {
        if (!initResolved) {
          initResolved = true;
          rejectInit?.(Object.assign(new Error("Timed out waiting for Antigravity to start."), { status: 504 }));
        }
      }, 15000);
      timer.unref?.();
      try {
        resolvedId = await initPromise;
      } finally {
        clearTimeout(timer);
      }
    }

    return resolvedId;
  };

  const api = {
    fileMentionPrefix: "@",

    hasCli() {
      return Boolean(resolveCliSync());
    },

    busy(id) {
      return activeRuns.get(String(id || ""))?.status === "running";
    },

    normalizeMode,

    async usage(options = {}) {
      return readUsage(options);
    },

    async models({ refresh = false } = {}) {
      if (!refresh && modelsCache.models && now() - modelsCache.at < 5 * 60 * 1000) {
        return { models: modelsCache.models, modes: ANTIGRAVITY_MODES, mode: "auto" };
      }
      const cli = await resolveCli();
      if (!cli) {
        return {
          models: FALLBACK_MODELS,
          modes: ANTIGRAVITY_MODES,
          mode: "auto",
        };
      }
      try {
        const { stdout } = await execFileImpl(cli, ["models"], { timeout: 8000, env });
        const raw = [];
        for (const rawLine of String(stdout || "").split("\n")) {
          const line = rawLine.trim();
          if (!line || /^fetching\b/i.test(line)) continue;
          const parts = line.split(/\t+/);
          const id = parts[0]?.trim();
          if (!id || !/^[A-Za-z0-9._:-]{2,64}$/.test(id)) continue;
          const name = parts[1]?.trim() || id;
          raw.push({ id, name });
        }
        const grouped = groupAntigravityModels(raw);
        if (grouped.length > 0) {
          modelsCache = { at: now(), models: grouped };
          return { models: grouped, modes: ANTIGRAVITY_MODES, mode: "auto" };
        }
      } catch {}
      return {
        models: FALLBACK_MODELS,
        modes: ANTIGRAVITY_MODES,
        mode: "auto",
      };
    },

    list() {
      const seen = new Set();
      const out = [];
      for (const [id, files] of candidateTranscripts()) {
        let opened = null;
        for (const file of files) {
          opened = readCachedTranscript(file);
          if (opened) break;
        }
        if (!opened) continue;
        const { stat, parsed } = opened;
        if (!parsed.items.length && !activeRuns.has(id)) continue;
        seen.add(id);
        out.push(sessionObject(id, { parsed, stat }).session);
      }
      for (const id of new Set([...activeRuns.keys(), ...sessionMeta.keys()])) {
        if (seen.has(id)) continue;
        if (!activeRuns.has(id) && !sessionMeta.get(id)?.createdAt) continue;
        out.push(sessionObject(id).session);
      }
      return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },

    version(id) {
      const cleanId = String(id || "");
      if (!UUID_RE.test(cleanId)) return 0;
      const runVer = activeRuns.get(cleanId)?.version || 0;
      const metaVer = sessionMeta.get(cleanId)?.metaVersion || 0;
      let fileVer = 0;
      const files = candidateTranscripts().get(cleanId) || [];
      for (const file of files) {
        let fd;
        try {
          fd = fs.openSync(file, "r");
          const stat = fs.fstatSync(fd);
          if (stat.isFile()) {
            fileVer = Math.max(fileVer, Math.floor(stat.mtimeMs) + stat.size);
          }
        } catch {
        } finally {
          if (fd !== undefined) {
            try {
              fs.closeSync(fd);
            } catch {}
          }
        }
      }
      const created = sessionMeta.get(cleanId)?.createdAt ? Math.floor(sessionMeta.get(cleanId).createdAt) : 0;
      return Math.max(runVer, metaVer, fileVer, created);
    },

    read(id, { limit = 200, before } = {}) {
      const cleanId = String(id || "");
      if (!UUID_RE.test(cleanId))
        throw Object.assign(new Error("Invalid Antigravity conversation ID."), { status: 400 });
      const opened = openTranscriptById(cleanId);
      if (!opened && !activeRuns.has(cleanId) && !sessionMeta.has(cleanId)) {
        throw Object.assign(new Error("Antigravity conversation not found."), { status: 404 });
      }
      const parsed = opened
        ? opened.parsed
        : { items: [], model: null, effort: null, createdAt: 0, updatedAt: 0, firstUser: "", lastTurnOpen: false };
      const { session, items: allItems } = sessionObject(cleanId, { parsed, stat: opened?.stat });
      const max = Math.min(Math.max(Number(limit) || 200, 1), 500);
      const end = before != null ? Math.min(Math.max(Number(before) || 0, 0), allItems.length) : allItems.length;
      const start = Math.max(0, end - max);
      return {
        session,
        items: allItems.slice(start, end),
        before: start > 0 ? String(start) : null,
      };
    },

    async start({ text, displayUserText, priorItems, cwd, model, effort, mode, images = [], files = [], title } = {}) {
      const prompt = buildPrompt(text, { images, files });
      const convId = await spawnTurn({ prompt, displayUserText, priorItems, cwd, model, effort, mode });
      if (title) {
        updateMeta(convId, { title: String(title).slice(0, 120) });
      }
      const { session } = sessionObject(convId);
      return { threadId: convId, turnId: null, session };
    },

    async send(id, { text, model, effort, mode, images = [], files = [] } = {}) {
      const cleanId = String(id || "");
      if (!UUID_RE.test(cleanId))
        throw Object.assign(new Error("Invalid Antigravity conversation ID."), { status: 400 });
      const prompt = buildPrompt(text, { images, files });
      const meta = sessionMeta.get(cleanId) || {};
      await spawnTurn({
        conversationId: cleanId,
        prompt,
        cwd: meta.cwd,
        model: model !== undefined ? model : meta.model,
        effort: effort !== undefined ? effort : meta.effort,
        mode: mode !== undefined ? mode : meta.mode,
      });
      return { delivered: true };
    },

    stop(id) {
      const cleanId = String(id || "");
      const run = activeRuns.get(cleanId);
      if (run && run.status === "running") {
        run.stopped = true;
        if (run.streaming.trim() && !run.finalReply) run.finalReply = run.streaming.trim();
        run.status = "idle";
        run.streaming = "";
        try {
          run.child?.kill("SIGTERM");
        } catch {}
        run.updatedAt = now();
        run.version = nextVersion();
        notify(cleanId);
        return { stopped: true };
      }
      return { stopped: false };
    },

    setModel(id, { model, effort } = {}) {
      const cleanId = String(id || "");
      if (!UUID_RE.test(cleanId))
        throw Object.assign(new Error("Invalid Antigravity conversation ID."), { status: 400 });
      const prev = sessionMeta.get(cleanId) || {};
      const opened = openTranscriptById(cleanId);
      const resolved = resolveAntigravityModelSelection({
        currentModel: prev.model || opened?.parsed?.model || null,
        currentEffort: prev.effort !== undefined ? prev.effort : opened?.parsed?.effort || null,
        model,
        effort,
        catalog: modelsCache.models,
        strict: true,
      });
      updateMeta(cleanId, {
        ...(resolved.model !== null ? { model: resolved.model } : {}),
        effort: resolved.effort,
      });
      return {
        applied: true,
        model: resolved.model,
        effort: resolved.effort,
      };
    },

    setMode(id, { mode } = {}) {
      const cleanId = String(id || "");
      if (!UUID_RE.test(cleanId))
        throw Object.assign(new Error("Invalid Antigravity conversation ID."), { status: 400 });
      const normalized = normalizeMode(mode);
      if (!normalized) {
        throw Object.assign(new Error("Reach can't pick that mode."), { status: 400 });
      }
      updateMeta(cleanId, { mode: normalized });
      return { applied: true, mode: normalized };
    },

    rename(id, title) {
      const cleanId = String(id || "");
      if (!UUID_RE.test(cleanId))
        throw Object.assign(new Error("Invalid Antigravity conversation ID."), { status: 400 });
      const clean = String(title || "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 120);
      if (!clean) throw Object.assign(new Error("Name the chat."), { status: 400 });
      updateMeta(cleanId, { title: clean });
      return { title: clean };
    },

    archive(id, archived = true) {
      const cleanId = String(id || "");
      if (!UUID_RE.test(cleanId))
        throw Object.assign(new Error("Invalid Antigravity conversation ID."), { status: 400 });
      updateMeta(cleanId, { archived: Boolean(archived) });
      return { archived: Boolean(archived) };
    },

    async remove(id, { trash = path.join(home, ".Trash") } = {}) {
      const cleanId = String(id || "");
      if (!UUID_RE.test(cleanId))
        throw Object.assign(new Error("Invalid Antigravity conversation ID."), { status: 400 });
      if (activeRuns.get(cleanId)?.status === "running") {
        throw Object.assign(new Error("Antigravity is working in this chat. Stop it first."), { status: 409 });
      }
      let removedAny = false;
      for (const root of dirs) {
        const dir = path.join(root, cleanId);
        if (!fs.existsSync(dir)) continue;
        removedAny = true;
        try {
          fs.mkdirSync(trash, { recursive: true });
          const dest = path.join(trash, `antigravity-${cleanId}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
          try {
            fs.renameSync(dir, dest);
          } catch (e) {
            if (e.code !== "EXDEV") throw e;
            fs.cpSync(dir, dest, { recursive: true });
            fs.rmSync(dir, { recursive: true, force: true });
          }
        } catch {
          fs.rmSync(dir, { recursive: true, force: true });
        }
        transcriptCache.delete(path.join(dir, ".system_generated", "logs", "transcript.jsonl"));
      }
      if (sessionMeta.delete(cleanId)) {
        removedAny = true;
        persistMeta();
      }
      if (activeRuns.delete(cleanId)) removedAny = true;
      if (!removedAny) throw Object.assign(new Error("Antigravity conversation not found."), { status: 404 });
      notify(cleanId);
      return { deleted: true };
    },

    subscribe(id, listener) {
      const cleanId = String(id || "");
      let set = subscribers.get(cleanId);
      if (!set) {
        set = new Set();
        subscribers.set(cleanId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) subscribers.delete(cleanId);
      };
    },

    onChange(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },

    close() {
      for (const run of activeRuns.values()) {
        if (run?.status === "running") {
          try {
            run.child?.kill("SIGTERM");
          } catch {}
        }
      }
      activeRuns.clear();
      subscribers.clear();
      changeListeners.clear();
    },
  };

  return api;
}
