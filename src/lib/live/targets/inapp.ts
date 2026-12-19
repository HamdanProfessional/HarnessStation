/**
 * Live in the app's built-in browser. The observer is sent once per page as
 * text through inapp_eval; after that each poll is a one-line call. The page
 * has no way to reach the app (that would mean exposing IPC to any website),
 * so the app asks instead.
 */
import { invoke } from "@tauri-apps/api/core";
import type { LiveTarget } from "../types";
import { OBSERVER_SOURCE, OBSERVER_VERSION, createPageTarget, type PageChannel, type PageMethod } from "./page";

type Eval = (expr: string) => Promise<unknown>;

const tauriEval: Eval = (expr) => invoke("inapp_eval", { expr });

/** The expression that calls the observer, or reports that it isn't installed. */
export function callExpr(method: PageMethod, args: unknown[]): string {
  return (
    `var L = window.__hsLive; if (!L || L.v !== ${OBSERVER_VERSION}) return { __install: 1 };` +
    ` return L[${JSON.stringify(method)}].apply(null, ${JSON.stringify(args)});`
  );
}

export function installExpr(base: number): string {
  // sameTab: the pane has a single tab, so target=_blank links open in place.
  return `window.__hsLiveBase = ${base}; window.__hsLiveSameTab = true;\n${OBSERVER_SOURCE}\nreturn 1;`;
}

export function inAppChannel(evalPage: Eval = tauriEval, navigate?: (url: string) => Promise<void>): PageChannel {
  let generation = 0;
  return {
    async call<T>(method: PageMethod, args: unknown[]): Promise<T> {
      let r = await evalPage(callExpr(method, args));
      if (r && typeof r === "object" && (r as { __install?: number }).__install) {
        if (method === "stop") return null as T;
        await evalPage(installExpr(++generation * 1000));
        r = await evalPage(callExpr(method, args));
      }
      return r as T;
    },
    async open(url: string) {
      try {
        await (navigate ? navigate(url) : invoke("inapp_navigate", { url }));
        return { ok: true };
      } catch (e) {
        return { ok: false, error: (e as Error)?.message || String(e) };
      }
    },
  };
}

export function createInAppTarget(): LiveTarget {
  return createPageTarget("inapp", inAppChannel());
}
