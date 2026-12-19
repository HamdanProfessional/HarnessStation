import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ENGINE_BLURB,
  ENGINE_LABEL,
  IK_BUILD_OUTPUT,
  IK_BUILD_STEPS,
  engineBuild,
  engineLabel,
  ikDir,
  isIk,
  minContextFor,
  minEngineBuildFor,
  modelLaunchHints,
  newestEngineFirst,
  normalizeEngineDir,
  setIkDir,
  supportsMtpTuning,
  type EngineKind,
} from "../lib/engines";
import { fitFor, fitCaveat, FIT_LABEL } from "../lib/catalog";
import { chatCapable, classifyModel, groupByModality, MODALITY_LABEL, MODALITY_TAG } from "../lib/modality";
import { toast } from "../lib/toast";
import { dotState, pageStats, providerBadges } from "../lib/providerStatus";
import { rateLimitBadge } from "../lib/quota";
import { keyCount } from "../lib/rotation";
import {
  AUTO_LOAD_MODEL_KEY,
  explainLoadFailure,
  hwInfo,
  installEngine,
  LOCAL_PORT,
  serverLogTail,
  serverStatus,
  startServer,
  probeEngine,
  stopServer,
  MTP_DEFAULTS,
  type HwInfo,
  type ServerStatus,
} from "../lib/local";
import { fetch } from "@tauri-apps/plugin-http";
import { openUrl } from "@tauri-apps/plugin-opener";
import { isWeb } from "../lib/web";
import { GetDesktopApp } from "./GetDesktopApp";
import { confirmDialog, promptDialog } from "../lib/dialog";
import { listModels } from "../lib/providers";
import { useStore } from "../lib/store";
import * as storage from "../lib/storage";
import type { LocalModel } from "../lib/storage";
import type { Provider } from "../lib/types";
import { EmptyState } from "./EmptyState";
import { IconBox, IconCloud, IconX } from "./icons";

/** Quick-add shortcuts the wider audience reaches for first. Each row is a
 *  one-click path: add the provider, prompt for the key, save. */
const QUICK_PROVIDERS: { id: string; name: string; keyUrl: string; blurb: string }[] = [
  { id: "anthropic", name: "Anthropic", keyUrl: "https://console.anthropic.com/settings/keys", blurb: "Claude Opus, Sonnet, Haiku" },
  { id: "openai", name: "OpenAI", keyUrl: "https://platform.openai.com/api-keys", blurb: "GPT-5.6 Sol, Terra, Luna" },
  { id: "google", name: "Google", keyUrl: "https://aistudio.google.com/apikey", blurb: "Gemini 3.7 Flash, 3.1 Pro" },
  { id: "mistral", name: "Mistral", keyUrl: "https://console.mistral.ai/api-keys", blurb: "Mistral Large, Codestral" },
  { id: "groq", name: "Groq", keyUrl: "https://console.groq.com/keys", blurb: "GPT-OSS, Compound — free tier" },
  { id: "xai", name: "xAI (Grok)", keyUrl: "https://console.x.ai/", blurb: "Grok 4.6" },
];

export function ModelsView() {
  const { ensureLocalProvider, setView, selectChat, chats, currentId, updateChat, settings, saveSettings } =
    useStore();
  const [models, setModels] = useState<LocalModel[]>([]);
  const [editProvider, setEditProvider] = useState<string | null>(null);
  const [editModels, setEditModels] = useState("");
  const [editKey, setEditKey] = useState("");
  /** The provider's spare keys, one per line, while its edit form is open. */
  const [editSpares, setEditSpares] = useState("");
  /**
   * Per-provider connection status.
   *
   * "Connected" was previously an assertion this page made and never checked: a
   * revoked key, a changed base URL or a local server that isn't running all
   * looked identical to a working provider, and you only found out in a chat
   * when the reply failed. Probing answers it here instead.
   */
  const [probes, setProbes] = useState<
    Record<string, { state: "checking" | "ok" | "error"; count?: number; error?: string; at?: number }>
  >({});
  /** Providers whose full model list is expanded past the first dozen. */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [engines, setEngines] = useState<string[]>([]);
  const [hw, setHw] = useState<HwInfo | null>(null);
  const [status, setStatus] = useState<ServerStatus>({ running: false, model: null, port: null });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ctx, setCtx] = useState(4096);
  const [gpuLayers, setGpuLayers] = useState(-1);
  // Advanced launch flags. Sensible defaults: flash attention on (broad win),
  // everything else off/auto so nothing breaks an older engine.
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [flashAttn, setFlashAttn] = useState(true);
  const [mlock, setMlock] = useState(false);
  const [cpuMoe, setCpuMoe] = useState<string>(""); // blank = off; "0" = all experts to RAM
  const [threads, setThreads] = useState<string>("");
  // MTP is off by default: it needs build 9200+ and an MTP-built GGUF, and is a
  // no-op (not an error) when either is missing — so it can't be a default.
  const [mtp, setMtp] = useState(false);
  const [mtpDraft, setMtpDraft] = useState<string>(String(MTP_DEFAULTS.specDraftNMax));
  /**
   * Which engine to launch with. Upstream llama.cpp is downloaded on demand;
   * ik_llama.cpp is a CPU-focused fork that publishes no binaries, so its
   * directory is one the user built and points us at.
   */
  const [engineKind, setEngineKind] = useState<EngineKind>("llama.cpp");
  const [ikPath, setIkPath] = useState<string>(() => ikDir());
  /** null = not checked yet, "" = checked and nothing there, else the exe path. */
  const [ikExe, setIkExe] = useState<string | null>(null);
  const [rtr, setRtr] = useState(true);
  const [ser, setSer] = useState<string>("");
  const [amb, setAmb] = useState<string>("");
  const [notice, setNotice] = useState<string | null>(null);
  const [colibriUrl, setColibriUrl] = useState("http://localhost:8080/v1");
  /** When true, the Colibri section is rendered. Off by default so a new user
   *  isn't asked to download a 370 GB model on their first visit. */
  const [showColibri, setShowColibri] = useState(false);

  const connectColibri = async () => {
    setError(null);
    setNotice(null);
    try {
      const base = colibriUrl.replace(/\/+$/, "");
      const provider = {
        id: "colibri",
        name: "Colibri (local)",
        kind: "openai-compatible" as const,
        baseUrl: base,
        apiKey: "",
        models: [],
      };
      const names = await listModels(provider);
      if (!names.length) {
        setError("Connected, but Colibri reported no models. Is `coli serve --model <path>` running and loaded?");
        return;
      }
      const s = structuredClone(useStore.getState().settings);
      let p = s.providers.find((x) => x.id === "colibri");
      if (!p) {
        p = { ...provider };
        s.providers.push(p);
      }
      p.baseUrl = base;
      p.models = names;
      await useStore.getState().saveSettings(s);
      setNotice(`Colibri connected — ${names.length} model(s). Pick "Colibri (local)" in any chat.`);
    } catch (e) {
      const msg = (e as Error).message || String(e);
      setError(
        msg.includes("error sending request")
          ? `Could not reach Colibri at ${colibriUrl} — start it with 'python coli serve --model <path>' and check the port.`
          : `Colibri connect failed: ${msg}`,
      );
    }
  };

  const importLmStudio = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("http://127.0.0.1:1234/v1/models");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const names: string[] = (json.data ?? []).map((m: { id: string }) => m.id);
      if (!names.length) {
        setError("LM Studio's server is running but reports no models — download one in LM Studio first.");
        return;
      }
      const settings = structuredClone(useStore.getState().settings);
      let p = settings.providers.find((x) => x.id === "lmstudio");
      if (!p) {
        p = {
          id: "lmstudio",
          name: "LM Studio (local)",
          kind: "openai-compatible",
          baseUrl: "http://localhost:1234/v1",
          apiKey: "",
          models: [],
        };
        settings.providers.push(p);
      }
      p.models = names;
      await useStore.getState().saveSettings(settings);
      setNotice(
        `Imported ${names.length} LM Studio model(s) — pick "LM Studio (local)" as the provider in any chat.`,
      );
    } catch (e) {
      const msg = (e as Error).message || String(e);
      setError(
        msg.includes("error sending request")
          ? "Could not reach LM Studio at 127.0.0.1:1234 — start its server (Developer tab > Status: Running)."
          : `LM Studio import failed: ${msg}`,
      );
    }
  };

  const importLlamaCpp = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("http://127.0.0.1:8080/v1/models");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const names: string[] = (json.data ?? []).map((m: { id: string }) => m.id);
      if (!names.length) {
        setError("llama-server is running but reports no model — start it with `llama-server -m your-model.gguf`.");
        return;
      }
      const settings = structuredClone(useStore.getState().settings);
      let p = settings.providers.find((x) => x.id === "llamacpp");
      if (!p) {
        p = {
          id: "llamacpp",
          name: "llama.cpp (local)",
          kind: "openai-compatible",
          baseUrl: "http://localhost:8080/v1",
          apiKey: "",
          models: [],
        };
        settings.providers.push(p);
      }
      p.models = names;
      await useStore.getState().saveSettings(settings);
      setNotice(
        `Imported ${names.length} llama.cpp model(s) — pick "llama.cpp (local)" as the provider in any chat.`,
      );
    } catch (e) {
      const msg = (e as Error).message || String(e);
      setError(
        msg.includes("error sending request")
          ? "Could not reach llama-server at 127.0.0.1:8080 — start it with `llama-server -m your-model.gguf` (it serves the OpenAI API on :8080)."
          : `llama.cpp import failed: ${msg}`,
      );
    }
  };

  const importOllama = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("http://127.0.0.1:11434/api/tags");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const names: string[] = (json.models ?? []).map((m: { name: string }) => m.name);
      if (!names.length) {
        setError("Ollama is running but has no models installed (try: ollama pull llama3.2).");
        return;
      }
      const settings = structuredClone(useStore.getState().settings);
      let p = settings.providers.find((x) => x.id === "ollama");
      if (!p) {
        p = {
          id: "ollama",
          name: "Ollama (local)",
          kind: "openai-compatible",
          baseUrl: "http://localhost:11434/v1",
          apiKey: "",
          models: [],
        };
        settings.providers.push(p);
      }
      p.models = names;
      await useStore.getState().saveSettings(settings);
      setNotice(
        `Imported ${names.length} Ollama model(s) — pick "Ollama (local)" as the provider in any chat.`,
      );
    } catch (e) {
      const msg = (e as Error).message || String(e);
      setError(
        msg.includes("error sending request")
          ? "Could not reach Ollama at 127.0.0.1:11434 — is Ollama installed and running?"
          : `Ollama import failed: ${msg}`,
      );
    }
  };

  const refresh = useCallback(async () => {
    setModels(await storage.listLocalModels());
    setEngines(await storage.listEngines());
    setStatus(await serverStatus());
  }, []);

  useEffect(() => {
    void refresh();
    void hwInfo().then(setHw);
    const t = setInterval(() => void serverStatus().then(setStatus), 3000);
    return () => clearInterval(t);
  }, [refresh]);

  const ensureEngine = async (forFile?: string): Promise<string> => {
    if (isIk(engineKind)) {
      // Nothing to install: ik_llama.cpp ships no binaries. Verify the folder
      // instead, so a wrong path fails here with a clear message rather than as
      // a server that exits during load and looks like an out-of-memory.
      const dir = normalizeEngineDir(ikPath);
      if (!dir) throw new Error("Set the folder holding your ik_llama.cpp build first.");
      const exe = await probeEngine(dir);
      setIkExe(exe ?? "");
      if (!exe) throw new Error(`No llama-server found under ${dir} — check the path, or build it first.`);
      return dir;
    }
    const newest = engines[0];
    const need = forFile ? minEngineBuildFor(forFile) : null;
    if (newest && (need == null || (engineBuild(newest) ?? 0) >= need)) return newest;
    if (newest) setBusy(`${forFile} needs a newer llama.cpp. Updating the engine…`);
    return updateEngine();
  };

  /** Install the newest llama.cpp, unless it's already here. Returns its folder. */
  const updateEngine = async (): Promise<string> => {
    if (!hw) throw new Error("hardware info not ready yet");
    const dir = await installEngine(hw, (s) => setBusy(s), engines);
    setEngines((e) => newestEngineFirst([dir, ...e.filter((x) => x !== dir)]));
    return dir;
  };

  const runUpdateEngine = async () => {
    setError(null);
    setNotice(null);
    const before = engines[0];
    try {
      const dir = await updateEngine();
      setNotice(dir === before ? "The engine is already the newest llama.cpp." : `Installed ${engineLabel(dir)}. Models load with it from now on.`);
    } catch (e) {
      setError((e as Error).message || String(e));
    } finally {
      setBusy(null);
    }
  };

  /** Check a pasted ik_llama path without launching anything. */
  const verifyIk = async () => {
    const dir = normalizeEngineDir(ikPath);
    setIkPath(dir);
    setIkDir(dir);
    if (!dir) {
      setIkExe(null);
      return;
    }
    setIkExe(await probeEngine(dir).then((e) => e ?? ""));
  };

  const load = async (m: LocalModel) => {
    setError(null);
    try {
      setBusy("Preparing engine…");
      const engine = await ensureEngine(m.file);
      setBusy(`Loading ${m.file}…`);
      // A voice model needs room for the conversation's audio; a larger
      // setting is the user's and stays.
      const useCtx = Math.max(ctx, minContextFor(m.file) ?? 0);
      await startServer(engine, m.relPath, useCtx, gpuLayers, {
        ...(isIk(engineKind) ? {} : modelLaunchHints(m.file)),
        flashAttn,
        mlock,
        cpuMoe: cpuMoe.trim() === "" ? undefined : Number(cpuMoe),
        threads: threads.trim() === "" ? undefined : Number(threads),
        mtp,
        // p-min isn't exposed: it has one sensible value and getting it wrong
        // quietly turns MTP into a slowdown, which is not a knob worth offering.
        // The fork has no --spec-draft-* flags, so there is nothing to send it
        // here; the Rust side drops them anyway, this just keeps intent local.
        ...(mtp && supportsMtpTuning(engineKind)
          ? {
              specDraftNMax: mtpDraft.trim() === "" ? MTP_DEFAULTS.specDraftNMax : Number(mtpDraft),
              specDraftPMin: MTP_DEFAULTS.specDraftPMin,
            }
          : {}),
        ...(isIk(engineKind)
          ? {
              rtr,
              ser: ser.trim() || undefined,
              amb: amb.trim() === "" ? undefined : Number(amb),
            }
          : {}),
      }, engineKind, m.mmproj);
      // wait for the server to answer, then register the Local provider
      let modelIds: string[] = [];
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const st = await serverStatus();
        if (!st.running) {
          const why = explainLoadFailure(await serverLogTail());
          throw new Error(why ?? "llama-server exited while loading — model may not fit in memory.");
        }
        try {
          modelIds = await listModels({
            id: "local",
            name: "local",
            kind: "openai-compatible",
            baseUrl: `http://127.0.0.1:${LOCAL_PORT}/v1`,
            apiKey: "",
            models: [],
          });
          break;
        } catch {
          /* not up yet */
        }
      }
      if (!modelIds.length) throw new Error("Local server did not become ready in 60s.");
      await ensureLocalProvider(LOCAL_PORT, modelIds);
      setStatus(await serverStatus());
      // point the current chat at the local model for convenience
      // chats[0] is the most recently *created* chat, not the open one — the
      // store prepends on create, so those are only the same thing until you
      // switch conversations.
      const chat = chats.find((c) => c.id === currentId) ?? chats[0];
      if (chat) {
        selectChat(chat.id);
        updateChat({ providerId: "local", model: modelIds[0] });
      }
    } catch (e) {
      setError((e as Error).message || String(e));
    } finally {
      setBusy(null);
    }
  };

  // Discover sets this after "Download & run". Wait for the scan to see the
  // file, then load it once and clear the handoff. The ref stops a re-render
  // from starting the same model twice while the first load is in flight.
  const autoLoadTried = useRef(false);
  useEffect(() => {
    if (autoLoadTried.current || !models.length) return;
    const wanted = sessionStorage.getItem(AUTO_LOAD_MODEL_KEY);
    if (!wanted) return;
    const model = models.find((m) => m.relPath === wanted);
    if (!model) return;
    autoLoadTried.current = true;
    sessionStorage.removeItem(AUTO_LOAD_MODEL_KEY);
    void load(model);
  }, [models, load]);

  const eject = async () => {
    await stopServer();
    setStatus(await serverStatus());
  };

  const openEdit = (id: string) => {
    const p = settings.providers.find((x) => x.id === id);
    if (!p) return;
    setEditProvider(id);
    setEditModels(p.models.join("\n"));
    setEditKey(p.apiKey);
    setEditSpares((p.apiKeys ?? []).join("\n"));
  };

  const saveEdit = async () => {
    const s = structuredClone(settings);
    const p = s.providers.find((x) => x.id === editProvider);
    if (p) {
      p.models = editModels.split(/[\n,]/).map((m) => m.trim()).filter(Boolean);
      p.apiKey = editKey.trim();
      // Split on newlines only. A comma is not a separator here the way it is
      // for model ids — several providers issue keys containing one, and
      // splitting on it would quietly cut a valid key in half.
      p.apiKeys = editSpares.split("\n").map((k) => k.trim()).filter(Boolean);
      await saveSettings(s);
    }
    setEditProvider(null);
  };

  /** Add one more key to a provider without opening the whole edit form. */
  const addKey = async (id: string) => {
    const key = await promptDialog("Add another API key", {
      placeholder: "API key",
      // Named so it is clear this is extra headroom on the same account, not a
      // way to reach a different provider.
      message: "Turns are shared across every key on this provider, so each one gets its own rate limit.",
    });
    if (!key?.trim()) return;
    const s = structuredClone(useStore.getState().settings);
    const p = s.providers.find((x) => x.id === id);
    if (!p) return;
    // The first key a provider ever gets belongs in apiKey, not the spares:
    // everything else treats an empty apiKey as "not configured".
    if (!p.apiKey.trim()) p.apiKey = key.trim();
    else p.apiKeys = [...(p.apiKeys ?? []), key.trim()];
    await saveSettings(s);
    // Turning the setting on is the point of adding a second key, so do not
    // make them find the checkbox afterwards.
    if (keyCount(p) > 1 && s.roundRobin !== true) {
      const s2 = structuredClone(useStore.getState().settings);
      s2.roundRobin = true;
      await saveSettings(s2);
      toast.success("Round-robin turned on — turns will rotate across your keys.");
    }
  };

  /**
   * Ask a provider what it can do, and believe the answer.
   *
   * One call does both jobs: `listModels` throws when the endpoint is
   * unreachable or the key is refused, which is the health check, and returns
   * the provider's own current list, which is the refresh. Doing them separately
   * would mean two buttons that can disagree.
   *
   * The stored list is only overwritten on a non-empty result — a provider that
   * answers with nothing is a bad reason to wipe models the user hand-entered.
   */
  const checkProvider = useCallback(async (p: Provider) => {
    setProbes((s) => ({ ...s, [p.id]: { state: "checking" } }));
    try {
      const names = await listModels(p);
      let changed = 0;
      if (names.length) {
        const next = structuredClone(useStore.getState().settings);
        const target = next.providers.find((x) => x.id === p.id);
        if (target) {
          changed = names.filter((n) => !target.models.includes(n)).length;
          target.models = names;
          await useStore.getState().saveSettings(next);
        }
      }
      setProbes((s) => ({
        ...s,
        [p.id]: { state: "ok", count: names.length, at: Date.now(), error: changed ? `${changed} new` : undefined },
      }));
    } catch (e) {
      // Surfaced verbatim: "HTTP 401" and "failed to fetch" point at different
      // fixes, and flattening them to "couldn't connect" hides which.
      setProbes((s) => ({
        ...s,
        [p.id]: { state: "error", error: (e as Error).message || String(e), at: Date.now() },
      }));
    }
  }, []);

  const removeProvider = async (id: string) => {
    if (!(await confirmDialog("Remove this provider?", { danger: true }))) return;
    const s = structuredClone(settings);
    s.providers = s.providers.filter((x) => x.id !== id);
    await saveSettings(s);
  };

  const useInChat = (providerId: string, model: string) => {
    // Must match the chat the "in use" highlight below is computed against,
    // or clicking a chip navigates you to a different conversation and
    // changes that one instead.
    const chat = chats.find((c) => c.id === currentId) ?? chats[0];
    if (!chat) return;
    selectChat(chat.id);
    updateChat({ providerId, model });
    // Still switches to it — the classifier reads ids and can be wrong, so
    // refusing would sometimes block a perfectly good chat model. Saying what
    // it looks like turns a silent failure on send into a warning up front.
    const kind = classifyModel(model);
    if (!chatCapable(kind)) {
      toast.info(`${model} looks like a ${MODALITY_LABEL[kind].toLowerCase()} model — a chat may not be able to send to it.`);
    }
  };

  /**
   * One-click add for a popular provider. Adds the provider with a placeholder
   * base URL, then prompts for the key. Resolves to a saved provider with the
   * key set, or null if the user cancelled.
   *
   * The wider-audience path: button → paste key → done. Three steps, no
   * "where do I find this?" Required because most new users don't have an
   * API key in front of them — the keyUrl link points at the place to get one.
   */
  const quickAdd = async (qp: typeof QUICK_PROVIDERS[number]) => {
    const s = structuredClone(useStore.getState().settings);
    let prov = s.providers.find((x) => x.id === qp.id);
    if (!prov) {
      const known = (await import("../lib/catalog")).CLOUD_PROVIDERS.find((c) => c.id === qp.id);
      prov = {
        id: qp.id,
        name: known?.name ?? qp.name,
        kind: known?.kind ?? "openai-compatible",
        baseUrl: known?.baseUrl ?? "",
        apiKey: "",
        models: known?.models ?? [],
      };
      s.providers.push(prov);
    }
    const key = await promptDialog(`Add ${prov.name}`, {
      message: `Paste your ${prov.name} API key (get one at ${qp.keyUrl}). Leave blank to set it later in Settings.`,
      placeholder: "API key",
    });
    if (key && key.trim()) prov.apiKey = key.trim();
    await useStore.getState().saveSettings(s);
  };

  // remote/cloud providers = everything except the local llama-server provider
  const remoteProviders = settings.providers.filter((p) => p.id !== "local" && p.models.length > 0);
  /** The chat a "use this model" click would retarget, so its model can be marked. */
  const current = chats.find((c) => c.id === currentId);
  /** Any provider row that has been registered but not yet keyed. The quick-add
   *  empty state offers to fill these in. */
  const unkeyedProviders = settings.providers.filter((p) => p.id !== "local" && !p.apiKey.trim());
  const hasAnyKey = settings.providers.some((p) => p.id !== "local" && p.apiKey.trim().length > 0);
  /**
   * What rotation would actually have to choose between: providers carrying
   * more than one key. Nothing to rotate means the toggle stays hidden rather
   * than offering a switch that silently does nothing.
   */
  const rotatable = useMemo(() => {
    let multiKey = 0;
    let keys = 0;
    for (const p of settings.providers) {
      const n = keyCount(p);
      if (n > 1) {
        multiKey++;
        keys += n;
      }
    }
    return { multiKey, keys };
  }, [settings.providers]);
  const canRotate = rotatable.multiKey > 0;
  const stats = pageStats(remoteProviders, probes);
  /** Plain-language summary of what a turn would be shared between. */
  const rotateSummary = canRotate
    ? `${rotatable.keys} keys across ${rotatable.multiKey} provider${rotatable.multiKey === 1 ? "" : "s"}`
    : "";

  return (
    <main className="settings-main">
      <div className="settings-header">
        <h1>My Models</h1>
        <div className="grow" />
        <button className="btn" onClick={() => setView("lab")}>Open Lab</button>
        <button className="btn" onClick={() => setView("discover")}>Browse catalog</button>
      </div>
      {isWeb() && (
        <GetDesktopApp
          reason="Downloading and running native GGUF models (llama.cpp) happens on your machine — that needs the desktop app. In the browser, run small models on WebGPU from the first-run card, Discover or Settings → Providers."
        />
      )}
      {notice && <p className="hint">{notice}</p>}

      {/* The page opened with no orientation: you could not tell how many
          providers were reachable, how many models that came to, or whether
          anything was running locally without reading every card. Three numbers
          answer all of it, and each one is a fact the page already knew. */}
      {(remoteProviders.length > 0 || status.running) && (
        <div className="model-stats">
          <div className="model-stat">
            <span className="model-stat-n">
              {stats.connected}
              <span className="model-stat-of">/{stats.total}</span>
            </span>
            <span className="model-stat-label">
              services answering
              {stats.needKey > 0 && <> · {stats.needKey} not connected</>}
            </span>
          </div>
          <div className="model-stat">
            <span className="model-stat-n">{stats.models}</span>
            <span className="model-stat-label">models available</span>
          </div>
          <div className="model-stat">
            <span className={`model-stat-n ${status.running ? "live" : ""}`}>
              {status.running ? "On" : "Off"}
            </span>
            <span className="model-stat-label">
              {status.running ? `local server :${status.port}` : "no local AI running"}
            </span>
          </div>
        </div>
      )}

      {hasAnyKey && (
        <p className="hint">
          <b>Ready when you are.</b> Pick a model in any chat, or add another provider below.
        </p>
      )}

      {/* Local server status — only relevant when a local model is loaded. */}
      {(hw || status.running) && (
        <>
          {hw && (
            <p className="hint">
              {Math.round(hw.total_ram_mb / 1024)} GB RAM
              {hw.gpu_name ? ` · ${hw.gpu_name} (${Math.round((hw.vram_mb ?? 0) / 1024)} GB VRAM)` : " · no NVIDIA GPU detected"}
              {hw.avx2 ? "" : " · Warning: CPU lacks AVX2 — standard llama.cpp builds will not run"}
            </p>
          )}
          {/* Only rendered while something is loaded. The idle case is already
              the third tile in the summary strip, and a card that existed only
              to say "nothing here" was taking the most prominent space on the
              page to report the absence of a feature most users never turn on.
              What this card adds over the tile is the two things the tile has no
              room for: which model, and how to stop it. */}
          {status.running && (
            <section className="server-card">
              <span className="dot on" /> Local server on port {status.port} —{" "}
              <code>{status.model}</code>
              <div className="grow" />
              <button className="btn danger small" onClick={() => void eject()}>
                Eject
              </button>
            </section>
          )}
          {busy && <p className="hint">{busy}</p>}
          {error && <div className="error-banner">{error}</div>}
        </>
      )}

      <section>
        <div className="provider-row">
          <h2 className="grow">Your AI services</h2>
          {canRotate && (
            <label
              className="agent-check inline"
              title={
                "Lead with a different API key each turn, so no single key reaches its rate limit " +
                "while the others idle. Only ever rotates keys on the same provider — the turn goes " +
                "to the provider you picked. Failover still handles what happens after an error."
              }
            >
              <input
                type="checkbox"
                checked={settings.roundRobin === true}
                onChange={(e) => {
                  const next = structuredClone(useStore.getState().settings);
                  next.roundRobin = e.target.checked;
                  void useStore.getState().saveSettings(next);
                }}
              />
              Round-robin keys <span className="hint">({rotateSummary})</span>
            </label>
          )}
          {remoteProviders.length > 1 && (
            <button
              className="btn small"
              title="Check every provider at once"
              disabled={remoteProviders.some((p) => probes[p.id]?.state === "checking")}
              onClick={() => void Promise.all(remoteProviders.map((p) => checkProvider(p)))}
            >
              Check all
            </button>
          )}
        </div>
        {settings.roundRobin === true && (
          <p className="hint">
            Leading with a different key each turn — {rotateSummary}. Add more with{" "}
            <b>+ Key</b> on any provider below. The provider never changes; only which of its keys
            goes first.
          </p>
        )}
        {remoteProviders.length === 0 && unkeyedProviders.length === 0 && (
          <EmptyState
            icon={<IconCloud size={22} />}
            title="No cloud providers yet"
            hint={
              isWeb()
                ? "Add a provider below. Your key is saved in this browser only."
                : "Add a provider below. Your key is stored in the OS keychain — never sent to us."
            }
          />
        )}
        {/* The wider-audience path: when no provider has a key set, the row of
            quick-add cards is the primary action on this page. */}
        {!hasAnyKey && (
          <div className="quick-add">
            <div className="quick-add-grid">
              {QUICK_PROVIDERS.map((qp) => (
                <button
                  key={qp.id}
                  className="quick-add-card"
                  onClick={() => void quickAdd(qp)}
                  title={`Add ${qp.name} — get a key at ${qp.keyUrl}`}
                >
                  <span className="quick-add-name">{qp.name}</span>
                  <span className="quick-add-blurb">{qp.blurb}</span>
                </button>
              ))}
            </div>
            <p className="hint">
              Pick a service and paste its key. Don't have one yet?{" "}
              <button className="link-btn" onClick={() => setView("discover")}>Browse the full catalog</button>.
            </p>
          </div>
        )}
        {/* Already-added providers waiting for a key. */}
        {unkeyedProviders.length > 0 && (
          <div className="quick-add">
            <p className="hint">
              Connect one of these with a key:{" "}
              {unkeyedProviders.map((p, i) => (
                <span key={p.id}>
                  {i > 0 && " · "}
                  <button
                    className="link-btn"
                    onClick={async () => {
                      const key = await promptDialog(`Add ${p.name} key`, { placeholder: "API key" });
                      if (key && key.trim()) {
                        const s = structuredClone(useStore.getState().settings);
                        const target = s.providers.find((x) => x.id === p.id);
                        if (target) target.apiKey = key.trim();
                        await useStore.getState().saveSettings(s);
                      }
                    }}
                  >
                    {p.name}
                  </button>
                </span>
              ))}
            </p>
          </div>
        )}
        {remoteProviders.map((p) => {
          const editing = editProvider === p.id;
          const hasKey = p.apiKey.trim().length > 0;
          const localish = p.id === "ollama" || p.id === "lmstudio" || p.id === "llamacpp";
          const probe = probes[p.id];
          const keys = keyCount(p);
          return (
            <div key={p.id} className="provider-card">
              <div className="provider-head">
                <span className={`conn-dot ${dotState(probe)}`} aria-hidden="true" />
                <div className="provider-ident">
                  <span className="provider-title">{p.name}</span>
                  {/* The base URL is the field that tells two similar providers
                      apart, but it is also the longest thing on the card. Mono
                      and dim, on its own line, so it can be read when wanted and
                      ignored otherwise. */}
                  <span className="provider-url" title={p.baseUrl}>
                    {p.baseUrl}
                  </span>
                </div>
                <div className="provider-badges">
                  <span className="pill">
                    {p.models.length} model{p.models.length === 1 ? "" : "s"}
                  </span>
                  {providerBadges({ localish, hasKey, probe, auth: p.auth }).map((b) => (
                    <span key={b.label} className={`pill ${b.tone}`} title={b.title}>
                      {b.label}
                    </span>
                  ))}
                  {(() => {
                    // Measured exhaustion: the provider 429'd us recently and
                    // its Retry-After hasn't run out yet.
                    const b = rateLimitBadge(p.id);
                    return b ? (
                      <span className={`pill ${b.tone}`} title={b.title}>
                        {b.label}
                      </span>
                    ) : null;
                  })()}
                  {/* Only once there is something to rotate. A "1 key" pill on
                      every card would be noise. */}
                  {keys > 1 && (
                    <span
                      className="pill ok"
                      title={
                        settings.roundRobin === true
                          ? "Turns are shared across these keys"
                          : "Turn on Round-robin keys above to share turns across these"
                      }
                    >
                      {keys} keys
                    </span>
                  )}
                </div>
                <button
                  className="btn small"
                  disabled={probe?.state === "checking"}
                  title="Ask the provider for its model list — checks the connection and refreshes the models below"
                  onClick={() => void checkProvider(p)}
                >
                  {probe?.state === "checking" ? "Checking…" : "Check"}
                </button>
                {/* The whole point of round-robin, one click from the provider
                    it applies to. It used to live behind Settings → provider →
                    a collapsed "Resilience" section, which is not a path anyone
                    finds while looking at this page. */}
                {!localish && (
                  <button
                    className="btn small"
                    title={
                      p.apiKey.trim()
                        ? "Add a backup key for this service. Requests take turns across all of them."
                        : "Paste an API key to connect this service"
                    }
                    onClick={() => void addKey(p.id)}
                  >
                    {p.apiKey.trim() ? "+ Backup key" : "Add key"}
                  </button>
                )}
                <button className="btn small" onClick={() => (editing ? setEditProvider(null) : openEdit(p.id))}>
                  {editing ? "Close" : "Edit"}
                </button>
                <button className="icon-btn" title="Remove provider" onClick={() => void removeProvider(p.id)}>
                  <IconX size={12} />
                </button>
              </div>

              {editing ? (
                <div className="wf-edit">
                  {!localish && (
                    <label className="field">
                      <span>API key</span>
                      <input
                        type="password"
                        value={editKey}
                        placeholder="Paste API key"
                        onChange={(e) => setEditKey(e.target.value)}
                      />
                    </label>
                  )}
                  {!localish && (
                    <label className="field">
                      <span>Extra API keys (one per line)</span>
                      <textarea
                        rows={3}
                        className="code"
                        value={editSpares}
                        placeholder={"sk-...\nsk-..."}
                        onChange={(e) => setEditSpares(e.target.value)}
                      />
                      <span className="hint">
                        Each key gets its own rate limit. With Round-robin keys on, turns lead with a
                        different one each time; failover still tries the rest after an error.
                      </span>
                    </label>
                  )}
                  <label className="field">
                    <span>Models (one per line)</span>
                    <textarea
                      rows={5}
                      className="code"
                      value={editModels}
                      onChange={(e) => setEditModels(e.target.value)}
                    />
                  </label>
                  <div className="provider-row">
                    <button className="btn primary small" onClick={() => void saveEdit()}>
                      Save
                    </button>
                    <button className="btn small" onClick={() => setEditProvider(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="model-chips">
                  {/* Chat models first. The list is cut at 12, and a provider
                      whose speech and embedding models happen to sort earlier
                      would otherwise spend the whole preview on models a chat
                      cannot even send to. */}
                  {(() => {
                    const ordered = groupByModality(p.models).flatMap((g) =>
                      g.models.map((m) => ({ id: m, modality: g.modality })),
                    );
                    return (expanded[p.id] ? ordered : ordered.slice(0, 12)).map((entry) => {
                      const m = entry.id;
                      const inUse = current?.providerId === p.id && current?.model === m;
                      const usable = chatCapable(entry.modality);
                      return (
                        <button
                          key={m}
                          className={`model-chip${inUse ? " active" : ""}${usable ? "" : " other"}`}
                          title={
                            inUse
                              ? "This chat is using this model"
                              : usable
                                ? "Use this model in the current chat"
                                : `${MODALITY_LABEL[entry.modality]} model — a chat cannot send to this one`
                          }
                          onClick={() => useInChat(p.id, m)}
                        >
                          {m}
                          {entry.modality !== "text" && (
                            <span className="chip-tag">{MODALITY_TAG[entry.modality]}</span>
                          )}
                        </button>
                      );
                    });
                  })()}
                  {/* Was a dead "+N more" label. With OpenRouter or Ollama Cloud
                      that hid most of the list behind nothing at all. */}
                  {p.models.length > 12 && (
                    <button className="link-btn" onClick={() => setExpanded((e) => ({ ...e, [p.id]: !e[p.id] }))}>
                      {expanded[p.id] ? "Show fewer" : `+${p.models.length - 12} more`}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </section>

      <section>
        <button className="link-btn settings-advanced-toggle" onClick={() => setShowColibri((v) => !v)}>
          {showColibri ? "Hide advanced" : "Advanced: Colibri (huge MoE models) ▾"}
        </button>
        {showColibri && (
          <>
            <h2>Huge MoE models — Colibri (SSD-streamed)</h2>
            <p className="hint">
              Colibri runs enormous Mixture-of-Experts models (e.g. GLM-5.2, 744B) on a normal machine by
              streaming experts from your SSD — a near-frontier open model on ~25 GB RAM. It's slow
              (seconds-to-minutes per token depending on your NVMe) but free and fully local. You run
              Colibri's OpenAI-compatible server; HarnessStation connects to it.
            </p>
            <details className="tool-msg" style={{ marginBottom: 10 }}>
              <summary>One-time setup (manual — ~370 GB download + a source build)</summary>
              <ol style={{ fontSize: 12, lineHeight: 1.6, paddingLeft: 18 }}>
                <li>Install a MinGW-w64 toolchain (e.g. <code>scoop install mingw</code> or portable w64devkit) and Python 3.</li>
                <li>Clone <code>github.com/JustVugg/colibri</code> and build: <code>cd c &amp;&amp; ./setup.sh</code>.</li>
                <li>Download the int4 weights (~370 GB) from Hugging Face (<code>mateogrgic/GLM-5.2-colibri-int4-with-int8-mtp</code>) to a fast SSD.</li>
                <li>Convert once: <code>coli convert --model D:\glm52_i4</code>.</li>
                <li>Serve: <code>python coli serve --model D:\glm52_i4</code> — note the port it prints.</li>
                <li>Put that server's URL below and click Connect.</li>
              </ol>
              <div className="provider-row" style={{ marginTop: 4 }}>
                <button className="link-btn" onClick={() => void openUrl("https://github.com/JustVugg/colibri")}>Colibri repo</button>
                <button className="link-btn" onClick={() => void openUrl("https://huggingface.co/mateogrgic/GLM-5.2-colibri-int4-with-int8-mtp")}>Model weights</button>
              </div>
            </details>
            <div className="provider-row">
              <input
                className="grow"
                value={colibriUrl}
                placeholder="Colibri server URL, e.g. http://localhost:8080/v1"
                onChange={(e) => setColibriUrl(e.target.value)}
              />
              <button className="btn primary" onClick={() => void connectColibri()}>
                Connect
              </button>
            </div>
          </>
        )}
      </section>

      <section>
        <h2>Local models (GGUF)</h2>
        <p className="hint">
          Run a model on your own machine. Already have Ollama, LM Studio, or llama.cpp running?
          Pull its models here:
        </p>
        <div className="provider-row" style={{ marginBottom: 10 }}>
          <button className="btn small" onClick={() => void importOllama()} title="List models from a running Ollama install and add them as chat providers">
            Import from Ollama
          </button>
          <button className="btn small" onClick={() => void importLmStudio()} title="List models from a running LM Studio server and add them as chat providers">
            Import from LM Studio
          </button>
          <button className="btn small" onClick={() => void importLlamaCpp()} title="List the model from a running llama.cpp llama-server (:8080) and add it as a chat provider">
            Import from llama.cpp
          </button>
        </div>
        <div className="load-opts">
          <label>
            Engine{" "}
            <select
              value={engineKind}
              onChange={(e) => setEngineKind(e.target.value as EngineKind)}
              title="Which llama.cpp build to run the model with"
            >
              {(["llama.cpp", "ik_llama"] as const).map((k) => (
                <option key={k} value={k}>
                  {ENGINE_LABEL[k]}
                </option>
              ))}
            </select>
          </label>
          <span className="hint">{ENGINE_BLURB[engineKind]}</span>
        </div>
        {!isIk(engineKind) && (
          <div className="load-opts">
            <span className="hint grow">
              {engines[0]
                ? `Installed: ${engineLabel(engines[0])}`
                : "Not installed yet. It downloads the first time you load a model."}
            </span>
            <button
              className="btn small"
              disabled={!!busy || !hw}
              onClick={() => void runUpdateEngine()}
              title="Download the newest llama.cpp build for this computer, if there's a newer one. New model families need it."
            >
              {engines[0] ? "Update engine" : "Install engine"}
            </button>
          </div>
        )}

        {isIk(engineKind) && (
          <div className="load-opts-advanced">
            <label>
              Build folder{" "}
              <input
                className="grow"
                placeholder={`path to ik_llama.cpp/${IK_BUILD_OUTPUT}`}
                value={ikPath}
                onChange={(e) => setIkPath(e.target.value)}
                onBlur={() => void verifyIk()}
              />
              <button className="btn small" onClick={() => void verifyIk()}>
                Check
              </button>
            </label>
            {ikExe !== null &&
              (ikExe ? (
                <p className="hint">Found <code>{ikExe}</code></p>
              ) : (
                <div className="error-banner" role="alert">
                  <span>No llama-server in that folder.</span>
                </div>
              ))}
            {/* ik_llama.cpp attaches no binaries to its releases and the README
                says to compile locally, so there is no download button to offer
                here — only the build, and the one flag that matters. Without
                -DGGML_NATIVE=ON the quantized CPU kernels fall back to a generic
                path and the fork loses the speed it exists for. */}
            <details>
              <summary className="link-btn">No build yet? Compile it</summary>
              <pre className="build-steps">
                {IK_BUILD_STEPS.map((line) => (
                  <div key={line}>{line}</div>
                ))}
              </pre>
              <p className="hint">
                Then point the box above at <code>{IK_BUILD_OUTPUT}</code> inside the clone. Needs
                git, cmake and a C++ compiler. <code>-DGGML_NATIVE=ON</code> is what turns on the
                quantized CPU kernels — without it the fork is no faster than upstream.
              </p>
            </details>
          </div>
        )}

        <div className="load-opts">
          <label>
            Context <input type="number" value={ctx} min={512} step={512} onChange={(e) => setCtx(Number(e.target.value) || 4096)} />
          </label>
          <label>
            GPU layers (-1 = all){" "}
            <input type="number" value={gpuLayers} min={-1} onChange={(e) => setGpuLayers(Number(e.target.value))} />
          </label>
          <button className="link-btn" onClick={() => setShowAdvanced((v) => !v)}>
            {showAdvanced ? "Hide advanced" : "Advanced ▾"}
          </button>
        </div>

        {showAdvanced && (
          <div className="load-opts-advanced">
            <label className="check">
              <input type="checkbox" checked={flashAttn} onChange={(e) => setFlashAttn(e.target.checked)} />
              Flash attention — faster, less memory (needs a recent engine)
            </label>
            <label className="check">
              <input type="checkbox" checked={mlock} onChange={(e) => setMlock(e.target.checked)} />
              Lock in RAM (no swap to disk) — needs enough RAM
            </label>
            <label className="check">
              <input type="checkbox" checked={mtp} onChange={(e) => setMtp(e.target.checked)} />
              Multi-token prediction — ~1.5–2x faster, no extra memory
            </label>
            {mtp && supportsMtpTuning(engineKind) && (
              <>
                <label>
                  Draft tokens{" "}
                  <input
                    type="number"
                    min={1}
                    max={8}
                    value={mtpDraft}
                    style={{ width: 60 }}
                    onChange={(e) => setMtpDraft(e.target.value)}
                  />
                  <span className="hint"> 2 for a dense model, 3 for MoE.</span>
                </label>
                <p className="hint">
                  Only works on a model built with MTP heads (its name usually says
                  “MTP”) and llama.cpp build 9200+. On any other model it does
                  nothing at all rather than failing, so if you see no speed-up,
                  that is why. The gain shows up on long replies, not short ones.
                </p>
              </>
            )}
            <label>
              MoE experts → RAM{" "}
              <input
                type="number"
                min={0}
                placeholder="off"
                value={cpuMoe}
                style={{ width: 70 }}
                onChange={(e) => setCpuMoe(e.target.value)}
              />
              <span className="hint"> 0 = all experts in RAM; N = first N layers. Runs big MoE models on a small GPU.</span>
            </label>
            <label>
              CPU threads{" "}
              <input
                type="number"
                min={1}
                placeholder={hw ? "auto" : ""}
                value={threads}
                style={{ width: 60 }}
                onChange={(e) => setThreads(e.target.value)}
              />
              <span className="hint"> Blank = engine default. Around your physical core count.</span>
            </label>

            {isIk(engineKind) && (
              <>
                <label className="check">
                  <input type="checkbox" checked={rtr} onChange={(e) => setRtr(e.target.checked)} />
                  Repack tensors on load (-rtr) — the fork's main CPU win
                </label>
                <p className="hint">
                  Rewrites weights into the layout the fast CPU kernels want. Costs load time and
                  turns off memory-mapping, so the whole model is read into RAM — leave it on unless
                  you are short of memory.
                </p>
                <label>
                  Expert reduction (-ser){" "}
                  <input
                    placeholder="off"
                    value={ser}
                    style={{ width: 70 }}
                    onChange={(e) => setSer(e.target.value)}
                  />
                  <span className="hint"> MoE only, as min,threshold — e.g. 5,1. Fewer experts per token: faster, slightly worse.</span>
                </label>
                <label>
                  Attention buffer MB (-amb){" "}
                  <input
                    type="number"
                    min={128}
                    placeholder="off"
                    value={amb}
                    style={{ width: 70 }}
                    onChange={(e) => setAmb(e.target.value)}
                  />
                  <span className="hint"> Caps attention scratch memory on long contexts. Under 128 is raised to 128.</span>
                </label>
              </>
            )}
          </div>
        )}
        {models.length === 0 && (
          <EmptyState
            icon={<IconBox size={22} />}
            title="No local models yet"
            hint="Download a model in Discover to run it on your own hardware."
            action={{ label: "Open Discover", onClick: () => setView("discover") }}
          />
        )}
        {models.map((m) => {
          const fit = hw ? fitFor(m.sizeMB, hw.total_ram_mb, hw.vram_mb) : null;
          // The filename is where NVFP4/MXFP4 shows up on third-party builds.
          const caveat = hw ? fitCaveat(m.file, hw.gpu_name) : null;
          const loaded = status.running && status.model === m.relPath;
          return (
            <div key={m.relPath} className="provider-card">
              <div className="provider-row">
                <div className="grow">
                  <b>{m.file}</b>
                  <div className="hint">
                    {m.publisher}/{m.model} · {(m.sizeMB / 1024).toFixed(1)} GB
                    {fit && <span className={`fit fit-${fit}`}> · {FIT_LABEL[fit]}</span>}
                    {caveat && <span className={`fit fit-tight`}> · {caveat}</span>}
                    {m.mmproj && <span title={m.mmproj.split("/").pop()}> · with its projector (sees and hears)</span>}
                  </div>
                </div>
                {loaded ? (
                  <button className="btn danger" onClick={() => void eject()}>
                    Eject
                  </button>
                ) : (
                  <button className="btn primary" disabled={!!busy} onClick={() => void load(m)}>
                    Load
                  </button>
                )}
                <button
                  className="icon-btn"
                  title="Delete model file"
                  onClick={async () => {
                    if (await confirmDialog(`Delete ${m.file} from disk?`, { danger: true })) {
                      // Its projector goes too, unless another model in the folder still uses it.
                      const orphan = m.mmproj && !models.some((o) => o !== m && o.mmproj === m.mmproj) ? m.mmproj : null;
                      void storage
                        .deleteLocalModel(m.relPath)
                        .then(() => (orphan ? storage.deleteLocalModel(orphan) : undefined))
                        .then(refresh);
                    }
                  }}
                >
                  <IconX size={11} />
                </button>
              </div>
            </div>
          );
        })}
      </section>
    </main>
  );
}
