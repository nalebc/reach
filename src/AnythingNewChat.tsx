import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Globe,
  KeyRound,
  LoaderCircle,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type { Peer } from "./api";
import { uploadImage, type AgentSession } from "./agent-sessions";
import {
  fetchChatProviderModels,
  type ChatProviderModel,
  startApiChat,
  type ChatProvider,
} from "./chat-providers";
import "./anything-chat.css";

const LAST_PROVIDER_KEY = "reach.anythingChat.lastProvider";
const LAST_MODEL_KEY = "reach.anythingChat.lastModel";

type Attachment = { key: number; label: string; id?: string; error?: string };

export default function AnythingNewChat({
  peer,
  providers,
  loading,
  preferredProviderId,
  onOpenProviders,
  onStarted,
  autoFocus = false,
}: {
  peer: Peer;
  providers: ChatProvider[];
  loading: boolean;
  preferredProviderId?: string;
  onOpenProviders: () => void;
  onStarted: (session: AgentSession) => void;
  autoFocus?: boolean;
}) {
  const readyProviders = useMemo(
    () => providers.filter((p) => p.configured || p.reachable),
    [providers],
  );

  const [providerId, setProviderId] = useState(() => {
    if (preferredProviderId) return preferredProviderId;
    try {
      return localStorage.getItem(LAST_PROVIDER_KEY) || "";
    } catch {
      return "";
    }
  });
  const [model, setModel] = useState(() => {
    try {
      return localStorage.getItem(LAST_MODEL_KEY) || "";
    } catch {
      return "";
    }
  });
  const [text, setText] = useState("");
  const [images, setImages] = useState<Attachment[]>([]);
  const [tuneOpen, setTuneOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [catalog, setCatalog] = useState<{ id: string; models: ChatProviderModel[]; error: string } | null>(null);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [veniceWebSearch, setVeniceWebSearch] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const imgSeq = useRef(0);

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  const activeProvider = readyProviders.find((p) => p.id === providerId) || readyProviders[0] || null;
  const activeId = activeProvider?.id;
  useEffect(() => {
    if (!activeId) return;
    const controller = new AbortController();
    fetchChatProviderModels(peer, activeId, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setCatalog({ id: activeId, models: result.models, error: result.error || "" });
      },
      (error) => {
        if (!controller.signal.aborted) setCatalog({ id: activeId, models: [], error: error.message || "Could not load models." });
      },
    );
    return () => controller.abort();
  }, [peer.id, peer.url, peer.token, activeId]);

  const activeCatalog = catalog?.id === activeId ? catalog : null;
  const models = activeCatalog?.models.length ? activeCatalog.models : activeProvider?.models || [];
  const selectedModel = models.length && !models.some((item) => item.id === model)
    ? models.find((item) => item.id === activeProvider?.defaultModel)?.id || models[0].id
    : model || activeProvider?.defaultModel || "";
  const query = modelQuery.trim().toLowerCase();
  const matches = models.filter((item) => `${item.name} ${item.id}`.toLowerCase().includes(query));
  const options = matches.some((item) => item.id === selectedModel)
    ? matches
    : [...models.filter((item) => item.id === selectedModel), ...matches];
  const isVenice = activeProvider?.preset === "venice" || activeProvider?.id === "venice";
  const uploading = images.some((i) => !i.id && !i.error);

  const addFiles = (files: File[]) => {
    for (const file of files) {
      if (!file.type.startsWith("image/") && !/\.(heic|heif)$/i.test(file.name)) continue;
      const key = ++imgSeq.current;
      const label = `Image ${key}`;
      setImages((list) => [...list, { key, label }]);
      uploadImage(peer, file, file.name || "image").then(
        (id) => setImages((list) => list.map((i) => (i.key === key ? { ...i, id } : i))),
        (e) => setImages((list) => list.map((i) => (i.key === key ? { ...i, error: (e as Error).message } : i))),
      );
    }
  };

  const handleStart = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const readyImgs = images.filter((i) => i.id).map((i) => i.id!);
    if (!activeProvider || !selectedModel.trim() || (!text.trim() && !readyImgs.length) || busy || uploading) return;
    setBusy(true);
    setProblem("");
    try {
      try {
        localStorage.setItem(LAST_PROVIDER_KEY, activeProvider.id);
        localStorage.setItem(LAST_MODEL_KEY, selectedModel.trim());
      } catch {}
      const res = await startApiChat(peer, {
        providerId: activeProvider.id,
        model: selectedModel.trim(),
        text: text.trim(),
        ...(readyImgs.length ? { images: readyImgs } : {}),
        ...(systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
        ...(isVenice ? { veniceWebSearch } : {}),
      });
      onStarted(res.session);
    } catch (err) {
      setProblem((err as Error).message || "Could not start chat.");
      setBusy(false);
    }
  };

  if (!activeProvider) {
    return (
      <div className="ac-setup">
        <KeyRound size={22} aria-hidden="true" />
        <h3>{loading ? "Loading providers…" : "Connect a provider to start"}</h3>
        {!loading && (
          <button type="button" className="cp-primary" onClick={onOpenProviders}>Connect a provider</button>
        )}
      </div>
    );
  }

  return (
    <form className="ac-new" onSubmit={(e) => void handleStart(e)}>
      <div className="ac-provider-controls">
        <label className="ac-model-select">
          <span>Provider</span>
          <select value={activeId} disabled={busy} onChange={(e) => {
            setProviderId(e.target.value);
            setModel("");
            setModelQuery("");
          }}>
            {readyProviders.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <button type="button" className="ac-pill" onClick={onOpenProviders}><KeyRound size={14} /> Providers</button>
      </div>
      {activeCatalog?.error && <p className="cp-error" role="status">{activeCatalog.error}</p>}
      {models.length > 12 && (
        <label className="ac-model-select">
          <span>Find a model</span>
          <input type="search" placeholder="Search by name or model ID" value={modelQuery} onChange={(e) => setModelQuery(e.target.value)} />
        </label>
      )}
      {query && !matches.length && <p className="cp-status" role="status">No models match your search.</p>}
      {activeProvider && (
        <div className="ac-model-row">
          <label className="ac-model-select">
            <span>Model</span>
            {models.length ? (
              <select value={selectedModel} disabled={busy} onChange={(e) => setModel(e.target.value)}>
                {options.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            ) : (
              <input type="text" value={selectedModel} placeholder="Enter a model ID" disabled={busy} onChange={(e) => setModel(e.target.value)} />
            )}
          </label>
          {isVenice && (
            <button
              type="button"
              className={`ac-pill ${veniceWebSearch ? "on" : ""}`}
              aria-pressed={veniceWebSearch}
              onClick={() => setVeniceWebSearch((v) => !v)}
              title="Toggle Venice web search"
            >
              <Globe size={14} /> Web
            </button>
          )}
          <button
            type="button"
            className={`ac-pill ${tuneOpen || systemPrompt.trim() ? "on" : ""}`}
            aria-expanded={tuneOpen}
            aria-label="System prompt"
            onClick={() => setTuneOpen((v) => !v)}
          >
            <SlidersHorizontal size={14} />
          </button>
        </div>
      )}

      {tuneOpen && (
        <div className="ac-tune">
          <div className="ac-tune-head">
            <span>System instructions (optional)</span>
            <button
              type="button"
              className="cp-icon-btn"
              aria-label="Close instructions"
              onClick={() => setTuneOpen(false)}
            >
              <X size={14} />
            </button>
          </div>
          <textarea
            rows={2}
            value={systemPrompt}
            placeholder="Optional instructions for how this model should respond…"
            onChange={(e) => setSystemPrompt(e.target.value)}
          />
        </div>
      )}

      <div className="as-box">
        <div className="as-field">
          {images.length > 0 && (
            <div className="as-attachments">
              {images.map((i) => (
                <span key={i.key} className={`ac-file-chip ${i.error ? "bad" : ""}`} title={i.error}>
                  <span>{i.label}</span>
                  {!i.id && !i.error && <LoaderCircle size={14} className="spin" />}
                  <button
                    type="button"
                    aria-label="Remove image"
                    onClick={() => {
                      setImages((list) => list.filter((x) => x.key !== i.key));
                    }}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea
            ref={inputRef}
            aria-label="Message"
            placeholder={
              activeProvider
                ? `Message ${activeProvider.name} (${selectedModel || "model"})…`
                : "Message any model…"
            }
            rows={3}
            value={text}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              const files = [...e.clipboardData.files];
              if (!files.length) return;
              if (!e.clipboardData.getData("text/plain")) e.preventDefault();
              addFiles(files);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleStart();
              }
            }}
          />
        </div>
        <div className="as-tools chat-new-tools">
          <button
            type="button"
            className="as-icon"
            aria-label="Add images"
            title="Add images"
            disabled={busy}
            onClick={() => filePicker.current?.click()}
          >
            <Plus size={18} />
          </button>
          <input
            ref={filePicker}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              addFiles([...(e.target.files || [])]);
              e.target.value = "";
            }}
          />
          <span className="ac-hint">
            {activeProvider
              ? `${activeProvider.kind === "local" ? "Local" : "API"} · ${activeProvider.name} · ${selectedModel || "Select model"}`
              : "Loading providers…"}
          </span>
          <span className="as-spacer" />
          <button
            type="submit"
            className={`as-send ${(text.trim() || images.some((i) => i.id)) && selectedModel.trim() && !busy && !uploading ? "ready" : ""}`}
            aria-label="Start"
            disabled={(!text.trim() && !images.some((i) => i.id)) || !selectedModel.trim() || busy || uploading}
          >
            {busy ? <LoaderCircle size={16} className="spin" /> : <ArrowUp size={21} />}
          </button>
        </div>
      </div>

      {problem && (
        <p className="cp-error" role="alert">
          {problem}
        </p>
      )}
    </form>
  );
}
