/**
 * Live target: the Windows desktop.
 *
 * What's on screen comes from UI Automation — the accessibility tree every
 * Windows app exposes to screen readers — so the model reads the window as a
 * list of named controls and acts on them by ref, the same as in a page. No
 * screenshots unless it asks to look.
 *
 * The work happens in desktop-helper.ps1, a PowerShell script hosting a little
 * C#: it watches the window in front, emits a snapshot when it changes, runs
 * actions, and notices the user touching the mouse or keyboard. This module
 * writes the script to ~/.harnessx/live, starts it through the same stdio relay
 * ACP agents use (acp_spawn), and speaks its JSON-lines protocol (documented at
 * the top of the script).
 *
 * The transport is injectable so the protocol handling is tested without
 * Windows or the app (tests/live.desktop.test.ts).
 */
import { BaseDirectory, exists, mkdir, writeTextFile } from "@tauri-apps/plugin-fs";
import { homeDir, join } from "@tauri-apps/api/path";
import { tauriBridge, type AcpBridge } from "../../acp";
import { os } from "../../platform";
import { isWeb } from "../../web";
import {
  SPEED_DELAY_MS,
  type LiveAction,
  type LiveActResult,
  type LiveBatch,
  type LiveSignal,
  type LiveSnapshot,
  type LiveSpeed,
  type LiveTarget,
} from "../types";
import helperScript from "../desktop-helper.ps1?raw";

// ---------------------------------------------------------------- transport

/** How the target reaches the helper process. */
export interface DesktopTransport {
  /** Start the helper. Its stdout lines go to `onLine`; `onExit` fires once when it's gone. */
  start(onLine: (line: string) => void, onExit: () => void): Promise<void>;
  send(line: string): Promise<void>;
  kill(): Promise<void>;
}

const HELPER_DIR = ".harnessx/live";
const HELPER_FILE = "desktop-helper.ps1";
/** This app's own process names: its windows are where the user talks to the model, never the target. */
const APP_PROCESSES = "harnessx,HarnessStation";

let spawnSeq = 0;

/** Writes the helper next to the app's other data and returns its absolute path. */
async function installHelper(): Promise<string> {
  const opts = { baseDir: BaseDirectory.Home };
  if (!(await exists(HELPER_DIR, opts))) await mkdir(HELPER_DIR, { ...opts, recursive: true });
  // Rewritten on every start so an app update can't leave an old helper behind.
  await writeTextFile(`${HELPER_DIR}/${HELPER_FILE}`, helperScript, opts);
  return join(await homeDir(), ".harnessx", "live", HELPER_FILE);
}

/** The real transport: Windows PowerShell through the app's stdio relay. */
export function tauriDesktopTransport(bridge: AcpBridge = tauriBridge): DesktopTransport {
  let id = "";
  let unlisten: Array<() => void> = [];
  return {
    async start(onLine, onExit) {
      const path = await installHelper();
      // A fresh relay id per start: a late exit event from an earlier helper
      // can't end this one.
      const rid = `live-desktop#${++spawnSeq}`;
      id = rid;
      unlisten = [
        await bridge.onEvent((from, line) => {
          if (from === rid) onLine(line);
        }),
        await bridge.onExit((from) => {
          if (from === rid) onExit();
        }),
      ];
      try {
        await bridge.spawn(
          rid,
          "powershell.exe",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path, "-IgnoreProcess", APP_PROCESSES],
          {},
        );
      } catch (e) {
        for (const u of unlisten) u();
        unlisten = [];
        throw e;
      }
    },
    send: (line) => bridge.write(id, line),
    async kill() {
      try {
        await bridge.kill(id);
      } finally {
        for (const u of unlisten) u();
        unlisten = [];
      }
    },
  };
}

// ---------------------------------------------------------------- protocol

/** What the helper prints, one JSON object per line. */
type HelperEvent =
  | { type: "ready"; version?: number; pid?: number }
  | { type: "snapshot"; snapshot: LiveSnapshot; signals?: LiveSignal[] }
  | { type: "signal"; signal: LiveSignal }
  | { type: "result"; id: string; ok: boolean; error?: string; note?: string }
  | { type: "text"; id: string; text: string }
  | { type: "image"; id: string; dataUrl?: string | null }
  | { type: "windows"; id: string; windows: DesktopWindow[] }
  | { type: "error"; message: string; id?: string; fatal?: boolean };

export interface DesktopWindow {
  title: string;
  app: string;
}

export interface DesktopLiveTarget extends LiveTarget {
  readonly kind: "desktop";
  /**
   * Work in the window whose title contains `title` (a dialog it opens is
   * followed while it's up), or follow the window in front again with null.
   */
  pin(title: string | null): Promise<LiveActResult>;
  /** The windows that can be worked in, front to back. */
  windows(): Promise<DesktopWindow[]>;
}

export interface DesktopTargetOptions {
  transport?: DesktopTransport;
  /** Milliseconds; overridable for tests. */
  timeouts?: Partial<{ ready: number; act: number; read: number; quit: number }>;
}

const TIMEOUTS = {
  /** The first start compiles the helper (a few seconds, more under a virus scan). */
  ready: 30_000,
  /** Before the action's own pause is added. */
  act: 15_000,
  read: 10_000,
  /** How long stop() waits for a clean exit before killing it. */
  quit: 1_500,
};

const NOT_RUNNING = "Desktop control isn't running.";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createDesktopTarget(opts: DesktopTargetOptions = {}): DesktopLiveTarget {
  if (!opts.transport && (isWeb() || os() !== "windows")) {
    throw new Error("Desktop control works on Windows for now");
  }
  const transport = opts.transport ?? tauriDesktopTransport();
  const limits = { ...TIMEOUTS, ...opts.timeouts };

  let phase: "idle" | "starting" | "running" | "stopping" | "stopped" = "idle";
  let onBatch: ((b: LiveBatch) => void) | null = null;
  let seq = 0;
  const pending = new Map<string, { resolve: (ev: HelperEvent) => void; reject: (e: Error) => void }>();
  let ready: { resolve: () => void; reject: (e: Error) => void } | null = null;
  /** A fatal error the helper printed before it went, so start() can say why. */
  let fatal: string | null = null;
  let exited = false;
  let onExited: (() => void) | null = null;

  const deliver = (b: LiveBatch) => {
    if (phase !== "running" && phase !== "starting") return;
    try {
      onBatch?.(b);
    } catch {
      // The session's problem, not a reason to stop reading the helper.
    }
  };

  const failAll = (why: string) => {
    for (const p of pending.values()) p.reject(new Error(why));
    pending.clear();
  };

  const handleLine = (line: string) => {
    let ev: HelperEvent;
    try {
      ev = JSON.parse(line) as HelperEvent;
    } catch {
      return; // PowerShell chatter that isn't protocol
    }
    if (!ev || typeof ev !== "object" || typeof (ev as { type?: unknown }).type !== "string") return;
    switch (ev.type) {
      case "ready":
        ready?.resolve();
        return;
      case "snapshot":
        if (ev.snapshot && Array.isArray(ev.snapshot.nodes)) {
          deliver({ snapshot: ev.snapshot, signals: Array.isArray(ev.signals) ? ev.signals : [] });
        }
        return;
      case "signal":
        if (ev.signal) deliver({ signals: [ev.signal] });
        return;
      case "error": {
        const p = ev.id ? pending.get(ev.id) : undefined;
        if (p && ev.id) {
          pending.delete(ev.id);
          p.reject(new Error(ev.message));
        } else if (ev.fatal) {
          fatal = ev.message;
        } else {
          deliver({ signals: [{ type: "error", message: ev.message }] });
        }
        return;
      }
      default: {
        const id = (ev as { id?: unknown }).id;
        if (typeof id !== "string") return;
        const p = pending.get(id);
        if (!p) return; // answered after its timeout
        pending.delete(id);
        p.resolve(ev);
      }
    }
  };

  const handleExit = () => {
    if (exited) return;
    exited = true;
    onExited?.();
    if (phase === "starting") {
      ready?.reject(new Error(fatal ?? "Desktop control couldn't start. PowerShell may be blocked on this PC."));
      return;
    }
    const wasRunning = phase === "running";
    phase = "stopped";
    failAll(fatal ?? "Desktop control stopped.");
    if (wasRunning) {
      try {
        onBatch?.({ signals: [{ type: "error", message: fatal ?? "Desktop control stopped unexpectedly." }] });
      } catch {
        // ignore
      }
    }
  };

  const request = (cmd: Record<string, unknown>, timeoutMs: number): Promise<HelperEvent> => {
    if (phase !== "running") return Promise.reject(new Error(NOT_RUNNING));
    const id = `r${++seq}`;
    return new Promise<HelperEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("The desktop didn't answer in time."));
      }, timeoutMs);
      pending.set(id, {
        resolve: (ev) => {
          clearTimeout(timer);
          resolve(ev);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      transport.send(JSON.stringify({ ...cmd, id })).catch((e) => {
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        p.reject(new Error(message(e)));
      });
    });
  };

  const target: DesktopLiveTarget = {
    kind: "desktop",
    canLook: true,

    async start(cb) {
      if (phase !== "idle") throw new Error("Desktop control has already been started.");
      onBatch = cb;
      phase = "starting";
      const started = new Promise<void>((resolve, reject) => {
        ready = { resolve, reject };
      });
      const timer = setTimeout(
        () => ready?.reject(new Error("Desktop control didn't start in time.")),
        limits.ready,
      );
      try {
        await transport.start(handleLine, handleExit);
        await started;
      } catch (e) {
        phase = "stopped";
        // Even when it already exited: this also drops the relay's listeners.
        await transport.kill().catch(() => {});
        throw e instanceof Error ? e : new Error(message(e));
      } finally {
        clearTimeout(timer);
        ready = null;
      }
      phase = "running";
    },

    async act(action: LiveAction, speed: LiveSpeed): Promise<LiveActResult> {
      if (action.kind === "open") return { ok: false, error: "Opening addresses works in a browser target." };
      if (phase !== "running") return { ok: false, error: NOT_RUNNING };
      const delayMs = SPEED_DELAY_MS[speed] ?? 0;
      try {
        const ev = await request({ type: "act", action, delayMs }, limits.act + delayMs);
        if (ev.type !== "result") return { ok: false, error: "Unexpected answer from the desktop." };
        const out: LiveActResult = { ok: !!ev.ok };
        if (ev.error) out.error = ev.error;
        if (ev.note) out.note = ev.note;
        return out;
      } catch (e) {
        return { ok: false, error: message(e) };
      }
    },

    async readText(maxChars = 20_000) {
      const ev = await request({ type: "text", max: maxChars }, limits.read);
      return ev.type === "text" && typeof ev.text === "string" ? ev.text.slice(0, maxChars) : "";
    },

    async look() {
      try {
        const ev = await request({ type: "look" }, limits.read);
        return ev.type === "image" && typeof ev.dataUrl === "string" ? ev.dataUrl : null;
      } catch {
        return null;
      }
    },

    async pin(title) {
      try {
        const ev = await request({ type: "pin", title }, limits.read);
        if (ev.type !== "result") return { ok: false, error: "Unexpected answer from the desktop." };
        const out: LiveActResult = { ok: !!ev.ok };
        if (ev.error) out.error = ev.error;
        if (ev.note) out.note = ev.note;
        return out;
      } catch (e) {
        return { ok: false, error: message(e) };
      }
    },

    async windows() {
      const ev = await request({ type: "windows" }, limits.read);
      return ev.type === "windows" && Array.isArray(ev.windows) ? ev.windows : [];
    },

    async stop() {
      if (phase === "stopped" || phase === "stopping") return;
      if (phase === "idle") {
        phase = "stopped";
        return;
      }
      phase = "stopping";
      failAll("Desktop control stopped.");
      if (!exited) {
        const gone = new Promise<void>((resolve) => {
          onExited = resolve;
        });
        await transport.send(JSON.stringify({ type: "quit" })).catch(() => {});
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([gone, new Promise<void>((resolve) => (timer = setTimeout(resolve, limits.quit)))]);
        clearTimeout(timer);
      }
      // Also drops the relay's listeners, so kill even after a clean exit.
      await transport.kill().catch(() => {});
      phase = "stopped";
      onBatch = null;
    },
  };
  return target;
}
