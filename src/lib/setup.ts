/**
 * Getting someone from "just installed" to "got an answer" — the decisions,
 * kept apart from the components so they can be tested without a DOM.
 *
 * Three questions drive the whole first-run experience:
 *   - Is the app in Simple mode? (A new install is; "Show all features" leaves it.)
 *   - Can this chat send right now? If not, Send opens setup instead of failing.
 *   - Which models can the user actually pick? The header menu lists only those.
 */
import { ESSENTIALS_PROFILE_ID } from "./storage";
import type { Chat, Provider, Settings } from "./types";

/**
 * Simple mode is the Essentials profile: a short sidebar, no Battle/Collaborate
 * switch, the chat settings panel closed until asked for. It's what a fresh
 * install starts in, and "Show all features" turns it off.
 */
export function isSimpleMode(settings: Pick<Settings, "activeProfileId">): boolean {
  return settings.activeProfileId === ESSENTIALS_PROFILE_ID;
}

/**
 * True when the endpoint runs on the user's own machine or network, where a
 * server commonly needs no key: localhost, private address ranges, `.local`
 * names, and any plain-http URL (nobody serves a keyed public API without TLS).
 */
export function isSelfHosted(baseUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.protocol === "http:") return true;
  const h = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h === "::1" ||
    h.endsWith(".local") ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

/** Whether a provider has what it needs to answer, ignoring which model is picked. */
export function providerReady(p: Provider): boolean {
  if (p.kind === "webllm") return true;
  if (p.apiKey.trim() !== "" || (p.apiKeys ?? []).some((k) => k.trim() !== "")) return true;
  return isSelfHosted(p.baseUrl);
}

/**
 * Can this chat send a message without failing before it reaches a model?
 *
 * Deliberately generous: it only says no when the request is certain to fail —
 * no provider, no model, or a hosted service with no key. A combo is trusted
 * to its own steps; runCompletion reports anything wrong with those.
 */
export function chatReady(settings: Pick<Settings, "providers" | "combos">, chat: Pick<Chat, "providerId" | "model">): boolean {
  const model = chat.model ?? "";
  if (model.startsWith("combo/")) return (settings.combos ?? []).length > 0;
  const p = settings.providers.find((x) => x.id === chat.providerId);
  return !!p && model.trim() !== "" && providerReady(p);
}

/**
 * Has the user set up *anything* that can answer? Used to decide between the
 * setup card and the normal empty chat.
 *
 * In a browser tab, built-in localhost entries (llama.cpp, LM Studio, Ollama)
 * don't count: they ship in the default list, so counting them would make every
 * fresh web install look configured. A provider with an empty model list also
 * doesn't count — there's nothing to pick.
 */
export function anyProviderReady(settings: Pick<Settings, "providers">, web: boolean): boolean {
  return settings.providers.some((p) => {
    if (p.kind === "webllm") return true;
    const keyed = p.apiKey.trim() !== "" || (p.apiKeys ?? []).some((k) => k.trim() !== "");
    if (keyed) return true;
    if (web) return false;
    return isSelfHosted(p.baseUrl) && p.models.length > 0;
  });
}

export interface ModelChoice {
  providerId: string;
  providerName: string;
  model: string;
  /** What the menu shows, e.g. "Claude Sonnet 5". */
  label: string;
  /** "On this device" for in-tab and local engines, otherwise the service name. */
  where: string;
}

/** Every model the user can pick right now, grouped by provider in settings order. */
export function modelChoices(settings: Pick<Settings, "providers">, labels: Record<string, string> = {}): ModelChoice[] {
  const out: ModelChoice[] = [];
  for (const p of settings.providers) {
    if (!providerReady(p)) continue;
    const onDevice = p.kind === "webllm" || isSelfHosted(p.baseUrl);
    for (const m of p.models) {
      out.push({
        providerId: p.id,
        providerName: p.name,
        model: m,
        label: labels[m] ?? modelLabel(m),
        where: onDevice ? "On this device" : p.name,
      });
    }
  }
  return out;
}

const UPPER = new Set(["gpt", "ai", "oss", "mlc", "it", "xl", "vl"]);

/**
 * A readable name for a model id: "claude-sonnet-5" → "Claude Sonnet 5",
 * "gpt-4o-mini" → "GPT 4o Mini", "Llama-3.2-1B-Instruct-q4f16_1-MLC" →
 * "Llama 3.2 1B Instruct". Ids are for machines; a menu is for people.
 */
export function modelLabel(id: string): string {
  const base = id.split("/").pop() ?? id;
  const words = base
    // Snapshot dates and quantisation/build suffixes say nothing to a person.
    .replace(/-\d{8}$/, "")
    .replace(/-q\d[a-z0-9_]*(-mlc)?$/i, "")
    .replace(/-MLC$/i, "")
    .split(/[-_\s]+/)
    .filter(Boolean);
  return words
    .map((w) => {
      const lower = w.toLowerCase();
      if (UPPER.has(lower)) return lower.toUpperCase();
      return /^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w;
    })
    .join(" ");
}

export type KeyService = "anthropic" | "openai" | "gemini" | "groq" | "openrouter" | "xai" | "mistral";

/**
 * Guess which service an API key belongs to from its shape, so a newcomer can
 * paste "the key" without first having to say where it came from. Prefixes are
 * published by each service; Mistral keys have none, so they're never guessed.
 */
export function detectKeyService(key: string): KeyService | null {
  const k = key.trim();
  if (k.startsWith("sk-ant-")) return "anthropic";
  if (k.startsWith("sk-or-")) return "openrouter";
  if (k.startsWith("gsk_")) return "groq";
  if (k.startsWith("xai-")) return "xai";
  if (k.startsWith("AIza")) return "gemini";
  if (k.startsWith("sk-")) return "openai";
  return null;
}

/** Service names as people know them, and where each one's catalog entry lives. */
export const KEY_SERVICES: Record<KeyService, { name: string; catalogId: string; preferred?: string }> = {
  anthropic: { name: "Claude (Anthropic)", catalogId: "anthropic", preferred: "claude-sonnet-5" },
  openai: { name: "ChatGPT (OpenAI)", catalogId: "openai", preferred: "gpt-5.6-terra" },
  gemini: { name: "Google Gemini", catalogId: "gemini", preferred: "gemini-3.7-flash" },
  groq: { name: "Groq", catalogId: "groq" },
  openrouter: { name: "OpenRouter", catalogId: "openrouter" },
  xai: { name: "Grok (xAI)", catalogId: "xai" },
  mistral: { name: "Mistral", catalogId: "mistral" },
};

/**
 * The models to offer once a key is connected: the curated catalog list, minus
 * any this key can't use. Live lists run to dozens of entries (embedding, audio
 * and preview models among them), which is noise in a menu meant for people.
 * Falls back to the live list when none of the curated ids survive, so a
 * catalog that has gone stale still leaves the user with something to pick.
 */
export function pickModels(curated: string[], live: string[]): string[] {
  const ids = live.map((id) => id.replace(/^models\//, ""));
  if (!ids.length) return curated;
  const have = new Set(ids);
  const kept = curated.filter((m) => have.has(m));
  return kept.length ? kept : ids;
}

/** The model a new connection starts on: the service's everyday model if offered. */
export function defaultModel(models: string[], preferred?: string): string {
  return preferred && models.includes(preferred) ? preferred : (models[0] ?? "");
}

/**
 * Turn whatever a key check threw into one sentence a non-developer can act on.
 * Raw provider errors are often a whole JSON body; nobody should have to read one.
 */
export function explainKeyError(e: unknown, service: string): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/\b(401|403)\b|unauthor|invalid.*key|permission/i.test(msg)) {
    return `${service} didn't accept that key. Check you copied all of it — it's usually one long line with no spaces.`;
  }
  if (/\b429\b|rate|quota/i.test(msg)) {
    return `${service} accepted the key but says it's out of free usage for now. Try again later, or check your plan.`;
  }
  if (/failed to fetch|networkerror|load failed|network|ECONN|ENOTFOUND|timed? ?out/i.test(msg)) {
    return `Couldn't reach ${service}. Check your internet connection and try again.`;
  }
  return `${service} returned an error: ${msg.slice(0, 140)}`;
}

/** Below this width the side panels overlay the chat instead of sitting beside it. */
export const NARROW_PX = 760;

export function isNarrowScreen(): boolean {
  return typeof window !== "undefined" && window.innerWidth < NARROW_PX;
}
