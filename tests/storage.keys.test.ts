// API keys live in the OS keychain, which outlives the settings file: a
// reinstall, a reset or a second build of the app finds the keychain full and
// ~/.harnessx empty. The first save after that must not wipe the keys.
import { beforeEach, describe, expect, it, vi } from "vitest";

const keychain = new Map<string, string>();
let settingsFile: string | null = null;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: { id: string; value?: string }) => {
    if (cmd === "secret_get") return keychain.get(a.id) ?? null;
    if (cmd === "secret_set") {
      // Same as the Rust side: an empty value deletes the entry.
      if (a.value) keychain.set(a.id, a.value);
      else keychain.delete(a.id);
      return null;
    }
    throw new Error(`unexpected command ${cmd}`);
  }),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  BaseDirectory: { Home: 1 },
  exists: vi.fn(async () => true),
  mkdir: vi.fn(async () => {}),
  readDir: vi.fn(async () => []),
  readTextFile: vi.fn(async (path: string) => {
    if (path.endsWith("settings.json") && settingsFile !== null) return settingsFile;
    throw new Error("not found");
  }),
  remove: vi.fn(async () => {}),
  rename: vi.fn(async (from: string, to: string) => {
    if (to.endsWith("settings.json")) settingsFile = pending.get(from) ?? settingsFile;
  }),
  stat: vi.fn(async () => ({})),
  writeTextFile: vi.fn(async (path: string, content: string) => {
    pending.set(path, content);
  }),
}));
const pending = new Map<string, string>();

const { loadSettings, saveSettings } = await import("../src/lib/storage");

beforeEach(() => {
  keychain.clear();
  pending.clear();
  settingsFile = null;
});

describe("settings and the keychain", () => {
  it("a first run picks up keys an earlier install left in the keychain, and saving keeps them", async () => {
    keychain.set("provider:openai", "sk-saved-earlier");
    keychain.set("aa", "aa-saved-earlier");
    const s = await loadSettings();
    expect(s.providers.find((p) => p.id === "openai")?.apiKey).toBe("sk-saved-earlier");
    expect(s.aaApiKey).toBe("aa-saved-earlier");
    await saveSettings(s);
    expect(keychain.get("provider:openai")).toBe("sk-saved-earlier");
    expect(keychain.get("aa")).toBe("aa-saved-earlier");
    // ...and the file on disk still never holds a key.
    expect(settingsFile).not.toContain("saved-earlier");
  });

  it("a first run with an empty keychain still starts from the defaults", async () => {
    const s = await loadSettings();
    expect(s.providers.map((p) => p.id)).toContain("openai");
    expect(s.providers.every((p) => !p.apiKey)).toBe(true);
    expect(s.activeProfileId).toBe("essentials");
  });

  it("clearing a key in the app still removes it from the keychain", async () => {
    keychain.set("provider:openai", "sk-old");
    const s = await loadSettings();
    s.providers.find((p) => p.id === "openai")!.apiKey = "";
    await saveSettings(s);
    expect(keychain.has("provider:openai")).toBe(false);
  });
});
