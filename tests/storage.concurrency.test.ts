/**
 * Overlapping writes to the same file.
 *
 * Every JSON write goes through a sibling `.tmp` and a rename. Overlap is
 * ordinary, not exotic: flushChatSaves drains every pending chat at once, and
 * each chat save also rewrites the shared index. The fs here is in memory but
 * behaves like the real one where it matters — every call is an async round
 * trip (as each Tauri IPC call is), and renaming a missing file is ENOENT.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Chat, Preset } from "../src/lib/types";

const files = new Map<string, string>();
const roundTrip = () => new Promise((r) => setTimeout(r, 1));
let failNextWriteTo: string | null = null;

vi.mock("@tauri-apps/plugin-fs", () => ({
  BaseDirectory: { Home: 1 },
  exists: vi.fn(async (p: string) => files.has(p) || !p.endsWith(".json")),
  mkdir: vi.fn(async () => {}),
  readDir: vi.fn(async () => []),
  readTextFile: vi.fn(async (p: string) => {
    await roundTrip();
    if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
    return files.get(p)!;
  }),
  writeTextFile: vi.fn(async (p: string, content: string) => {
    await roundTrip();
    if (failNextWriteTo === p) {
      failNextWriteTo = null;
      throw new Error(`ENOSPC: ${p}`);
    }
    files.set(p, content);
  }),
  rename: vi.fn(async (from: string, to: string) => {
    await roundTrip();
    if (!files.has(from)) throw new Error(`ENOENT: rename ${from} -> ${to}`);
    files.set(to, files.get(from)!);
    files.delete(from);
  }),
  remove: vi.fn(async (p: string) => {
    await roundTrip();
    files.delete(p);
  }),
  stat: vi.fn(async () => ({ size: 0 })),
}));

const { saveChat, savePreset } = await import("../src/lib/storage");

const INDEX = ".harnessx/conversations/index.json";
const PRESET = ".harnessx/presets/p1.json";

const chat = (id: string): Chat => ({
  id,
  title: id,
  createdAt: "",
  updatedAt: id,
  providerId: "p",
  model: "m",
  systemPrompt: "",
  styleId: "normal",
  temperature: 0.7,
  maxTokens: 0,
  messages: [],
});

const preset = (name: string) => ({ id: "p1", name }) as unknown as Preset;

const indexIds = () => (JSON.parse(files.get(INDEX) ?? "[]") as { id: string }[]).map((m) => m.id).sort();
const leftoverTmp = () => [...files.keys()].filter((k) => k.endsWith(".tmp"));

beforeEach(() => {
  files.clear();
  failNextWriteTo = null;
});

describe("overlapping writes", () => {
  it("two chats saved at once both succeed and both reach the index", async () => {
    const results = await Promise.allSettled([saveChat(chat("A")), saveChat(chat("B"))]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(indexIds()).toEqual(["A", "B"]);
    expect(leftoverTmp()).toEqual([]);
  });

  it("many chats saved at once all reach the index", async () => {
    const ids = ["c1", "c2", "c3", "c4", "c5", "c6"];
    await Promise.all(ids.map((id) => saveChat(chat(id))));

    expect(indexIds()).toEqual(ids);
  });

  it("overlapping writes to one file all succeed and the last call wins", async () => {
    const results = await Promise.allSettled([
      savePreset(preset("first")),
      savePreset(preset("second")),
      savePreset(preset("third")),
    ]);

    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(JSON.parse(files.get(PRESET)!).name).toBe("third");
    expect(leftoverTmp()).toEqual([]);
  });

  it("a failed write leaves the old file intact and doesn't block the next write", async () => {
    await savePreset(preset("original"));

    failNextWriteTo = `${PRESET}.tmp`;
    const [failed, next] = await Promise.allSettled([savePreset(preset("lost")), savePreset(preset("next"))]);

    expect(failed.status).toBe("rejected");
    expect(next.status).toBe("fulfilled");
    expect(JSON.parse(files.get(PRESET)!).name).toBe("next");
  });
});
