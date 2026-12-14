import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createChatProviders, maskSecret } from "../server/chat-providers/registry.mjs";
import { createThinkSplitter, streamChatCompletion } from "../server/chat-providers/stream.mjs";
import { createApiChats } from "../server/chat-providers/sessions.mjs";
import { createAntigravitySessions, parseAntigravityTranscript } from "../server/agent-sessions/antigravity.mjs";

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("maskSecret hides API keys and registry stores secrets with 0600 permissions without returning plaintext", async () => {
  assert.equal(maskSecret("sk-test-1234567890abcd"), "sk-…abcd");
  assert.equal(maskSecret("short"), "••••");
  assert.equal(maskSecret(""), "");

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "reach-chat-providers-"));
  try {
    const fetchImpl = async (url) => {
      if (String(url).includes("11434/api/tags")) {
        return new Response(
          JSON.stringify({ models: [{ name: "llama3.2:latest", size: 2_000_000_000 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url).includes("api.venice.ai/api/v1/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "llama-3.3-70b" }, { id: "deepseek-r1-671b" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const registry = createChatProviders({ dataDir, env: {}, fetchImpl });
    const saved = registry.upsert({
      preset: "venice",
      apiKey: "venice-secret-key-9999",
    });
    assert.equal(saved.id, "venice");
    assert.equal(saved.hasKey, true);
    assert.equal(saved.keyHint, "ven…9999");
    assert.equal("apiKey" in saved, false, "public view never exposes raw API key");

    const list = await registry.list({ discover: true, refresh: true });
    const venice = list.find((p) => p.id === "venice");
    const ollama = list.find((p) => p.id === "ollama");
    assert.ok(venice?.configured && venice.modelCount === 2);
    assert.ok(ollama?.reachable && ollama.models[0].id === "llama3.2:latest", "local Ollama auto-detected");

    const stat = fs.statSync(path.join(dataDir, "chat-providers.json"));
    if (process.platform !== "win32") {
      assert.equal(stat.mode & 0o777, 0o600, "provider secrets file is 0600");
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("createThinkSplitter splits reasoning blocks across chunk boundaries", () => {
  let text = "";
  let thinking = "";
  const splitter = createThinkSplitter(
    (t) => (text += t),
    (t) => (thinking += t),
  );
  for (const chunk of ["<thi", "nk>step 1 ", "step 2</th", "ink>Final ", "answer!"]) {
    splitter.push(chunk);
  }
  splitter.flush();
  assert.equal(thinking, "step 1 step 2");
  assert.equal(text, "Final answer!");
});

test("streamChatCompletion streams Venice OpenAI-compatible SSE with venice_parameters and Anthropic SSE", async () => {
  let veniceBody = null;
  const veniceRes = await streamChatCompletion({
    provider: {
      id: "venice",
      preset: "venice",
      protocol: "openai",
      baseUrl: "https://api.venice.ai/api/v1",
      apiKey: "test-key",
    },
    model: "deepseek-r1-671b",
    messages: [{ role: "user", text: "Hello" }],
    veniceWebSearch: true,
    fetchImpl: async (_url, init) => {
      veniceBody = JSON.parse(init.body);
      return sseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"pondering"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Hi "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"there!"}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    },
  });
  assert.equal(veniceBody.venice_parameters.enable_web_search, "auto");
  assert.equal(veniceRes.thinking, "pondering");
  assert.equal(veniceRes.text, "Hi there!");

  const anthropicRes = await streamChatCompletion({
    provider: {
      id: "anthropic",
      preset: "anthropic",
      protocol: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: "test-key",
    },
    model: "claude-sonnet-4-5",
    messages: [{ role: "user", text: "Hi" }],
    fetchImpl: async () =>
      sseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"plan"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello from Claude API"}}\n\n',
      ]),
  });
  assert.equal(anthropicRes.thinking, "plan");
  assert.equal(anthropicRes.text, "Hello from Claude API");
});

test("createApiChats persists sessions, streams replies, and supports mid-chat switching between Venice and vLLM", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "reach-anything-chats-"));
  try {
    const calledUrls = [];
    const fetchImpl = async (url, init) => {
      calledUrls.push(String(url));
      const body = init?.body ? JSON.parse(init.body) : {};
      return sseResponse([
        `data: {"choices":[{"delta":{"content":"Reply from ${body.model}"}}]}\n\n`,
        "data: [DONE]\n\n",
      ]);
    };
    const providers = createChatProviders({ dataDir, env: {}, fetchImpl });
    providers.upsert({ preset: "venice", apiKey: "v-key" });
    providers.upsert({ preset: "vllm", baseUrl: "http://127.0.0.1:8000/v1" });

    const chats = createApiChats({ dataDir, providers, fetchImpl });
    const started = chats.start({
      providerId: "venice",
      model: "llama-3.3-70b",
      text: "Explain tailnets briefly",
    });
    assert.equal(started.session.agent, "api");
    assert.equal(started.session.providerId, "venice");

    // Wait for background stream to finish
    await new Promise((r) => setTimeout(r, 60));
    let page = chats.read(started.session.id);
    assert.equal(page.session.status, "idle");
    assert.equal(page.items.at(-1).text, "Reply from llama-3.3-70b");

    // Switch mid-chat to local vLLM
    chats.send(started.session.id, {
      providerId: "vllm",
      model: "qwen2.5-coder-32b",
      text: "Now write a shell snippet",
    });
    await new Promise((r) => setTimeout(r, 60));
    page = chats.read(started.session.id);
    assert.equal(page.session.providerId, "vllm");
    assert.equal(page.session.providerKind, "local");
    assert.equal(page.items.at(-1).text, "Reply from qwen2.5-coder-32b");
    assert.ok(calledUrls[0].includes("api.venice.ai"));
    assert.ok(calledUrls[1].includes("127.0.0.1:8000/v1"));

    chats.rename(started.session.id, "Tailnet notes");
    assert.equal(chats.list()[0].title, "Tailnet notes");

    // Cross-provider handoff: import a Codex/Claude conversation into Venice and continue.
    const handedOff = chats.importHistory({
      title: "Handoff from Claude",
      fromAgent: "claude",
      fromId: "claude-session-1",
      items: [
        { role: "user", kind: "text", text: "Draft a release checklist" },
        { role: "assistant", kind: "text", text: "1. Build\n2. Test" },
      ],
      providerId: "venice",
      model: "llama-3.3-70b",
      resume: true,
    });
    assert.equal(handedOff.agent, "api");
    await new Promise((r) => setTimeout(r, 60));
    const handoffPage = chats.read(handedOff.id);
    assert.equal(handoffPage.items.length, 4);
    assert.equal(handoffPage.items.at(-1).text, "Reply from llama-3.3-70b");
    chats.remove(handedOff.id);

    chats.remove(started.session.id);
    assert.equal(chats.list().length, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("createAntigravitySessions reads Antigravity brain transcripts into unified Reach sessions", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reach-ag-brain-"));
  try {
    const id = "11111111-2222-3333-4444-555555555555";
    const logDir = path.join(root, id, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-26T10:00:00Z",
        content: "<USER_REQUEST>\nHelp me redesign Anything Chat\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T10:00:05Z",
        model: "gemini-4-neon-medium",
        thinking: "Checking chat providers",
        content: "Here is the unified Anything Chat redesign.",
      }),
    ].join("\n");
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines, "utf8");

    const parsed = parseAntigravityTranscript(lines);
    assert.equal(parsed.items.length, 3);
    assert.equal(parsed.items[0].text, "Help me redesign Anything Chat");

    const ag = createAntigravitySessions({ roots: [root] });
    const listed = ag.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].agent, "antigravity");
    assert.equal(listed[0].title, "Help me redesign Anything Chat");
    assert.equal(listed[0].model, "gemini-4-neon-medium");

    const page = ag.read(id);
    assert.equal(page.items.at(-1).text, "Here is the unified Anything Chat redesign.");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("quick connect detects exact prefixes, requires a provider for ambiguous keys, and connects local URLs", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "reach-autoconnect-"));
  try {
    const fetchImpl = async (url, init) => {
      const auth = init?.headers?.Authorization || "";
      if (String(url).includes("api.deepseek.com/v1/models") && auth === "Bearer sk-ambiguous-deepseek-key") {
        return new Response(
          JSON.stringify({ data: [{ id: "deepseek-chat", name: "DeepSeek Chat" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url).includes("api.groq.com/openai/v1/models") && auth === "Bearer gsk_1234567890") {
        return new Response(
          JSON.stringify({ data: [{ id: "llama-3.3-70b-versatile" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url).includes("127.0.0.1:8000/v1/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "qwen2.5-coder-32b" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    };

    const registry = createChatProviders({ dataDir, env: {}, fetchImpl });

    // 1. Prefix-based instant detection
    const groqRes = await registry.autoConnectKey("gsk_1234567890");
    assert.equal(groqRes.provider.id, "groq");
    assert.equal(groqRes.modelCount, 1);

    await assert.rejects(registry.autoConnectKey("sk-ambiguous-deepseek-key"), /Choose the provider/);
    const dsRes = await registry.autoConnectKey("sk-ambiguous-deepseek-key", { preferredPreset: "deepseek" });
    assert.equal(dsRes.provider.id, "deepseek");
    assert.equal(dsRes.models[0].id, "deepseek-chat");

    // 3. Direct local URL pasted into the same box
    const localRes = await registry.autoConnectKey("http://127.0.0.1:8000");
    assert.equal(localRes.provider.id, "vllm");
    assert.equal(localRes.models[0].id, "qwen2.5-coder-32b");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("gateway setup verifies only the chosen provider and exposes its full model catalog", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "reach-gateway-"));
  const calls = [];
  const host = "https://api.experientiallabs.ai/api/v1";
  const registry = createChatProviders({
    dataDir,
    env: {},
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      if (url === `${host}/key`) {
        return new Response("{}", { status: init.headers.Authorization === "Bearer test-key" ? 200 : 401 });
      }
      if (url === `${host}/models`) {
        return Response.json({ data: Array.from({ length: 100 }, (_, i) => ({
          id: `vendor/model-${i}`,
          canonical_slug: `model-${i}`,
        })) });
      }
      throw new Error("Unexpected provider request");
    },
  });
  try {
    await assert.rejects(registry.autoConnectKey("invalid-key", { preferredPreset: "experiential" }), /Could not verify/);
    assert.equal((await registry.list({ discover: false })).some((item) => item.id === "experiential"), false);
    const result = await registry.autoConnectKey("test-key", { preferredPreset: "experiential" });
    assert.equal(result.provider.name, "Experiential Labs");
    assert.equal(result.modelCount, 100);
    assert.equal((await registry.listModels("experiential")).models.at(-1).id, "model-99");
    assert.deepEqual(calls, [`${host}/key`, `${host}/key`, `${host}/models`]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("EverythingChat renders unified chat list, opens Antigravity & API chats cleanly without crashes, and switches API models mid-chat", async () => {
  const { startDom, settle } = await import("./dom/harness.mjs");
  const peer = { id: "mac", name: "Studio", url: "https://reach.test", token: "t", platform: "darwin" };
  const agId = "22222222-3333-4444-5555-666666666666";
  const apiId = "chat-venice123";
  let setModelBody = null, holdRead = false, modelWrites = 0, refreshed = false;
  const releaseRead = Promise.withResolvers();
  const allowRefresh = Promise.withResolvers();

  const sessions = [
    {
      agent: "antigravity",
      id: agId,
      title: "Antigravity architecture review",
      cwd: "",
      branch: "",
      origin: "app",
      inApp: true,
      updatedAt: Date.now() - 1000,
      createdAt: Date.now() - 5000,
      status: "idle",
      preview: "Reviewed architecture",
      archived: false,
      model: "gemini-2.5-pro",
      providerName: "Antigravity",
    },
    {
      agent: "api",
      id: apiId,
      title: "Venice brainstorm",
      cwd: "",
      branch: "",
      origin: "reach",
      inApp: false,
      updatedAt: Date.now(),
      createdAt: Date.now() - 3000,
      rev: 2,
      status: "idle",
      preview: "Private inference rocks",
      archived: false,
      model: "llama-3.3-70b",
      providerId: "venice",
      providerName: "Venice",
      providerKind: "api",
    },
  ];

  const dom = await startDom({
    mobile: true,
    routes: {
      "/api/sessions/logos": () => ({ version: "1", logos: {} }),
      "/api/sessions/commands": () => ({ commands: [] }),
      "/api/sessions/stranded": () => ({ messages: [] }),
      "/api/sessions/activity": () => ({ chats: [], overlaps: [] }),
      "/api/chat/providers": () => ({
        providers: [
          {
            id: "venice",
            preset: "venice",
            name: "Venice",
            kind: "api",
            protocol: "openai",
            baseUrl: "https://api.venice.ai/api/v1",
            hasKey: true,
            keyHint: "ven…1234",
            requiresKey: true,
            fromEnv: false,
            autoDetected: false,
            configured: true,
            reachable: true,
            error: "",
            modelCount: 2,
            models: [
              { id: "llama-3.3-70b", name: "Llama 3.3 70B" },
              { id: "deepseek-r1-671b", name: "DeepSeek R1 671B" },
            ],
            defaultModel: "llama-3.3-70b",
            description: "Venice API",
          },
        ],
        presets: [],
      }),
      "/api/sessions/models": () => ({
        models: [
          {
            id: "venice::llama-3.3-70b",
            modelId: "llama-3.3-70b",
            providerId: "venice",
            providerName: "Venice",
            name: "Llama 3.3 70B",
            efforts: [],
            defaultEffort: null,
            images: true,
            isDefault: false,
          },
          {
            id: "ollama::qwen2.5-coder",
            modelId: "qwen2.5-coder",
            providerId: "ollama",
            providerName: "Ollama",
            name: "qwen2.5-coder",
            efforts: [],
            defaultEffort: null,
            images: false,
            isDefault: false,
          },
        ],
        mode: null,
      }),
      [`/api/sessions/antigravity/${agId}`]: () => ({
        version: "v1",
        session: sessions[0],
        items: [
          { id: "u1", role: "user", kind: "text", text: "Review our chat architecture" },
          { id: "a1", role: "assistant", kind: "text", text: "Everything is unified now." },
        ],
        before: null,
      }),
      [`/api/sessions/antigravity/${agId}/live`]: async () => {
        await settle(50);
        return { version: 1, running: false, streaming: "", status: "idle", items: 2, prompts: [], waiting: [] };
      },
      [`/api/sessions/api/${apiId}`]: async () => {
        const session = { ...sessions[1] };
        const stale = holdRead;
        if (stale) {
          holdRead = false;
          await releaseRead.promise;
        } else if (modelWrites) {
          await allowRefresh.promise;
          refreshed = true;
        }
        return {
          version: session.rev.toString(),
          session,
          items: [
            { id: "u2", role: "user", kind: "text", text: "Hi Venice" },
            { id: "a2", role: "assistant", kind: "text", text: stale ? "Delayed transcript" : "Private inference rocks" },
          ],
          before: null,
        };
      },
      [`/api/sessions/api/${apiId}/live`]: async () => {
        await settle(50);
        return { version: 2, running: false, streaming: "", status: "idle", items: 2, prompts: [], waiting: [] };
      },
      [`/api/sessions/api/${apiId}/model`]: (init) => {
        modelWrites++;
        setModelBody = JSON.parse(init.body);
        sessions[1] = { ...sessions[1], rev: 3, providerId: "ollama", providerName: "Ollama", model: "qwen2.5-coder" };
        return {
          applied: true,
          model: "qwen2.5-coder",
          providerId: "ollama",
          providerName: "Ollama",
          session: sessions[1],
        };
      },
    },
  });

  dom.window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close ??= function () { this.open = false; };

  let view;
  try {
    dom.window.localStorage.removeItem("reach.chatAgent");
    const { default: EverythingChat } = await dom.load("/src/EverythingChat.tsx");
    const feed = {
      sessions,
      errors: {},
      health: [
        { agent: "codex", name: "Codex", installed: true, signedIn: true, supported: true },
        { agent: "claude", name: "Claude Code", installed: true, signedIn: true, supported: true },
        { agent: "antigravity", name: "Antigravity", installed: true, signedIn: true, supported: false },
      ],
      healthChecked: true,
      failure: "",
      reload: async () => {},
      recheck: () => {},
    };
    view = await dom.render(dom.React.createElement(EverythingChat, { peer, feed }));

    // 1. Unified Anything Chat home shows both Antigravity & Venice cards and a Providers entry point
    await dom.waitFor(() => dom.document.querySelector(".hub-provider-button"));
    assert.match(dom.document.querySelector(".hub-provider-button").textContent, /Providers/);
    assert.match(dom.document.body.textContent, /Antigravity architecture review/);
    assert.match(dom.document.body.textContent, /Venice brainstorm/);

    // 2. Opening Antigravity chat renders transcript + Continue handoff bar without crashing
    const agCard = [...dom.document.querySelectorAll(".ac-chat-card")].find((b) =>
      b.textContent.includes("Antigravity architecture review"),
    );
    assert.ok(agCard, "Antigravity card visible");
    agCard.click();
    await dom.waitFor(() => dom.document.querySelector(".as-ag-handoff"));
    assert.match(dom.document.body.textContent, /Everything is unified now\./);
    assert.equal(dom.document.querySelector(".as-box"), null, "Antigravity session is read-only with handoff bar");

    // Go back to Anything Chat list
    dom.document.querySelector('[aria-label="Back to previous view"]').click();
    await dom.waitFor(() => dom.document.querySelector(".hub-provider-button"));

    // 3. Opening API (Venice) chat shows composer + mid-chat model/provider switcher
    const apiCard = [...dom.document.querySelectorAll(".ac-chat-card")].find((b) =>
      b.textContent.includes("Venice brainstorm"),
    );
    assert.ok(apiCard, "Venice card visible");
    apiCard.click();
    await dom.waitFor(() => dom.document.querySelector(".as-model"));
    assert.match(dom.document.querySelector(".as-model").textContent, /Venice · Llama 3\.3 70B/);

    // Switch mid-chat from Venice to Ollama!
    dom.document.querySelector(".as-model").click();
    const ollamaOpt = await dom.waitFor(() =>
      [...dom.document.querySelectorAll(".as-api-model-row")].find((b) => b.textContent.includes("qwen2.5-coder")),
    );
    holdRead = true;
    dom.window.dispatchEvent(new dom.window.Event("online"));
    await dom.waitFor(() => !holdRead);
    ollamaOpt.click();
    await dom.waitFor(() => /Ollama · qwen2\.5-coder/.test(dom.document.querySelector(".as-model")?.textContent || ""));
    releaseRead.resolve();
    await dom.waitFor(() => dom.document.body.textContent.includes("Delayed transcript"));
    const label = () => dom.document.querySelector(".as-model")?.textContent;
    assert.match(label(), /Ollama · qwen2\.5-coder/, "a late transcript must not revert the provider or model");
    allowRefresh.resolve();
    await dom.waitFor(() => refreshed && dom.document.body.textContent.includes("Private inference rocks"));
    assert.match(label(), /Ollama · qwen2\.5-coder/);
    assert.equal(modelWrites, 1);
    assert.deepEqual(setModelBody, { model: "ollama::qwen2.5-coder" });
    assert.deepEqual(dom.errors, []);
  } finally {
    releaseRead.resolve();
    allowRefresh.resolve();
    await view?.unmount();
    await dom.close();
  }
});

test("createAntigravitySessions drives live agy turns and streams deltas", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const { startDom, typeInto } = await import("./dom/harness.mjs");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reach-ag-live-"));
  const spawned = [];
  const fakeSpawn = (cli, args, opts) => {
    spawned.push({ cli, args, cwd: opts.cwd });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    const convIdx = args.indexOf("--conversation");
    const convId = convIdx >= 0 ? args[convIdx + 1] : "33333333-4444-5555-6666-777777777777";
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify({ event: "init", conversation_id: convId, init: { cwd: opts.cwd } }) + "\n");
      child.stdout.write(
        JSON.stringify({
          event: "step_update",
          step_update: { conversation_id: convId, step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Live Gemini " },
        }) + "\n",
      );
      setTimeout(() => {
        child.stdout.write(
          JSON.stringify({
            event: "step_update",
            step_update: { conversation_id: convId, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "answer!" },
          }) + "\n",
        );
        child.stdout.write(
          JSON.stringify({
            event: "result",
            result: { conversation_id: convId, status: "SUCCESS", response: "Live Gemini answer!" },
          }) + "\n",
        );
        child.emit("close", 0);
      }, 15);
    });
    return child;
  };

  try {
    const ag = createAntigravitySessions({
      roots: [root],
      agyBin: "/usr/local/bin/agy",
      spawnImpl: fakeSpawn,
      execFileImpl: async () => ({ stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\n" }),
    });

    assert.equal(ag.hasCli(), true);
    const catalog = await ag.models();
    assert.equal(catalog.models[0].id, "gemini-4-neon-high");

    const started = await ag.start({ text: "Hello Gemini", cwd: root, model: "gemini-4-neon-high" });
    assert.equal(started.threadId, "33333333-4444-5555-6666-777777777777");
    await new Promise((r) => setTimeout(r, 40));
    const page = ag.read(started.threadId);
    assert.equal(page.session.status, "idle");
    assert.equal(page.items.at(-1).text, "Live Gemini answer!");

    await ag.send(started.threadId, { text: "Follow up question" });
    assert.ok(spawned[1].args.includes("--conversation"));
    await new Promise((r) => setTimeout(r, 40));

  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a connected provider's models beyond the preview can be searched and sent in a new chat", async () => {
  const { startDom, settle, typeInto } = await import("./dom/harness.mjs");
  const peer = { id: "mac", name: "Studio", url: "https://reach.test", token: "t", platform: "darwin" };
  const models = Array.from({ length: 100 }, (_, i) => ({ id: `model-${i}`, name: `Model ${i}` }));
  const provider = { id: "experiential", preset: "experiential", name: "Experiential Labs", configured: true, models: models.slice(0, 80), defaultModel: "model-0" };
  let sent;
  const dom = await startDom({
    routes: {
      "/api/chat/providers/experiential/models": () => ({ models }),
      "/api/sessions": (init) => {
        sent = JSON.parse(init.body);
        return { session: { id: "new-chat", agent: "api" } };
      },
    },
  });
  let view;
  try {
    const { default: AnythingNewChat } = await dom.load("/src/AnythingNewChat.tsx");
    view = await dom.render(dom.React.createElement(AnythingNewChat, {
      peer, providers: [provider], loading: false, preferredProviderId: provider.id,
      onOpenProviders() {}, onStarted() {},
    }));
    const model = dom.document.querySelector(".ac-model-row select");
    await dom.waitFor(() => model.querySelector('option[value="model-99"]'));
    await typeInto(dom.document.querySelector('input[type="search"]'), "Model 99");
    await settle();
    assert.deepEqual([...model.options].map((option) => option.value), ["model-0", "model-99"]);
    model.value = "model-99";
    model.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await typeInto(dom.document.querySelector(".ac-new textarea"), "Hello");
    await settle();
    dom.document.querySelector(".ac-new button[type=submit]").click();
    await dom.waitFor(() => sent);
    assert.deepEqual(sent, { agent: "api", providerId: "experiential", model: "model-99", text: "Hello" });
  } finally {
    await view?.unmount();
    await dom.close();
  }
});
