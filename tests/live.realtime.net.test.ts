/**
 * The voice adapters against the real services, with a key that can't work.
 * No account is needed and nothing is spent: it checks that the endpoints
 * still exist where the adapters look for them (a moved endpoint fails
 * differently from a refused key) and that a bad key reaches the user as a
 * sentence about the key, not a socket error code.
 *
 *   LIVE_NET=1 npx vitest run tests/live.realtime.net.test.ts
 */
import { describe, expect, it } from "vitest";
import { createGeminiLive } from "../src/lib/live/models/geminiLive";
import { createOpenAIRealtime } from "../src/lib/live/models/openaiRealtime";
import { browserSocket } from "../src/lib/live/models/realtimeCommon";
import { DEFAULT_REALTIME_MODEL } from "../src/lib/live/models/discover";
import type { LiveModelEvents } from "../src/lib/live/types";

const enabled = !!process.env.LIVE_NET;
const BAD_KEY = "sk-not-a-real-key-0000000000000000";

function events(errors: string[]): LiveModelEvents {
  const none = () => {};
  return new Proxy({} as LiveModelEvents, {
    get: (_t, name) => (name === "onError" ? (m: string) => errors.push(m) : none),
  });
}

const cfg = { instructions: "Test.", tools: [], audioOut: false };

describe.skipIf(!enabled)("voice adapters against the real services, with a bad key", () => {
  it("OpenAI: minting a client secret is refused, and the user hears it's the key", async () => {
    const errors: string[] = [];
    const m = createOpenAIRealtime({
      apiKey: BAD_KEY,
      model: DEFAULT_REALTIME_MODEL.openai,
      socketFactory: browserSocket,
      fetcher: (url, init) => fetch(url, init),
    });
    const err = await m.connect(cfg, events(errors)).then(() => null, (e: Error) => e);
    m.close();
    expect(err?.message).toBe("OpenAI didn't accept that key.");
  }, 30_000);

  it("OpenAI: the socket itself refuses a bad key in the subprotocol, and says so", async () => {
    const errors: string[] = [];
    const m = createOpenAIRealtime({
      apiKey: BAD_KEY,
      model: DEFAULT_REALTIME_MODEL.openai,
      socketFactory: browserSocket,
      mintSecret: false,
    });
    const err = await m.connect(cfg, events(errors)).then(() => null, (e: Error) => e);
    m.close();
    expect(err?.message).toBe("OpenAI didn't accept that key.");
  }, 30_000);

  it("Gemini: the Live socket refuses a bad key, and the user hears it's the key", async () => {
    const errors: string[] = [];
    const m = createGeminiLive({ apiKey: "AIza-not-a-real-key-000000000000000000", model: DEFAULT_REALTIME_MODEL.gemini, socketFactory: browserSocket });
    const err = await m.connect(cfg, events(errors)).then(() => null, (e: Error) => e);
    m.close();
    // Google closes with 1007 here, the code it also uses for bad settings.
    expect(err?.message).toBe("Google didn't accept that key.");
  }, 30_000);
});
