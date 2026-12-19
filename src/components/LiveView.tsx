import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useStore } from "../lib/store";
import { isWeb } from "../lib/web";
import { os } from "../lib/platform";
import { modelChoices, isSelfHosted } from "../lib/setup";
import { chatCapable, classifyModel } from "../lib/modality";
import { capExceeded, recordUsage } from "../lib/budget";
import { speakQueued, stopSpeaking } from "../lib/tts";
import { browserStatus } from "../lib/browserTools";
import { estimateTokens } from "../lib/live/digest";
import { LiveSession, type ConfirmRequest, type LiveEvent, type LiveLogEntry, type LiveState } from "../lib/live/session";
import type { LiveModel, LiveSpeed, LiveTarget, LiveTargetKind } from "../lib/live/types";
import { PRACTICE_SRCDOC, PRACTICE_TASKS, startPracticeShop } from "../lib/live/practice";
import type { Provider, Settings } from "../lib/types";
import type { MicHandle, PcmPlayer } from "../lib/live/audio";
import type { LocalRealtime } from "../lib/live/models/discover";
import { LOCAL_PORT } from "../lib/local";
import { Spinner } from "./Loading";
import { IconMic, IconStop, IconX } from "./icons";

/**
 * Live: a model that watches the screen as it changes and acts on it, instead
 * of taking a screenshot, sending it, waiting, and clicking blind.
 *
 * The target (practice page, built-in browser, the user's Chrome, or a Windows
 * app) reports its controls as a short text list and sends only what changed;
 * the model stays connected (realtime voice models) or keeps the conversation
 * (any chat model), so each step costs a few lines instead of a picture. The
 * user stays in charge: touching the mouse or keyboard pauses it, new words
 * cut in, anything that pays, sends or deletes waits for a yes, and Escape
 * twice stops it.
 */

// ---------------------------------------------------------------- model choices

type ModelPick =
  | { kind: "openai"; provider: Provider; model: string; label: string }
  | { kind: "gemini"; provider: Provider; model: string; label: string }
  /** A model on this computer that hears and speaks, served by llama.cpp. */
  | { kind: "local"; baseUrl: string; model: string; name: string; label: string }
  | { kind: "chat"; provider: Provider; model: string; label: string; onDevice: boolean };

/** Nothing leaves the machine: no privacy prompt, no spending cap, no cost. */
const onThisComputer = (m: ModelPick) => m.kind === "local" || (m.kind === "chat" && m.onDevice);

const isOpenAI = (p: Provider) => /(^|\.)api\.openai\.com/i.test(safeHost(p.baseUrl));
const isGemini = (p: Provider) => /generativelanguage\.googleapis\.com/i.test(safeHost(p.baseUrl));

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function hasKey(p: Provider): boolean {
  return !!(p.apiKey?.trim() || (p.apiKeys ?? []).some((k) => k.trim()));
}

function keyOf(p: Provider): string {
  return p.apiKey?.trim() || (p.apiKeys ?? []).find((k) => k.trim())?.trim() || "";
}

const pickId = (m: ModelPick) => `${m.kind}:${m.kind === "local" ? m.baseUrl : m.provider.id}:${m.model}`;

/** Rough guess at which chat models take images, for the optional `look` tool. */
const VISION_RE = /gpt-4o|gpt-4\.1|gpt-5|o3|o4|claude|gemini|vision|[-_.]vl\b|vl[-_]|llava|pixtral|qwen.*vl|gemma-3|llama-4|mistral-(small|medium)/i;

function availableModels(
  settings: Settings,
  rtModels: { openai: string; gemini: string },
  localVoice: LocalRealtime[],
): ModelPick[] {
  // A voice model loaded on this computer goes first: loading one is a clear
  // signal, and it's free and private.
  const out: ModelPick[] = localVoice.map((l) => ({
    kind: "local",
    baseUrl: l.baseUrl,
    model: l.model,
    name: l.label,
    label: `Voice · On this computer (${l.label})`,
  }));
  for (const p of settings.providers) {
    if (!hasKey(p)) continue;
    if (isOpenAI(p)) out.push({ kind: "openai", provider: p, model: rtModels.openai, label: `Voice · OpenAI Realtime (${rtModels.openai})` });
    if (isGemini(p)) out.push({ kind: "gemini", provider: p, model: rtModels.gemini, label: `Voice · Gemini Live (${rtModels.gemini})` });
  }
  const byId = new Map(settings.providers.map((p) => [p.id, p]));
  for (const c of modelChoices(settings)) {
    const p = byId.get(c.providerId);
    if (!p || !chatCapable(classifyModel(c.model))) continue;
    out.push({
      kind: "chat",
      provider: p,
      model: c.model,
      label: `${c.label} · ${c.where}`,
      onDevice: p.kind === "webllm" || isSelfHosted(p.baseUrl),
    });
  }
  return out;
}

async function buildModel(m: ModelPick): Promise<LiveModel> {
  if (m.kind === "local") {
    const { createLocalRealtime } = await import("../lib/live/models/openaiRealtime");
    return createLocalRealtime({ baseUrl: m.baseUrl, model: m.model, label: m.name });
  }
  if (m.kind === "openai") {
    const { createOpenAIRealtime } = await import("../lib/live/models/openaiRealtime");
    return createOpenAIRealtime({ apiKey: keyOf(m.provider), model: m.model, baseUrl: m.provider.baseUrl });
  }
  if (m.kind === "gemini") {
    const { createGeminiLive } = await import("../lib/live/models/geminiLive");
    return createGeminiLive({ apiKey: keyOf(m.provider), model: m.model });
  }
  const { createCascadedModel } = await import("../lib/live/models/cascaded");
  return createCascadedModel({ provider: m.provider, model: m.model, vision: VISION_RE.test(m.model) });
}

// ---------------------------------------------------------------- targets

interface TargetDef {
  kind: LiveTargetKind;
  label: string;
  hint: string;
}

function targetDefs(): TargetDef[] {
  const out: TargetDef[] = [
    { kind: "practice", label: "Practice", hint: "A pretend shop to try it on. Nothing here is real." },
  ];
  if (!isWeb()) {
    out.push({ kind: "inapp", label: "Built-in browser", hint: "A browser inside this app. Its sign-ins stay here." });
    out.push({ kind: "extension", label: "Your Chrome", hint: "The tab in front in Chrome or Edge, through the bridge extension." });
    if (os() === "windows") {
      out.push({ kind: "desktop", label: "Windows apps", hint: "The app window in front of you, read through Windows accessibility." });
    }
  }
  return out;
}

const SPEEDS: { id: LiveSpeed; label: string; hint: string }[] = [
  { id: "deliberate", label: "Careful", hint: "Shows each step for a moment before doing it" },
  { id: "normal", label: "Normal", hint: "A short highlight before each step" },
  { id: "instant", label: "Fast", hint: "No pause between steps" },
];

const STATE_LABEL: Record<LiveState, string> = {
  idle: "Ready",
  connecting: "Connecting…",
  listening: "Listening",
  thinking: "Working…",
  acting: "Doing it…",
  confirming: "Needs your OK",
  paused: "Paused",
  stopped: "Stopped",
};

// ---------------------------------------------------------------- feed

type FeedItem =
  | { id: string; kind: "user"; text: string; final: boolean }
  | { id: string; kind: "assistant"; text: string; done: boolean }
  | { id: string; kind: "action"; entry: LiveLogEntry }
  | { id: string; kind: "notice" | "error"; text: string };

const ACTION_MARK: Record<LiveLogEntry["status"], string> = {
  running: "…",
  waiting: "?",
  done: "✓",
  failed: "✗",
  blocked: "⛔",
  declined: "–",
  skipped: "↷",
};

let feedSeq = 0;
const fid = () => `f${++feedSeq}`;

const PRIVACY_KEY = "hs-live-privacy-ok";
function privacyAccepted(): boolean {
  try {
    return localStorage.getItem(PRIVACY_KEY) === "1";
  } catch {
    return false;
  }
}
function acceptPrivacy(): void {
  try {
    localStorage.setItem(PRIVACY_KEY, "1");
  } catch {
    /* private window: ask again next time */
  }
}

// ---------------------------------------------------------------- view

export function LiveView() {
  const settings = useStore((s) => s.settings);
  const setView = useStore((s) => s.setView);

  const targets = useMemo(targetDefs, []);
  const [targetKind, setTargetKind] = useState<LiveTargetKind>("practice");
  const [rtModels, setRtModels] = useState({ openai: "", gemini: "" });
  useEffect(() => {
    void import("../lib/live/models/discover").then((m) => setRtModels({ ...m.DEFAULT_REALTIME_MODEL }));
  }, []);
  // Voice models running on this computer: the app's own llama-server, plus any
  // local server set up as a provider. Asked again whenever the providers
  // change (loading a model in My Models registers it).
  const [localVoice, setLocalVoice] = useState<LocalRealtime[]>([]);
  useEffect(() => {
    if (isWeb()) return;
    let alive = true;
    const bases = [
      `http://127.0.0.1:${LOCAL_PORT}/v1`,
      ...settings.providers.filter((p) => p.kind === "openai-compatible" && isSelfHosted(p.baseUrl)).map((p) => p.baseUrl),
    ];
    void import("../lib/live/models/discover")
      .then((m) => m.findLocalRealtime(bases))
      .then((found) => {
        if (alive) setLocalVoice(found);
      });
    return () => {
      alive = false;
    };
  }, [settings.providers]);
  const models = useMemo(
    () => (rtModels.openai ? availableModels(settings, rtModels, localVoice) : []),
    [settings, rtModels, localVoice],
  );
  const [modelId, setModelId] = useState("");
  const model = models.find((m) => pickId(m) === modelId) ?? models[0];

  const [speed, setSpeed] = useState<LiveSpeed>("normal");
  const [spoken, setSpoken] = useState(true);
  const [voice, setVoice] = useState("");
  const [voices, setVoices] = useState<string[]>([]);
  const [startUrl, setStartUrl] = useState("https://duckduckgo.com");

  const [state, setState] = useState<LiveState>("idle");
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest | null>(null);
  const [seen, setSeen] = useState<{ text: string; kind: string; nodes: number } | null>(null);
  const [tokens, setTokens] = useState({ input: 0, output: 0 });
  const [screenText, setScreenText] = useState({ sentChars: 0, sends: 0 });
  const [input, setInput] = useState("");
  const [micOn, setMicOn] = useState(false);
  const [level, setLevel] = useState(0);
  const [askPrivacy, setAskPrivacy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [extension, setExtension] = useState<{ connected: boolean } | null>(null);
  const [showSeen, setShowSeen] = useState(false);

  const sessionRef = useRef<LiveSession | null>(null);
  /** Which start the events belong to: a stopped session's last words still show, an old one's don't. */
  const runRef = useRef(0);
  const targetRef = useRef<LiveTarget | null>(null);
  const modelRef = useRef<LiveModel | null>(null);
  const micRef = useRef<MicHandle | null>(null);
  const playerRef = useRef<PcmPlayer | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const pickRef = useRef<ModelPick | undefined>(undefined);
  const spokenRef = useRef(spoken);
  spokenRef.current = spoken;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const running = state !== "idle" && state !== "stopped";
  const realtime = model?.kind === "openai" || model?.kind === "gemini" || model?.kind === "local";

  // Voices for the realtime models.
  useEffect(() => {
    // A local model speaks in the one voice it was trained with.
    if (!model || model.kind === "chat" || model.kind === "local") {
      setVoices([]);
      return;
    }
    let alive = true;
    void (model.kind === "openai"
      ? import("../lib/live/models/openaiRealtime").then((m) => m.OPENAI_VOICES)
      : import("../lib/live/models/geminiLive").then((m) => m.GEMINI_VOICES)
    ).then((v) => {
      if (!alive) return;
      setVoices(v);
      setVoice((cur) => (v.includes(cur) ? cur : v[0]));
    });
    return () => {
      alive = false;
    };
  }, [model?.kind]);

  // Extension status, while it's the chosen target.
  useEffect(() => {
    if (targetKind !== "extension") return;
    const poll = () => void browserStatus().then(setExtension);
    poll();
    const t = setInterval(poll, 2000);
    return () => clearInterval(t);
  }, [targetKind]);

  // The built-in browser is a native pane floating over the window: keep it on
  // the slot, and out of the way whenever this target isn't showing.
  const [paneOpen, setPaneOpen] = useState(false);
  useEffect(() => {
    if (isWeb()) return;
    if (targetKind !== "inapp") {
      void invoke("inapp_hide").catch(() => {});
      return;
    }
    void invoke<{ open: boolean }>("inapp_status")
      .then((s) => {
        setPaneOpen(!!s.open);
        if (s.open) void invoke("inapp_show").catch(() => {});
      })
      .catch(() => {});
  }, [targetKind]);
  useEffect(() => {
    if (targetKind !== "inapp" || !paneOpen) return;
    const sync = () => {
      const r = slotRef.current?.getBoundingClientRect();
      if (!r) return;
      void invoke("inapp_bounds", { x: r.left, y: r.top, width: Math.max(1, r.width), height: Math.max(1, r.height) }).catch(() => {});
    };
    sync();
    const ro = new ResizeObserver(sync);
    if (slotRef.current) ro.observe(slotRef.current);
    window.addEventListener("resize", sync);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [targetKind, paneOpen]);

  const openPane = useCallback(async (raw: string) => {
    const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const r = slotRef.current?.getBoundingClientRect();
    await invoke("inapp_open", {
      url,
      x: r?.left ?? 0,
      y: r?.top ?? 0,
      width: Math.max(1, r?.width ?? 800),
      height: Math.max(1, r?.height ?? 600),
    });
    setPaneOpen(true);
  }, []);

  // ---------------------------------------------------------------- events

  const push = useCallback((item: FeedItem) => setFeed((f) => [...f.slice(-300), item]), []);

  const onEvent = useCallback(
    (e: LiveEvent) => {
      switch (e.type) {
        case "state":
          setState(e.state);
          if (e.state !== "confirming") setConfirmReq(null);
          if (e.state === "stopped") {
            // It can stop by itself (Escape twice, idle, the model hanging up,
            // a spend cap): let go of the microphone and the speakers too.
            sessionRef.current = null;
            micRef.current?.stop();
            micRef.current = null;
            setMicOn(false);
            setLevel(0);
            playerRef.current?.close();
            playerRef.current = null;
            void stopSpeaking();
          }
          break;
        case "user":
          setFeed((f) => {
            const last = f[f.length - 1];
            if (last?.kind === "user" && !last.final) return [...f.slice(0, -1), { ...last, text: e.text, final: e.final }];
            return [...f, { id: fid(), kind: "user", text: e.text, final: e.final }];
          });
          break;
        case "assistant":
          setFeed((f) => {
            const last = f[f.length - 1];
            if (last?.kind === "assistant" && !last.done) return [...f.slice(0, -1), { ...last, text: last.text + e.delta }];
            return [...f, { id: fid(), kind: "assistant", text: e.delta, done: false }];
          });
          break;
        case "assistant-done": {
          setFeed((f) => {
            let i = f.length - 1;
            while (i >= 0 && !(f[i].kind === "assistant" && !(f[i] as Extract<FeedItem, { kind: "assistant" }>).done)) i--;
            if (i < 0) return e.text.trim() ? [...f, { id: fid(), kind: "assistant", text: e.text, done: true }] : f;
            const cur = f[i] as Extract<FeedItem, { kind: "assistant" }>;
            const next = [...f];
            next[i] = { ...cur, text: e.text.trim() ? e.text : cur.text, done: true };
            return next;
          });
          // Text models: read the reply aloud with the app's own voice.
          const m = modelRef.current;
          if (spokenRef.current && m && !m.audioIn && e.text.trim()) speakQueued(e.text, settingsRef.current);
          break;
        }
        case "screen":
          if (e.sent) {
            setSeen({ text: e.sent.text, kind: e.sent.kind, nodes: e.snapshot.nodes.length });
            setScreenText((s) => ({ sentChars: s.sentChars + e.sent!.text.length, sends: s.sends + 1 }));
          }
          // The address bar follows the page the model went to, unless the
          // user is typing a new address into it.
          if (
            targetRef.current?.kind === "inapp" &&
            /^https?:\/\//i.test(e.snapshot.url ?? "") &&
            document.activeElement !== addressRef.current
          ) {
            setStartUrl(e.snapshot.url!);
          }
          break;
        case "action":
          setFeed((f) => {
            const i = f.findIndex((x) => x.kind === "action" && x.entry.id === e.entry.id);
            if (i < 0) return [...f, { id: fid(), kind: "action", entry: e.entry }];
            const next = [...f];
            next[i] = { ...(next[i] as Extract<FeedItem, { kind: "action" }>), entry: e.entry };
            return next;
          });
          break;
        case "confirm":
          setConfirmReq(e.request);
          break;
        case "audio":
          playerRef.current?.play(e.pcm, e.rate);
          break;
        case "barge-in":
          playerRef.current?.stop();
          void stopSpeaking();
          break;
        case "usage": {
          setTokens(e.total);
          const p = pickRef.current;
          if (p && p.kind !== "local") recordUsage(p.provider.id, p.model, e.usage.input, e.usage.output);
          // Nothing is spent on this computer, so a cap reached elsewhere doesn't stop it.
          if (p && onThisComputer(p)) break;
          const s = settingsRef.current;
          const capped = capExceeded(s.dailyCapUsd, s.monthlyCapUsd);
          if (capped) void sessionRef.current?.stop(capped);
          break;
        }
        case "notice":
          push({ id: fid(), kind: "notice", text: e.text });
          break;
        case "error":
          push({ id: fid(), kind: "error", text: e.message });
          break;
      }
    },
    [push],
  );

  // Keep the newest line in view.
  useEffect(() => {
    const el = feedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [feed, confirmReq]);

  // ---------------------------------------------------------------- start / stop

  const stopMic = useCallback(() => {
    micRef.current?.stop();
    micRef.current = null;
    setMicOn(false);
    setLevel(0);
  }, []);

  const teardown = useCallback(() => {
    stopMic();
    playerRef.current?.close();
    playerRef.current = null;
    void stopSpeaking();
  }, [stopMic]);

  const stop = useCallback(
    async (reason?: string) => {
      const s = sessionRef.current;
      sessionRef.current = null;
      teardown();
      if (s) await s.stop(reason);
      setState("stopped");
    },
    [teardown],
  );

  // Leaving the view ends the session: the practice page and the pane go with it.
  useEffect(
    () => () => {
      const s = sessionRef.current;
      sessionRef.current = null;
      micRef.current?.stop();
      playerRef.current?.close();
      void stopSpeaking();
      void s?.stop();
      void invoke("inapp_hide").catch(() => {});
    },
    [],
  );

  const startMic = useCallback(async () => {
    const m = modelRef.current;
    if (!m?.audioIn || micRef.current) return;
    try {
      const { startMic: open } = await import("../lib/live/audio");
      micRef.current = await open({
        rate: m.inputRate,
        onChunk: (pcm) => sessionRef.current?.sendAudio(pcm),
        onSpeechStart: () => sessionRef.current?.userSpeaking(),
        onSpeechEnd: () => sessionRef.current?.endAudio(),
        onLevel: (l) => setLevel(l),
      });
      setMicOn(true);
    } catch (e) {
      push({ id: fid(), kind: "error", text: `The microphone didn't start: ${(e as Error)?.message || e}. You can still type.` });
    }
  }, [push]);

  const start = useCallback(
    async (skipPrivacy = false) => {
      const pick = model;
      if (!pick || starting || running) return;
      if (!skipPrivacy && !onThisComputer(pick) && !privacyAccepted()) {
        setAskPrivacy(true);
        return;
      }
      const capped = capExceeded(settings.dailyCapUsd, settings.monthlyCapUsd);
      if (capped && !onThisComputer(pick)) {
        push({ id: fid(), kind: "error", text: capped });
        return;
      }
      setStarting(true);
      setFeed([]);
      setTokens({ input: 0, output: 0 });
      setScreenText({ sentChars: 0, sends: 0 });
      setSeen(null);
      try {
        let target: LiveTarget;
        if (targetKind === "practice") {
          const { createPracticeTarget } = await import("../lib/live/targets/practice");
          target = createPracticeTarget(() => frameRef.current);
        } else if (targetKind === "inapp") {
          const status = await invoke<{ open: boolean }>("inapp_status").catch(() => ({ open: false }));
          if (!status.open) await openPane(startUrl);
          const { createInAppTarget } = await import("../lib/live/targets/inapp");
          target = createInAppTarget();
        } else if (targetKind === "extension") {
          const st = await browserStatus();
          if (!st.connected) throw new Error("The browser extension isn't connected. Set it up from the Browser page first.");
          const { createExtensionTarget } = await import("../lib/live/targets/extension");
          target = createExtensionTarget();
        } else {
          const { createDesktopTarget } = await import("../lib/live/targets/desktop");
          target = createDesktopTarget();
          push({ id: fid(), kind: "notice", text: "Starting the Windows helper. The first start takes a few seconds." });
        }
        const lm = await buildModel(pick);
        targetRef.current = target;
        modelRef.current = lm;
        pickRef.current = pick;
        if (lm.audioIn && spoken) {
          const { createPlayer } = await import("../lib/live/audio");
          playerRef.current = createPlayer();
        }
        const run = ++runRef.current;
        const session = new LiveSession({
          target,
          model: lm,
          speed,
          spoken: spoken && lm.audioIn,
          voice: voice || undefined,
          onEvent: (e) => {
            if (runRef.current === run) onEvent(e);
          },
        });
        sessionRef.current = session;
        await session.start();
        if (runRef.current !== run || sessionRef.current !== session) return;
        push({
          id: fid(),
          kind: "notice",
          text: lm.audioIn
            ? "Live. Talk or type. Move the mouse or press a key on the page to take over; press Escape twice to stop."
            : "Live. Type what to do. Move the mouse or press a key on the page to take over; press Escape twice to stop.",
        });
        if (lm.audioIn) void startMic();
        inputRef.current?.focus();
      } catch (e) {
        const msg = (e as Error)?.message || String(e);
        push({ id: fid(), kind: "error", text: msg });
        const s = sessionRef.current;
        sessionRef.current = null;
        teardown();
        await s?.stop().catch(() => {});
        setState("stopped");
      } finally {
        setStarting(false);
      }
    },
    [model, starting, running, settings, targetKind, startUrl, openPane, spoken, speed, voice, onEvent, push, startMic, teardown],
  );

  const send = useCallback(
    (text?: string) => {
      const t = (text ?? input).trim();
      if (!t) return;
      const s = sessionRef.current;
      if (!s) {
        setInput(t);
        return;
      }
      s.say(t);
      setInput("");
    },
    [input],
  );

  const answer = useCallback((yes: boolean) => {
    const s = sessionRef.current;
    if (s && confirmReq) s.confirm(confirmReq.id, yes);
  }, [confirmReq]);

  useEffect(() => {
    sessionRef.current?.setSpeed(speed);
  }, [speed]);

  // Keys: Enter/Escape answer a pending question; Escape twice stops.
  useEffect(() => {
    let lastEsc = 0;
    const onKey = (e: KeyboardEvent) => {
      if (!sessionRef.current) return;
      if (e.key === "Escape") {
        const now = Date.now();
        if (now - lastEsc < 700) {
          lastEsc = 0;
          void stop("Stopped: Escape pressed twice.");
          return;
        }
        lastEsc = now;
        if (confirmReq) {
          e.preventDefault();
          answer(false);
        }
        return;
      }
      if (e.key === "Enter" && confirmReq && !(e.target instanceof HTMLInputElement && e.target.value.trim())) {
        e.preventDefault();
        answer(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmReq, answer, stop]);

  // ---------------------------------------------------------------- render

  if (!models.length && rtModels.openai) {
    return (
      <main className="live-view">
        <div className="settings-header">
          <h1>Live</h1>
        </div>
        <div className="live-empty">
          <p>Live needs a model to talk to.</p>
          <p className="hint">
            Add an OpenAI or Google key for the fastest, voice-first version, or any chat model, including one
            running on this computer.
          </p>
          <button className="btn primary" onClick={() => setView("settings")}>
            Add a model
          </button>
        </div>
      </main>
    );
  }

  const targetDef = targets.find((t) => t.kind === targetKind) ?? targets[0];
  const tokensPerScreenshot = 1105;
  const textTokens = estimateTokens("x".repeat(screenText.sentChars));
  const avgText = screenText.sends ? Math.round(textTokens / screenText.sends) : 0;

  return (
    <main className="live-view">
      <div className="settings-header live-head">
        <div>
          <h1>Live</h1>
          <p className="hint live-sub">
            It watches the screen as it changes and acts as you talk. No screenshots back and forth.
          </p>
        </div>
        <div className={`live-state live-state-${state}`} role="status" aria-live="polite">
          <span className="live-dot" aria-hidden="true" />
          {starting ? "Starting…" : STATE_LABEL[state]}
        </div>
      </div>

      {/* ---------- setup ---------- */}
      <div className="live-setup">
        <div className="live-row">
          <span className="live-label">Work in</span>
          <div className="seg live-seg" role="radiogroup" aria-label="Where it works">
            {targets.map((t) => (
              <button
                key={t.kind}
                role="radio"
                aria-checked={targetKind === t.kind}
                className={`seg-btn ${targetKind === t.kind ? "active" : ""}`}
                disabled={running || starting}
                onClick={() => setTargetKind(t.kind)}
                title={t.hint}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
        <div className="live-row">
          <label className="live-label" htmlFor="live-model">
            Model
          </label>
          <select
            id="live-model"
            className="live-select"
            value={model ? pickId(model) : ""}
            disabled={running || starting}
            onChange={(e) => setModelId(e.target.value)}
          >
            {models.some((m) => m.kind !== "chat") && (
              <optgroup label="Talk to it (fastest)">
                {models.filter((m) => m.kind !== "chat").map((m) => (
                  <option key={pickId(m)} value={pickId(m)}>
                    {m.label}
                  </option>
                ))}
              </optgroup>
            )}
            {models.some((m) => m.kind === "chat") && (
              <optgroup label="Type to it (any chat model)">
                {models.filter((m) => m.kind === "chat").map((m) => (
                  <option key={pickId(m)} value={pickId(m)}>
                    {m.label}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          {voices.length > 0 && (
            <select
              className="live-select live-voice"
              aria-label="Voice"
              value={voice}
              disabled={running || starting}
              onChange={(e) => setVoice(e.target.value)}
            >
              {voices.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="live-row">
          <span className="live-label">Pace</span>
          <div className="seg live-seg" role="radiogroup" aria-label="Pace">
            {SPEEDS.map((s) => (
              <button
                key={s.id}
                role="radio"
                aria-checked={speed === s.id}
                className={`seg-btn ${speed === s.id ? "active" : ""}`}
                onClick={() => setSpeed(s.id)}
                title={s.hint}
              >
                {s.label}
              </button>
            ))}
          </div>
          <label className="live-check">
            <input type="checkbox" checked={spoken} disabled={running || starting} onChange={(e) => setSpoken(e.target.checked)} />
            Speak replies
          </label>
        </div>
        <div className="live-row live-actions">
          {!running ? (
            <button className="btn primary live-go" disabled={starting || !model} onClick={() => void start()}>
              {starting ? <Spinner size={13} /> : null}
              {starting ? "Starting…" : "Start"}
            </button>
          ) : (
            <>
              <button className="btn danger live-go" onClick={() => void stop("Stopped.")}>
                <IconStop size={13} /> Stop
              </button>
              {state === "paused" ? (
                <button className="btn" onClick={() => sessionRef.current?.resume()}>
                  Resume
                </button>
              ) : (
                <button className="btn" onClick={() => sessionRef.current?.pause()}>
                  Pause
                </button>
              )}
            </>
          )}
          <span className="hint live-target-hint">{targetDef.hint}</span>
        </div>
      </div>

      {askPrivacy && (
        <div className="live-card live-privacy" role="dialog" aria-label="Before you start">
          <b>Before you start</b>
          <p>
            While Live is on, the names and contents of the buttons, links and fields on the screen are sent to{" "}
            {(model && model.kind !== "local" && model.provider.name) || "the model's service"} as text, along with what you say. Password fields are
            never read. Pictures are sent only if the model asks to look, and you'll see it in the log.
          </p>
          <div className="live-card-actions">
            <button
              className="btn primary"
              onClick={() => {
                acceptPrivacy();
                setAskPrivacy(false);
                void start(true);
              }}
            >
              OK, start
            </button>
            <button className="btn" onClick={() => setAskPrivacy(false)}>
              Not now
            </button>
          </div>
        </div>
      )}

      {/* ---------- stage + conversation ---------- */}
      <div className="live-body">
        <section className="live-stage" aria-label="What it works on">
          {targetKind === "practice" && (
            <iframe
              ref={frameRef}
              className="live-frame"
              title="Practice shop"
              srcDoc={PRACTICE_SRCDOC}
              onLoad={(e) => startPracticeShop(e.currentTarget)}
              sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
            />
          )}
          {targetKind === "inapp" && (
            <>
              <div className="live-urlbar">
                <input
                  ref={addressRef}
                  value={startUrl}
                  aria-label="Address"
                  placeholder="https://…"
                  onChange={(e) => setStartUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void openPane(startUrl).catch((err) => push({ id: fid(), kind: "error", text: String(err) }));
                  }}
                />
                <button
                  className="btn"
                  onClick={() => void openPane(startUrl).catch((err) => push({ id: fid(), kind: "error", text: String(err) }))}
                >
                  Go
                </button>
              </div>
              <div className="live-slot" ref={slotRef}>
                {!paneOpen && <p className="hint">The page opens here when you press Go or Start.</p>}
              </div>
            </>
          )}
          {targetKind === "extension" && (
            <div className="live-card live-ext">
              <div className="live-ext-status">
                <span className={`conn-dot ${extension?.connected ? "on" : ""}`} aria-hidden="true" />
                <b>{extension?.connected ? "Chrome is connected" : "Chrome isn't connected"}</b>
              </div>
              <p className="hint">
                Live works in whichever tab is in front, with the sign-ins you already have there. Keep this window
                beside Chrome so you can see both.
              </p>
              {!extension?.connected && (
                <button className="btn" onClick={() => setView("browser")}>
                  Set up the extension
                </button>
              )}
            </div>
          )}
          {targetKind === "desktop" && (
            <div className="live-card live-ext">
              <b>Works in the window in front of you</b>
              <p className="hint">
                Start, then click the app you want help with. HarnessStation's own windows are skipped, so you can come
                back here to talk or type. Apps run as administrator can't be read, and a few apps show nothing to
                read; then the model can ask to look instead.
              </p>
              {running && targetRef.current?.kind === "desktop" && (
                <DesktopWindowPicker target={targetRef.current} ready={state !== "connecting"} />
              )}
            </div>
          )}
        </section>

        <section className="live-talk" aria-label="Conversation">
          <div className="live-feed" ref={feedRef} aria-live="polite">
            {!feed.length && (
              <div className="live-feed-empty">
                {targetKind === "practice" ? (
                  <>
                    <p className="hint">Try one of these once it's started:</p>
                    <div className="live-chips">
                      {PRACTICE_TASKS.map((t) => (
                        <button key={t} className="live-chip" onClick={() => (running ? send(t) : setInput(t))}>
                          {t}
                        </button>
                      ))}
                    </div>
                  </>
                ) : (
                  <p className="hint">Press Start, then say or type what you'd like done.</p>
                )}
              </div>
            )}
            {feed.map((item) => (
              <FeedRow key={item.id} item={item} />
            ))}
            {confirmReq && (
              <div className="live-card live-confirm" role="alertdialog" aria-label="Allow this step?">
                <b>Allow this?</b>
                <p>{confirmReq.text}</p>
                <p className="hint">{confirmReq.reason}</p>
                <div className="live-card-actions">
                  <button className="btn primary" onClick={() => answer(true)}>
                    Yes, do it <kbd>Enter</kbd>
                  </button>
                  <button className="btn" onClick={() => answer(false)}>
                    No <kbd>Esc</kbd>
                  </button>
                </div>
              </div>
            )}
          </div>

          {running && targetKind === "practice" && feed.length > 0 && feed.length < 4 && (
            <div className="live-chips live-chips-inline">
              {PRACTICE_TASKS.map((t) => (
                <button key={t} className="live-chip" onClick={() => send(t)}>
                  {t}
                </button>
              ))}
            </div>
          )}

          <form
            className="live-composer"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            {realtime && running && (
              <button
                type="button"
                className={`btn live-mic ${micOn ? "on" : ""}`}
                aria-pressed={micOn}
                aria-label={micOn ? "Turn the microphone off" : "Turn the microphone on"}
                onClick={() => (micOn ? stopMic() : void startMic())}
              >
                <IconMic size={14} />
                <span className="live-meter" aria-hidden="true">
                  <span style={{ transform: `scaleX(${Math.min(1, level * 8)})` }} />
                </span>
              </button>
            )}
            <input
              ref={inputRef}
              className="live-input"
              value={input}
              aria-label="Tell it what to do"
              placeholder={running ? (realtime ? "Talk, or type here…" : "Type what to do…") : "What should it do? Press Start first."}
              onChange={(e) => setInput(e.target.value)}
            />
            <button className="btn primary" type="submit" disabled={!running || !input.trim()}>
              Send
            </button>
          </form>

          <div className="live-foot">
            <button className="link-btn" onClick={() => setShowSeen((v) => !v)} aria-expanded={showSeen}>
              {showSeen ? "Hide what it sees" : "What it sees"}
            </button>
            {screenText.sends > 0 && (
              <span className="hint">
                Screen as text: ~{avgText.toLocaleString()} tokens per update, vs ~{tokensPerScreenshot.toLocaleString()} for a
                screenshot
              </span>
            )}
            {(tokens.input > 0 || tokens.output > 0) && (
              <span className="hint">
                Used {tokens.input.toLocaleString()} in / {tokens.output.toLocaleString()} out
              </span>
            )}
          </div>
          {showSeen && (
            <div className="live-seen">
              {seen ? (
                <>
                  <div className="hint">
                    Last {seen.kind === "full" ? "whole screen" : "change"} sent: {seen.nodes} things on screen, ~
                    {estimateTokens(seen.text)} tokens
                  </div>
                  <pre>{seen.text}</pre>
                </>
              ) : (
                <p className="hint">Nothing sent yet. When it starts, this shows the exact text the model gets.</p>
              )}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

function FeedRow({ item }: { item: FeedItem }) {
  switch (item.kind) {
    case "user":
      return <div className={`live-msg live-user ${item.final ? "" : "partial"}`}>{item.text}</div>;
    case "assistant":
      return <div className="live-msg live-assistant">{item.text || "…"}</div>;
    case "action": {
      const e = item.entry;
      return (
        <div className={`live-act live-act-${e.status}`} title={e.detail}>
          <span className="live-act-mark" aria-hidden="true">
            {ACTION_MARK[e.status]}
          </span>
          <span className="live-act-text">{e.text}</span>
          {e.detail && e.status !== "done" && <span className="live-act-detail">{e.detail}</span>}
          {typeof e.ms === "number" && e.status === "done" && <span className="live-act-ms">{(e.ms / 1000).toFixed(1)}s</span>}
        </div>
      );
    }
    case "notice":
      return <div className="live-notice">{item.text}</div>;
    case "error":
      return (
        <div className="live-notice live-error" role="alert">
          <IconX size={11} /> {item.text}
        </div>
      );
  }
}

/** Which window the desktop target works in. */
function DesktopWindowPicker({ target, ready }: { target: LiveTarget; ready: boolean }) {
  const [list, setList] = useState<{ title: string; app?: string }[]>([]);
  const [pinned, setPinned] = useState("");
  const t = target as LiveTarget & {
    windows?: () => Promise<{ title: string; app?: string }[]>;
    pin?: (title: string | null) => Promise<{ ok: boolean; error?: string }>;
  };
  const refresh = useCallback(() => {
    void t.windows?.().then(setList).catch(() => {});
  }, [t]);
  // The picker shows while the helper is still starting, when it can't list
  // anything yet; load once it's up, or the first open shows an empty list.
  useEffect(() => {
    if (ready) refresh();
  }, [refresh, ready]);
  if (!t.windows || !t.pin) return null;
  return (
    <div className="live-row">
      <select
        className="live-select"
        aria-label="Window"
        value={pinned}
        onFocus={refresh}
        onChange={(e) => {
          const v = e.target.value;
          setPinned(v);
          void t.pin!(v || null);
        }}
      >
        <option value="">Whichever window is in front</option>
        {list.map((w) => (
          <option key={`${w.app}:${w.title}`} value={w.title}>
            {w.title}
            {w.app ? ` (${w.app})` : ""}
          </option>
        ))}
      </select>
    </div>
  );
}
