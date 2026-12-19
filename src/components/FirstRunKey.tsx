import { useState } from "react";
import { useStore } from "../lib/store";
import { toast } from "../lib/toast";
import { hasWebGPU, isWeb } from "../lib/web";
import { WEBLLM_MODELS, preloadWebLLM } from "../lib/providers/webllm";
import { verifyProvider } from "../lib/providers";
import { CLOUD_PROVIDERS } from "../lib/catalog";
import {
  KEY_SERVICES,
  defaultModel,
  detectKeyService,
  explainKeyError,
  modelLabel,
  pickModels,
  type KeyService,
} from "../lib/setup";
import type { Provider } from "../lib/types";
import { useModal } from "../lib/useModal";
import { IconChevron, IconCpu, IconExternal, IconKey, IconSparkle, IconX } from "./icons";

const GEMINI_KEY_URL = "https://aistudio.google.com/apikey";

/**
 * Getting a newcomer to their first answer.
 *
 * Three ways in, as cards, ordered by how little they ask of the person:
 *
 *   - Run a free model on this device. In a browser with WebGPU it's one click.
 *     On desktop it opens the local-model catalog, which downloads and starts one.
 *   - Connect Google Gemini. Free with a Google account, three steps, each one
 *     named. It's the free hosted option whose API answers a browser tab
 *     directly, so it works in the web build with no proxy.
 *   - Paste a key from anywhere. Its shape says which service it's for, so
 *     nobody has to know what "provider" means first.
 *
 * Every key is checked before it's saved, and a failure comes back as one
 * plain sentence, not a JSON body.
 *
 * The same card appears in the empty chat and in the dialog that Send opens
 * when nothing is connected yet. The component keeps its old name because the
 * chat imports it under that name.
 */
export function FirstRunKey({ onDone }: { onDone?: () => void } = {}) {
  const { saveSettings, updateChat, setView } = useStore();
  const [open, setOpen] = useState<"gemini" | "key" | null>(null);
  const [webBusy, setWebBusy] = useState(false);
  const [webProgress, setWebProgress] = useState(0);
  const webGpu = isWeb() && hasWebGPU();
  const tiny = WEBLLM_MODELS[0];

  const runInBrowser = async () => {
    setWebBusy(true);
    setWebProgress(0);
    try {
      await preloadWebLLM(tiny.id, (pct) => setWebProgress(pct));
      const next = structuredClone(useStore.getState().settings);
      if (!next.providers.some((p) => p.id === "webllm")) {
        next.providers.unshift({
          id: "webllm",
          name: "In-browser (WebGPU)",
          kind: "webllm",
          baseUrl: "",
          apiKey: "",
          models: WEBLLM_MODELS.map((m) => m.id),
        });
        await saveSettings(next);
      }
      updateChat({ providerId: "webllm", model: tiny.id });
      toast.success(`${tiny.label} is ready. Ask it anything.`);
      onDone?.();
    } catch (e) {
      toast.error(`Couldn't start the on-device AI: ${(e as Error).message || String(e)}`);
    } finally {
      setWebBusy(false);
    }
  };

  const openLocalCatalog = () => {
    sessionStorage.setItem("hs-discover-tab", "local");
    setView("discover");
    onDone?.();
  };

  const toggle = (which: "gemini" | "key") => setOpen((cur) => (cur === which ? null : which));

  return (
    <div className="setup">
      {webGpu && (
        <div className="setup-card">
          <button className="setup-card-head" disabled={webBusy} onClick={() => void runInBrowser()}>
            <span className="setup-ic">
              <IconCpu size={18} />
            </span>
            <span className="setup-text">
              <span className="setup-title">Use a free AI in this browser</span>
              <span className="setup-sub">
                {webBusy
                  ? `Downloading… ${webProgress}% — this happens once.`
                  : `Private: it runs on this device. One-time ${tiny.size.replace("~", "")} download, then works offline.`}
              </span>
            </span>
            <span className="setup-go">{webBusy ? `${webProgress}%` : "Start"}</span>
          </button>
          {webBusy && (
            <div className="setup-progress" role="progressbar" aria-valuenow={webProgress} aria-valuemin={0} aria-valuemax={100}>
              <span style={{ width: `${webProgress}%` }} />
            </div>
          )}
        </div>
      )}

      <div className={`setup-card${open === "gemini" ? " open" : ""}`}>
        <button className="setup-card-head" aria-expanded={open === "gemini"} onClick={() => toggle("gemini")}>
          <span className="setup-ic">
            <IconSparkle size={18} />
          </span>
          <span className="setup-text">
            <span className="setup-title">
              Connect Google Gemini <span className="setup-tag">Free</span>
            </span>
            <span className="setup-sub">Smarter and faster than on-device models. Needs a Google account.</span>
          </span>
          <span className={`setup-caret${open === "gemini" ? " open" : ""}`}>
            <IconChevron size={16} />
          </span>
        </button>
        {open === "gemini" && <GeminiSteps onDone={onDone} />}
      </div>

      {!isWeb() && (
        <div className="setup-card">
          <button className="setup-card-head" onClick={openLocalCatalog}>
            <span className="setup-ic">
              <IconCpu size={18} />
            </span>
            <span className="setup-text">
              <span className="setup-title">Download a free AI to this computer</span>
              <span className="setup-sub">Private and works offline. Downloads are a few GB; a recent computer helps.</span>
            </span>
            <span className="setup-go">Browse</span>
          </button>
        </div>
      )}

      <div className={`setup-card${open === "key" ? " open" : ""}`}>
        <button className="setup-card-head" aria-expanded={open === "key"} onClick={() => toggle("key")}>
          <span className="setup-ic">
            <IconKey size={18} />
          </span>
          <span className="setup-text">
            <span className="setup-title">I have a key from another service</span>
            <span className="setup-sub">Claude, ChatGPT, Grok, Groq, OpenRouter, Mistral</span>
          </span>
          <span className={`setup-caret${open === "key" ? " open" : ""}`}>
            <IconChevron size={16} />
          </span>
        </button>
        {open === "key" && <AnyKey onDone={onDone} />}
      </div>

      <p className="setup-alt">
        <button
          className="link-btn"
          onClick={() => {
            localStorage.setItem("hs-settings-tab", "subscriptions");
            setView("settings");
            onDone?.();
          }}
        >
          Already pay for Claude Pro or GitHub Copilot?
        </button>
        <span aria-hidden="true"> · </span>
        <button
          className="link-btn"
          onClick={() => {
            setView("discover");
            onDone?.();
          }}
        >
          See every AI service
        </button>
      </p>

      <p className="trust-line">
        {isWeb()
          ? "No account. No tracking. Your chats and keys are saved in this browser only."
          : "No account. No tracking. Your chats stay on this computer, and keys go in your system keychain."}
      </p>
    </div>
  );
}

/** The three Gemini steps, each naming exactly what to click. */
function GeminiSteps({ onDone }: { onDone?: () => void }) {
  return (
    <div className="setup-body">
      <ol className="setup-steps">
        <li>
          <span>Open Google AI Studio and sign in with your Google account.</span>
          <button className="btn small" onClick={() => void openExternal(GEMINI_KEY_URL)}>
            Open AI Studio <IconExternal size={12} />
          </button>
        </li>
        <li>
          <span>
            Click <b>Create API key</b>, then <b>Copy</b>.
          </span>
        </li>
        <li>
          <span>Paste it here:</span>
        </li>
      </ol>
      <KeyForm fixed="gemini" placeholder="Starts with AIza…" onDone={onDone} />
      <p className="setup-note">
        On the free tier, Google may use your conversations to improve its products. Add billing in AI
        Studio if that matters to you, or use an on-device AI instead.
      </p>
    </div>
  );
}

function AnyKey({ onDone }: { onDone?: () => void }) {
  return (
    <div className="setup-body">
      <p className="setup-note">Paste your key and we'll work out which service it's from.</p>
      <KeyForm placeholder="Paste your API key" onDone={onDone} />
    </div>
  );
}

/**
 * A paste box that checks the key with the service before saving anything.
 * With `fixed` the service is known; otherwise it's guessed from the key, and
 * a menu appears only when the guess fails.
 */
function KeyForm({ fixed, placeholder, onDone }: { fixed?: KeyService; placeholder: string; onDone?: () => void }) {
  const [key, setKey] = useState("");
  const [picked, setPicked] = useState<KeyService | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const guessed = fixed ?? detectKeyService(key);
  const service: KeyService | null = guessed ?? (picked || null);
  const needsPick = !fixed && key.trim().length > 8 && !guessed;

  const connect = async () => {
    const k = key.trim();
    if (!k || !service) return;
    setBusy(true);
    setError(null);
    try {
      const label = await connectKey(service, k);
      setKey("");
      toast.success(`Connected to ${KEY_SERVICES[service].name}. You're using ${label}.`);
      onDone?.();
    } catch (e) {
      setError(explainKeyError(e, KEY_SERVICES[service].name));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="setup-keyrow">
        <input
          type="password"
          value={key}
          autoFocus
          spellCheck={false}
          autoComplete="off"
          placeholder={placeholder}
          aria-label={fixed ? `${KEY_SERVICES[fixed].name} API key` : "API key"}
          onChange={(e) => {
            setKey(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => e.key === "Enter" && !busy && void connect()}
        />
        <button className="btn primary" disabled={!key.trim() || !service || busy} onClick={() => void connect()}>
          {busy ? "Checking…" : "Connect"}
        </button>
      </div>
      {!fixed && guessed && key.trim() && (
        <p className="setup-detect">Looks like a {KEY_SERVICES[guessed].name} key.</p>
      )}
      {needsPick && (
        <label className="setup-detect">
          Which service is it from?{" "}
          <select value={picked} onChange={(e) => setPicked(e.target.value as KeyService | "")}>
            <option value="">Choose…</option>
            {(Object.keys(KEY_SERVICES) as KeyService[]).map((s) => (
              <option key={s} value={s}>
                {KEY_SERVICES[s].name}
              </option>
            ))}
          </select>
        </label>
      )}
      {error && (
        <p className="setup-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/**
 * Check a key with its service, then save it and switch the current chat to
 * that service's everyday model. Resolves to the model's display name.
 * Nothing is saved if the check fails.
 */
async function connectKey(service: KeyService, key: string): Promise<string> {
  const meta = KEY_SERVICES[service];
  const cat = CLOUD_PROVIDERS.find((p) => p.id === meta.catalogId);
  if (!cat) throw new Error(`${meta.name} isn't in the catalog`);
  const { settings, saveSettings, updateChat } = useStore.getState();
  const existing = settings.providers.find((p) => p.id === cat.id);
  const candidate: Provider = {
    id: cat.id,
    name: existing?.name ?? cat.name,
    kind: cat.kind,
    baseUrl: existing?.baseUrl ?? cat.baseUrl,
    apiKey: key,
    models: cat.models,
  };
  const models = pickModels(cat.models, await verifyProvider(candidate));

  const next = structuredClone(useStore.getState().settings);
  const target = next.providers.find((p) => p.id === cat.id);
  if (target) {
    target.apiKey = key;
    target.models = models;
  } else {
    next.providers.push({ ...candidate, models });
  }
  await saveSettings(next);
  const model = defaultModel(models, meta.preferred);
  updateChat({ providerId: cat.id, model });
  return modelLabel(model);
}

/**
 * The setup card as a dialog. Send opens it when the chat can't answer yet,
 * and so does "Connect an AI service…" in the model menu.
 */
export function SetupDialog() {
  const { setupOpen, setSetupOpen } = useStore();
  const close = () => setSetupOpen(false);
  const ref = useModal(setupOpen, close);
  if (!setupOpen) return null;
  return (
    <div className="modal-backdrop" onClick={close}>
      <div
        ref={ref}
        className="dialog setup-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="setup-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="setup-dialog-head">
          <h3 className="dialog-title" id="setup-title">
            Choose an AI to talk to
          </h3>
          <button className="icon-btn" aria-label="Close" onClick={close}>
            <IconX size={16} />
          </button>
        </div>
        <p className="dialog-msg">
          Pick one to get started. If you've already typed a message, it'll send as soon as you're connected.
        </p>
        <FirstRunKey onDone={close} />
      </div>
    </div>
  );
}

async function openExternal(url: string) {
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } catch {
    window.open(url, "_blank", "noopener");
  }
}
