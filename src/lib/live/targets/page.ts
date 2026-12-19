/**
 * A Live target for anything that runs live-observer.js: the practice page,
 * the in-app browser and the user's Chrome. They differ only in how a call
 * reaches the page (a PageChannel); the polling, navigation detection and
 * action pacing are the same and live here.
 */
import OBSERVER_SOURCE from "../../../../extension/live-observer.js?raw";
import {
  SPEED_DELAY_MS,
  type LiveAction,
  type LiveActResult,
  type LiveBatch,
  type LiveSignal,
  type LiveSnapshot,
  type LiveSpeed,
  type LiveTarget,
  type LiveTargetKind,
} from "../types";

export { OBSERVER_SOURCE };

/** Must match VERSION in live-observer.js. */
export const OBSERVER_VERSION = 1;

export type PageMethod = "snapshot" | "drain" | "act" | "highlight" | "text" | "stop";

export interface PageChannel {
  /** Call window.__hsLive[method](...args) in the page, installing the observer first if it isn't there. */
  call<T>(method: PageMethod, args: unknown[]): Promise<T>;
  /** Navigate. Absent = this target can't open addresses. */
  open?(url: string): Promise<LiveActResult>;
  /** A JPEG data URL of what's visible. */
  look?(): Promise<string | null>;
  dispose?(): Promise<void>;
}

export interface PageTargetOptions {
  /** How often to ask the page for changes. The page coalesces between asks. */
  pollMs?: number;
  /** Consecutive failed polls before telling the user (a page load fails a few). */
  errorAfter?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** What the highlight on the page says while an action is about to happen. */
export function actionLabel(a: LiveAction): string {
  switch (a.kind) {
    case "click":
      return "Clicking";
    case "type":
      return `Typing "${a.text.length > 40 ? `${a.text.slice(0, 39)}…` : a.text}"`;
    case "select":
      return `Choosing "${a.option}"`;
    case "press":
      return `Pressing ${a.key}`;
    case "scroll":
      return `Scrolling ${a.direction}`;
    case "open":
      return "Opening";
  }
}

interface Drained {
  snapshot?: LiveSnapshot;
  signals?: LiveSignal[];
}

export function createPageTarget(
  kind: LiveTargetKind,
  channel: PageChannel,
  opts: PageTargetOptions = {},
): LiveTarget {
  const pollMs = opts.pollMs ?? 100;
  const errorAfter = opts.errorAfter ?? 12;
  let running = false;
  let lastUrl = "";
  let failures = 0;

  const withNav = (snap: LiveSnapshot | undefined, signals: LiveSignal[]): LiveSignal[] => {
    if (snap?.url && snap.url !== lastUrl) {
      if (lastUrl) signals.push({ type: "navigated", url: snap.url, title: snap.title });
      lastUrl = snap.url;
    }
    return signals;
  };

  return {
    kind,
    canLook: !!channel.look,

    async start(onBatch: (b: LiveBatch) => void) {
      running = true;
      const first = await channel.call<LiveSnapshot>("snapshot", []);
      withNav(first, []);
      onBatch({ snapshot: first, signals: [] });
      void (async () => {
        while (running) {
          await sleep(pollMs);
          if (!running) break;
          try {
            const r = await channel.call<Drained | null>("drain", []);
            failures = 0;
            if (!r || !running) continue;
            const signals = withNav(r.snapshot, [...(r.signals ?? [])]);
            if (r.snapshot || signals.length) onBatch({ snapshot: r.snapshot, signals });
          } catch (e) {
            failures++;
            // A page mid-load fails a few polls; only a run of failures is news.
            if (failures === errorAfter) {
              onBatch({ signals: [{ type: "error", message: `Can't see the page: ${(e as Error)?.message || e}` }] });
            }
          }
        }
      })();
    },

    async act(action: LiveAction, speed: LiveSpeed): Promise<LiveActResult> {
      if (action.kind === "open") {
        if (!channel.open) return { ok: false, error: "This target can't open web addresses." };
        return channel.open(action.url);
      }
      const delay = SPEED_DELAY_MS[speed];
      const ref = "ref" in action ? action.ref : undefined;
      if (delay > 0 && ref) {
        await channel.call("highlight", [ref, actionLabel(action), delay + 450]).catch(() => {});
        await sleep(delay);
      }
      const res = await channel.call<LiveActResult | null>("act", [action]);
      return res ?? { ok: false, error: "The page didn't answer." };
    },

    async readText(maxChars = 6000) {
      return (await channel.call<string | null>("text", [maxChars])) ?? "";
    },

    look: channel.look ? () => channel.look!() : undefined,

    async stop() {
      running = false;
      await channel.call("stop", []).catch(() => {});
      await channel.dispose?.();
    },
  };
}
