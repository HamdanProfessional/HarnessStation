/**
 * A minimal Chrome DevTools Protocol driver for the Live observer tests and
 * benchmark. The observer is DOM code, and this repo has no jsdom — and a fake
 * DOM wouldn't answer the questions that matter anyway (is the event trusted,
 * does React see the value, what does :modal match). So these run in a real
 * headless Chrome, when one is installed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  return candidates.find((p): p is string => !!p && existsSync(p)) ?? null;
}

/** A served file that isn't plain HTML, or that needs headers (a script policy, say). */
export interface ServedPage {
  body: string;
  type?: string;
  headers?: Record<string, string>;
}

/** Serve a few in-memory pages on a random loopback port. */
export async function servePages(pages: Record<string, string | ServedPage>): Promise<{ base: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    const page = pages[(req.url ?? "/").split("?")[0]];
    if (page == null) {
      res.writeHead(404).end();
      return;
    }
    const p = typeof page === "string" ? { body: page } : page;
    res.writeHead(200, { "content-type": p.type ?? "text/html; charset=utf-8", ...p.headers }).end(p.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, close: () => server.close() };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Extensions.loadUnpacked over the debugging pipe (fd 3 in, fd 4 out, NUL-separated JSON). */
async function loadUnpacked(proc: ChildProcess, path: string): Promise<string> {
  const toChrome = proc.stdio[3] as NodeJS.WritableStream;
  const fromChrome = proc.stdio[4] as NodeJS.ReadableStream;
  return new Promise<string>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("Chrome didn't answer Extensions.loadUnpacked")), 15_000);
    fromChrome.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let end: number;
      while ((end = buf.indexOf("\0")) >= 0) {
        const msg = JSON.parse(buf.slice(0, end)) as { id?: number; result?: { id: string }; error?: { message: string } };
        buf = buf.slice(end + 1);
        if (msg.id !== 1) continue;
        clearTimeout(timer);
        if (msg.result?.id) resolve(msg.result.id);
        else reject(new Error(`Extensions.loadUnpacked: ${msg.error?.message ?? "no id"}`));
      }
    });
    toChrome.write(`${JSON.stringify({ id: 1, method: "Extensions.loadUnpacked", params: { path } })}\0`);
  });
}

export class Cdp {
  private ws!: WebSocket;
  private proc!: ChildProcess;
  private dir!: string;
  private id = 0;
  private waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners: Array<(method: string, params: Record<string, unknown>) => void> = [];
  /** The DevTools HTTP port. */
  port = "";
  /** The id of the extension loaded with `extension`. */
  extensionId = "";

  /**
   * `extension`: load this unpacked extension. Branded Chrome (137+) ignores
   * --load-extension, so it goes in through the DevTools protocol instead
   * (Extensions.loadUnpacked), which only answers over a debugging pipe.
   */
  static async launch(chrome: string, opts: { extension?: string } = {}): Promise<Cdp> {
    const c = new Cdp();
    c.dir = mkdtempSync(join(tmpdir(), "hs-live-"));
    c.proc = spawn(
      chrome,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        ...(opts.extension ? ["--remote-debugging-pipe", "--enable-unsafe-extension-debugging"] : ["--disable-extensions"]),
        `--user-data-dir=${c.dir}`,
        "--remote-debugging-port=0",
        "--window-size=1280,900",
        "about:blank",
      ],
      { stdio: opts.extension ? ["ignore", "ignore", "ignore", "pipe", "pipe"] : "ignore" },
    );
    if (opts.extension) c.extensionId = await loadUnpacked(c.proc, opts.extension);
    let port = "";
    for (let i = 0; i < 200 && !port; i++) {
      try {
        port = readFileSync(join(c.dir, "DevToolsActivePort"), "utf8").split("\n")[0].trim();
      } catch {
        await sleep(50);
      }
    }
    if (!port) throw new Error("Chrome didn't open a debugging port");
    c.port = port;
    let page: { webSocketDebuggerUrl: string } | undefined;
    for (let i = 0; i < 100 && !page; i++) {
      const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
        type: string;
        webSocketDebuggerUrl: string;
      }>;
      page = list.find((t) => t.type === "page");
      if (!page) await sleep(50);
    }
    if (!page) throw new Error("Chrome has no page target");
    c.ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      c.ws.onopen = () => resolve();
      c.ws.onerror = () => reject(new Error("couldn't connect to Chrome"));
    });
    c.ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (msg.id != null) {
        const w = c.waiting.get(msg.id);
        c.waiting.delete(msg.id);
        if (msg.error) w?.reject(new Error(msg.error.message));
        else w?.resolve(msg.result);
      } else if (msg.method) {
        for (const l of c.listeners) l(msg.method, msg.params ?? {});
      }
    };
    await c.send("Page.enable");
    await c.send("Runtime.enable");
    return c;
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluate an expression in the page and return its JSON value. */
  async eval<T>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value?: T }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
    );
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "evaluation failed");
    }
    return r.result.value as T;
  }

  async navigate(url: string): Promise<void> {
    const loaded = new Promise<void>((resolve) => {
      const l = (method: string) => {
        if (method === "Page.loadEventFired") {
          this.listeners = this.listeners.filter((x) => x !== l);
          resolve();
        }
      };
      this.listeners.push(l);
    });
    await this.send("Page.navigate", { url });
    await loaded;
  }

  /** A real (trusted) mouse click at page coordinates. */
  async mouseClick(x: number, y: number): Promise<void> {
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }

  /** A real (trusted) key press. */
  async key(key: string, code: string, keyCode: number): Promise<void> {
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
  }

  async screenshot(format: "png" | "jpeg" = "png"): Promise<string> {
    const r = await this.send<{ data: string }>("Page.captureScreenshot", { format, ...(format === "jpeg" ? { quality: 60 } : {}) });
    return r.data;
  }

  /**
   * Ends Chrome and deletes its throwaway profile. Await it: a timer-based
   * delete never ran once the test run exited, and every run left ~20 MB of
   * profile in the temp folder.
   */
  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      /* gone */
    }
    const p = this.proc;
    const exited =
      p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise<void>((r) => p.once("exit", () => r()));
    p.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
    // Chrome's helper processes let go of the files a moment after it exits.
    await rm(this.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }).catch(() => {
      /* left in temp */
    });
  }
}
