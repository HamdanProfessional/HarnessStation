/**
 * Live on the practice page, which runs in an iframe inside the Live view. The
 * iframe is same-origin (srcdoc), so the observer runs in it directly: no IPC,
 * no extension, and it works in the browser build too.
 *
 * Both the observer and the shop itself start through the frame's own Function:
 * the desktop app's script policy blocks inline scripts in the frame.
 */
import { startPracticeShop } from "../practice";
import type { LiveTarget } from "../types";
import { OBSERVER_SOURCE, OBSERVER_VERSION, createPageTarget, type PageChannel, type PageMethod } from "./page";

type LiveApi = { v: number } & Record<PageMethod, (...args: unknown[]) => unknown>;
type FrameWindow = Window & { __hsLive?: LiveApi; __hsLiveBase?: number; Function: FunctionConstructor };

export function practiceChannel(getFrame: () => HTMLIFrameElement | null): PageChannel {
  let generation = 0;
  return {
    async call<T>(method: PageMethod, args: unknown[]): Promise<T> {
      const frame = getFrame();
      const w = frame?.contentWindow as FrameWindow | null | undefined;
      if (!w?.document?.body) throw new Error("The practice page isn't open.");
      // Normally running already (the frame starts it on load); this covers a
      // session that starts before that.
      startPracticeShop(frame);
      let live = w.__hsLive;
      if (!live || live.v !== OBSERVER_VERSION) {
        if (method === "stop") return null as T;
        w.__hsLiveBase = ++generation * 1000;
        // The frame's own Function, so the observer's globals are the frame's.
        new w.Function(OBSERVER_SOURCE)();
        live = w.__hsLive;
        if (!live) throw new Error("The practice page couldn't start watching.");
      }
      return live[method](...args) as T;
    },
  };
}

export function createPracticeTarget(getFrame: () => HTMLIFrameElement | null): LiveTarget {
  return createPageTarget("practice", practiceChannel(getFrame));
}
