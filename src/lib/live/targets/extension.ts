/**
 * Live in the user's own Chrome or Edge, through the bridge extension. The
 * extension injects live-observer.js into whichever tab is in front and
 * relays calls to it (see the live_* actions in extension/background.js).
 */
import { invoke } from "@tauri-apps/api/core";
import type { LiveTarget } from "../types";
import { createPageTarget, type PageChannel, type PageMethod } from "./page";

type BridgeCall = (action: string, args: Record<string, unknown>) => Promise<unknown>;

const tauriBridge: BridgeCall = (action, args) => invoke("browser_call", { action, args });

export function extensionChannel(bridge: BridgeCall = tauriBridge): PageChannel {
  return {
    call: async <T,>(method: PageMethod, args: unknown[]) => (await bridge("live_call", { method, args })) as T,
    async open(url: string) {
      try {
        await bridge("live_open", { url });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: (e as Error)?.message || String(e) };
      }
    },
    async look() {
      const r = (await bridge("live_look", {})) as { dataUrl?: string } | null;
      return r?.dataUrl ?? null;
    },
  };
}

export function createExtensionTarget(): LiveTarget {
  // The bridge is a websocket hop plus a script injection per poll; 150 ms
  // keeps it responsive without keeping the browser busy.
  return createPageTarget("extension", extensionChannel(), { pollMs: 150 });
}
