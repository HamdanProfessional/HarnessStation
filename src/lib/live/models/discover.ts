/**
 * Which realtime models a key can use, for the Live view's model picker.
 *
 *   OpenAI  GET /v1/models, ids containing "realtime" (minus the transcription
 *           and translation ones, which can't hold a conversation).
 *   Gemini  GET /v1beta/models, those whose supportedGenerationMethods include
 *           "bidiGenerateContent" (minus translate/transcribe-only models).
 *
 * Uses the same HTTP as the providers (Tauri's on desktop, so no CORS; plain
 * fetch on the web). Never throws: an empty list means "couldn't tell".
 */
import { fetch as httpFetch } from "@tauri-apps/plugin-http";

/**
 * gpt-realtime-2.1 is what OpenAI's Realtime guides use today
 * (developers.openai.com/api/docs/guides/realtime-websocket). gemini-live-1 is
 * Google's stable Live model for BidiGenerateContent with multi-step tool calls
 * (ai.google.dev/gemini-api/docs/live).
 */
export const DEFAULT_REALTIME_MODEL: Record<"openai" | "gemini", string> = {
  openai: "gpt-realtime-2.1",
  gemini: "gemini-live-1",
};

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const NOT_CONVERSATIONAL = /whisper|transcri|translat|tts/i;

export async function listRealtimeModels(
  kind: "openai" | "gemini",
  apiKey: string,
  opts: { baseUrl?: string; fetcher?: Fetcher } = {},
): Promise<string[]> {
  const doFetch: Fetcher = opts.fetcher ?? ((url, init) => httpFetch(url, init));
  if (!apiKey.trim()) return [];
  try {
    if (kind === "openai") {
      const base = (opts.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
      const r = await doFetch(`${base}/models`, { headers: { Authorization: `Bearer ${apiKey.trim()}` } });
      if (!r.ok) return [];
      const j = (await r.json()) as { data?: { id?: unknown }[] };
      const ids = (j.data ?? [])
        .map((m) => (typeof m.id === "string" ? m.id : ""))
        .filter((id) => /realtime/i.test(id) && !NOT_CONVERSATIONAL.test(id));
      return rank(ids, DEFAULT_REALTIME_MODEL.openai);
    }

    const base = (opts.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    const ids: string[] = [];
    let page = "";
    for (let i = 0; i < 5; i++) {
      const url = `${base}/models?pageSize=1000&key=${encodeURIComponent(apiKey.trim())}${
        page ? `&pageToken=${encodeURIComponent(page)}` : ""
      }`;
      const r = await doFetch(url, {});
      if (!r.ok) return ids.length ? rank(ids, DEFAULT_REALTIME_MODEL.gemini) : [];
      const j = (await r.json()) as {
        models?: { name?: unknown; supportedGenerationMethods?: unknown }[];
        nextPageToken?: unknown;
      };
      for (const m of j.models ?? []) {
        const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
        const id = typeof m.name === "string" ? m.name.replace(/^models\//, "") : "";
        if (id && methods.includes("bidiGenerateContent") && !NOT_CONVERSATIONAL.test(id)) ids.push(id);
      }
      page = typeof j.nextPageToken === "string" ? j.nextPageToken : "";
      if (!page) break;
    }
    return rank(ids, DEFAULT_REALTIME_MODEL.gemini);
  } catch {
    return [];
  }
}

export interface LocalRealtime {
  /** REST base of the server, e.g. http://127.0.0.1:1244/v1. */
  baseUrl: string;
  /** Model id from /v1/models (llama-server uses the file path or its alias). */
  model: string;
  /** "LFM3-Omni-2B" for .../LFM3-Omni-2B-Q4_K_M.gguf. */
  label: string;
}

/** A readable name from a llama-server model id: the file, without folder, extension or quant. */
export function localModelLabel(id: string): string {
  const file = id.split(/[\\/]/).pop() || id;
  const name = file
    .replace(/\.gguf$/i, "")
    .replace(/[-_.](?:I?Q\d\w*|F16|BF16|F32|MXFP4|NVFP4)$/i, "");
  return name || file;
}

/**
 * Local llama.cpp servers whose model hears and speaks, so it can hold a voice
 * conversation on /v1/realtime (LFM3-Omni, LFM3-Audio). llama-server lists
 * what a model reads and produces in `architecture.input_modalities` and
 * `output_modalities` of GET /v1/models; a text model, an Ollama server or
 * anything unreachable is simply not in the list. Never throws.
 */
export async function findLocalRealtime(
  bases: string[],
  opts: { fetcher?: Fetcher; timeoutMs?: number } = {},
): Promise<LocalRealtime[]> {
  const doFetch: Fetcher = opts.fetcher ?? ((url, init) => httpFetch(url, init));
  const unique = [...new Set(bases.map((b) => b.trim().replace(/\/+$/, "")).filter(Boolean))];
  const found = await Promise.all(
    unique.map(async (baseUrl): Promise<LocalRealtime[]> => {
      try {
        const signal = AbortSignal.timeout(opts.timeoutMs ?? 1500);
        const r = await doFetch(`${baseUrl}/models`, { signal });
        if (!r.ok) return [];
        const j = (await r.json()) as {
          data?: { id?: unknown; architecture?: { input_modalities?: unknown; output_modalities?: unknown } }[];
        };
        return (j.data ?? []).flatMap((m) => {
          const ins = Array.isArray(m.architecture?.input_modalities) ? m.architecture!.input_modalities : [];
          const outs = Array.isArray(m.architecture?.output_modalities) ? m.architecture!.output_modalities : [];
          if (typeof m.id !== "string" || !ins.includes("audio") || !outs.includes("audio")) return [];
          return [{ baseUrl, model: m.id, label: localModelLabel(m.id) }];
        });
      } catch {
        return [];
      }
    }),
  );
  return found.flat();
}

/** Default first, then newest-looking first; no duplicates. */
function rank(ids: string[], preferred: string): string[] {
  const unique = [...new Set(ids)];
  unique.sort((a, b) => {
    if (a === preferred) return -1;
    if (b === preferred) return 1;
    return b.localeCompare(a, undefined, { numeric: true });
  });
  return unique;
}
