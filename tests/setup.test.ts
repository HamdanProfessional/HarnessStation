/**
 * The decisions behind first run: can this chat send, what does the model menu
 * list, and what does a pasted key belong to. Each one decides whether a
 * newcomer sees an answer or an error, so each gets pinned here.
 */
import { describe, expect, it } from "vitest";
import {
  anyProviderReady,
  chatReady,
  defaultModel,
  detectKeyService,
  explainKeyError,
  isSelfHosted,
  isSimpleMode,
  modelChoices,
  modelLabel,
  pickModels,
  providerReady,
} from "../src/lib/setup";
import { DEFAULT_SETTINGS, ESSENTIALS_PROFILE_ID } from "../src/lib/storage";
import type { Provider } from "../src/lib/types";

const prov = (p: Partial<Provider>): Provider => ({
  id: "p",
  name: "P",
  kind: "openai-compatible",
  baseUrl: "https://api.example.com/v1",
  apiKey: "",
  models: ["m1"],
  ...p,
});

describe("isSelfHosted", () => {
  it.each([
    "http://localhost:8080/v1",
    "http://127.0.0.1:1234/v1",
    "https://192.168.1.20/v1",
    "https://10.0.0.5/v1",
    "https://172.20.0.2/v1",
    "https://my-box.local/v1",
    "http://ai.example.com/v1", // plain http: nobody serves a keyed public API without TLS
  ])("%s is the user's own", (url) => expect(isSelfHosted(url)).toBe(true));

  it.each(["https://api.openai.com/v1", "https://172.32.0.1/v1", "not a url"])("%s is not", (url) =>
    expect(isSelfHosted(url)).toBe(false),
  );
});

describe("providerReady / chatReady", () => {
  const settings = {
    providers: [
      prov({ id: "keyed", apiKey: "sk-1" }),
      prov({ id: "bare" }),
      prov({ id: "rotating", apiKeys: ["sk-2"] }),
      prov({ id: "local", baseUrl: "http://localhost:8080/v1", models: [] }),
      prov({ id: "webllm", kind: "webllm", baseUrl: "" }),
    ],
    combos: [],
  };

  it("needs a key for a hosted service, and nothing for local or in-browser", () => {
    expect(providerReady(settings.providers[0])).toBe(true);
    expect(providerReady(settings.providers[1])).toBe(false);
    expect(providerReady(settings.providers[2])).toBe(true);
    expect(providerReady(settings.providers[3])).toBe(true);
    expect(providerReady(settings.providers[4])).toBe(true);
  });

  it("a chat also needs a model picked", () => {
    expect(chatReady(settings, { providerId: "keyed", model: "m1" })).toBe(true);
    expect(chatReady(settings, { providerId: "keyed", model: "" })).toBe(false);
    expect(chatReady(settings, { providerId: "bare", model: "m1" })).toBe(false);
    expect(chatReady(settings, { providerId: "gone", model: "m1" })).toBe(false);
  });

  it("trusts a combo to its own steps when any combo exists", () => {
    expect(chatReady(settings, { providerId: "", model: "combo/x" })).toBe(false);
    const withCombo = { ...settings, combos: [{ name: "x", steps: [] }] } as unknown as typeof settings;
    expect(chatReady(withCombo, { providerId: "", model: "combo/x" })).toBe(true);
  });

  it("a fresh install's default chat can't send — so Send opens setup instead of failing", () => {
    const p = DEFAULT_SETTINGS.providers[0];
    expect(chatReady(DEFAULT_SETTINGS, { providerId: p.id, model: p.models[0] ?? "" })).toBe(false);
  });
});

describe("anyProviderReady", () => {
  it("a fresh install isn't set up, on the web or the desktop", () => {
    expect(anyProviderReady(DEFAULT_SETTINGS, true)).toBe(false);
    expect(anyProviderReady(DEFAULT_SETTINGS, false)).toBe(false);
  });

  it("in a browser tab, a local server doesn't count; on desktop one with models does", () => {
    const s = { providers: [prov({ baseUrl: "http://localhost:11434/v1", models: ["llama"] })] };
    expect(anyProviderReady(s, true)).toBe(false);
    expect(anyProviderReady(s, false)).toBe(true);
  });

  it("a key or the in-browser model counts everywhere", () => {
    expect(anyProviderReady({ providers: [prov({ apiKey: "k" })] }, true)).toBe(true);
    expect(anyProviderReady({ providers: [prov({ kind: "webllm" })] }, true)).toBe(true);
  });
});

describe("modelChoices", () => {
  it("lists only models that can answer, labelled for people", () => {
    const choices = modelChoices(
      {
        providers: [
          prov({ id: "anthropic", name: "Anthropic", apiKey: "k", models: ["claude-sonnet-5"] }),
          prov({ id: "openai", name: "OpenAI", models: ["gpt-5.6-terra"] }), // no key
          prov({ id: "webllm", kind: "webllm", name: "In-browser", models: ["Llama-3.2-1B-Instruct-q4f16_1-MLC"] }),
        ],
      },
      { "Llama-3.2-1B-Instruct-q4f16_1-MLC": "Llama 3.2 1B" },
    );
    expect(choices.map((c) => [c.providerId, c.label, c.where])).toEqual([
      ["anthropic", "Claude Sonnet 5", "Anthropic"],
      ["webllm", "Llama 3.2 1B", "On this device"],
    ]);
  });
});

describe("modelLabel", () => {
  it.each([
    ["claude-sonnet-5", "Claude Sonnet 5"],
    ["claude-haiku-4-5-20251001", "Claude Haiku 4 5"],
    ["gpt-5.6-terra", "GPT 5.6 Terra"],
    ["gemini-3.7-flash", "Gemini 3.7 Flash"],
    ["meta-llama/llama-4-scout", "Llama 4 Scout"],
    ["Llama-3.2-1B-Instruct-q4f16_1-MLC", "Llama 3.2 1B Instruct"],
  ])("%s → %s", (id, label) => expect(modelLabel(id)).toBe(label));
});

describe("detectKeyService", () => {
  it.each([
    ["sk-ant-api03-abc", "anthropic"],
    ["sk-or-v1-abc", "openrouter"],
    ["sk-proj-abc", "openai"],
    ["gsk_abc", "groq"],
    ["xai-abc", "xai"],
    ["AIzaSyAbc", "gemini"],
    ["  sk-ant-api03-abc  ", "anthropic"],
  ])("%s → %s", (key, service) => expect(detectKeyService(key)).toBe(service));

  it("doesn't guess a key with no known prefix", () => {
    expect(detectKeyService("abc123")).toBeNull();
  });
});

describe("explainKeyError", () => {
  it("says what to do, not what the server said", () => {
    expect(explainKeyError(new Error("HTTP 401"), "Google Gemini")).toMatch(/didn't accept that key/);
    expect(explainKeyError(new Error("HTTP 403"), "Groq")).toMatch(/didn't accept that key/);
    expect(explainKeyError(new Error("HTTP 429"), "Groq")).toMatch(/out of free usage/);
    expect(explainKeyError(new TypeError("Failed to fetch"), "OpenAI")).toMatch(/internet connection/);
  });

  it("keeps an unknown error short", () => {
    const msg = explainKeyError(new Error("x".repeat(500)), "OpenAI");
    expect(msg.length).toBeLessThan(200);
  });
});

describe("pickModels / defaultModel", () => {
  it("keeps the curated list, minus what the key can't use", () => {
    expect(pickModels(["a", "b", "c"], ["c", "a", "zz"])).toEqual(["a", "c"]);
  });

  it("understands Gemini's models/ prefix", () => {
    expect(pickModels(["gemini-3.7-flash"], ["models/gemini-3.7-flash", "models/embedding-001"])).toEqual([
      "gemini-3.7-flash",
    ]);
  });

  it("falls back to the live list when the curated one has gone stale", () => {
    expect(pickModels(["old"], ["models/new"])).toEqual(["new"]);
  });

  it("keeps the curated list when the service lists nothing", () => {
    expect(pickModels(["a"], [])).toEqual(["a"]);
  });

  it("starts on the everyday model when it's offered", () => {
    expect(defaultModel(["claude-fable-5", "claude-sonnet-5"], "claude-sonnet-5")).toBe("claude-sonnet-5");
    expect(defaultModel(["claude-fable-5"], "claude-sonnet-5")).toBe("claude-fable-5");
  });
});

describe("isSimpleMode", () => {
  it("is the Essentials profile, which a fresh install starts in", () => {
    expect(isSimpleMode(DEFAULT_SETTINGS)).toBe(true);
    expect(isSimpleMode({ activeProfileId: undefined })).toBe(false);
    expect(DEFAULT_SETTINGS.activeProfileId).toBe(ESSENTIALS_PROFILE_ID);
  });
});
