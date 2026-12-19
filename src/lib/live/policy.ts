/**
 * What Live mode may do on its own, what waits for the user's OK, and what it
 * never does. Checked in the app before every action — not left to the model,
 * because the text it reads comes from web pages that may be written to talk
 * it into things.
 */
import type { LiveAction, LiveNode, LiveSnapshot, LiveTargetKind } from "./types";

export type Verdict =
  | { decision: "allow" }
  | { decision: "confirm"; reason: string }
  | { decision: "block"; reason: string };

export interface PolicyContext {
  target: LiveTargetKind;
  /** The latest screen, to look up what a ref points at. */
  screen: LiveSnapshot | null;
  /**
   * Sites Live may act on. Empty = any. Matches the host and its subdomains:
   * "example.com" allows "shop.example.com".
   */
  allowSites?: string[];
}

/**
 * Words on a button or link that mean the click commits to something:
 * money, a message other people see, or something that can't be taken back.
 * "Cancel" and "Close" are deliberately absent — those are how you back out.
 */
const COMMIT_WORDS = [
  // money
  "pay", "buy", "purchase", "order", "checkout", "check out", "donate", "transfer", "withdraw",
  "deposit", "subscribe", "upgrade", "add payment", "add card", "bid", "tip",
  // messages and publishing
  "send", "post", "publish", "tweet", "reply", "comment", "share", "submit", "invite", "email",
  // destructive
  "delete", "remove", "erase", "discard", "unsubscribe", "close account", "deactivate", "leave",
  "empty trash", "wipe", "reset",
  // commitments and permissions
  "confirm", "sign", "book", "reserve", "apply", "authorize", "authorise", "approve", "grant",
  "allow", "install", "accept invitation", "join",
];

const COMMIT_RE = new RegExp(
  `(^|[^a-z])(${COMMIT_WORDS.map((w) => w.replace(/ /g, "\\s+")).join("|")})([^a-z]|$)`,
  "i",
);

const SEARCHY_RE = /\b(search|find|query|look ?up|filter|go to|address|url)\b/i;

/**
 * Does this label read like a commitment? Links are usually headlines ("Read
 * the post about payments"), so for them only the opening words count — a
 * link that commits says so up front ("Delete account").
 */
export function soundsCommitting(label: string, leadOnly = false): boolean {
  const text = leadOnly ? label.trim().split(/\s+/).slice(0, 2).join(" ") : label;
  return COMMIT_RE.test(text);
}

/** Clicking into a field, or on text, never commits to anything by itself. */
const INERT_ROLES = new Set(["textbox", "searchbox", "combobox", "listbox", "slider", "spinbutton", "heading", "text", "document", "dialog", "alert", "status"]);

function nodeFor(screen: LiveSnapshot | null, ref: string | undefined): LiveNode | undefined {
  if (!screen || !ref) return undefined;
  return screen.nodes.find((n) => n.ref === ref);
}

function focused(screen: LiveSnapshot | null): LiveNode | undefined {
  return screen?.nodes.find((n) => n.states?.includes("focused"));
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function siteAllowed(url: string | undefined, allowSites: string[] | undefined): boolean {
  const list = (allowSites ?? []).map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean);
  if (!list.length || !url) return true;
  const host = hostOf(url);
  if (!host) return false;
  return list.some((s) => host === s || host.endsWith(`.${s}`));
}

function label(n: LiveNode | undefined, ref: string | undefined): string {
  return n?.name ? `"${n.name}"` : ref ?? "that";
}

/** A text field whose Enter does a search, not a submission of something. */
function isSearchField(n: LiveNode | undefined): boolean {
  if (!n) return false;
  return n.role === "searchbox" || (n.role === "combobox" && SEARCHY_RE.test(n.name)) || SEARCHY_RE.test(n.name);
}

function clickVerdict(n: LiveNode | undefined, ref: string | undefined): Verdict {
  if (n?.role === "file") return { decision: "block", reason: "Choosing files is left to you." };
  if (n && !INERT_ROLES.has(n.role) && soundsCommitting(n.name, n.role === "link")) {
    return { decision: "confirm", reason: `${label(n, ref)} may send, buy, delete or commit to something.` };
  }
  return { decision: "allow" };
}

export function judge(action: LiveAction, ctx: PolicyContext): Verdict {
  const screen = ctx.screen;

  if (action.kind === "open") {
    if (ctx.target === "practice") return { decision: "block", reason: "The practice page can't open websites." };
    if (ctx.target === "desktop") return { decision: "block", reason: "Opening addresses works in a browser target." };
    if (!/^https?:\/\//i.test(action.url.trim())) {
      return { decision: "block", reason: "Only http and https addresses can be opened." };
    }
    if (!siteAllowed(action.url, ctx.allowSites)) {
      return { decision: "block", reason: `${hostOf(action.url) ?? "That site"} isn't on your list of allowed sites.` };
    }
    return { decision: "allow" };
  }

  // Everything else acts on the page that's open: that page must be allowed.
  if ((ctx.target === "inapp" || ctx.target === "extension") && !siteAllowed(screen?.url, ctx.allowSites)) {
    return { decision: "block", reason: `${hostOf(screen?.url ?? "") ?? "This site"} isn't on your list of allowed sites.` };
  }

  switch (action.kind) {
    case "click":
      return clickVerdict(nodeFor(screen, action.ref), action.ref);

    case "type": {
      const n = nodeFor(screen, action.ref);
      if (n?.states?.includes("password")) {
        return { decision: "block", reason: "Passwords are typed by you, never by the AI." };
      }
      if (n?.states?.includes("sensitive")) {
        return { decision: "confirm", reason: `${label(n, action.ref)} holds payment or security details.` };
      }
      if (action.submit && !isSearchField(n)) {
        return { decision: "confirm", reason: `Pressing Enter in ${label(n, action.ref)} will submit the form.` };
      }
      return { decision: "allow" };
    }

    case "press": {
      const n = nodeFor(screen, action.ref) ?? focused(screen);
      const key = action.key.trim().toLowerCase();
      if (key === "enter" || key === "return") {
        if (n && (n.role === "textbox" || n.role === "combobox") && !isSearchField(n)) {
          return { decision: "confirm", reason: `Pressing Enter in ${label(n, action.ref)} will submit the form.` };
        }
        if (n && n.role !== "textbox" && n.role !== "searchbox") return clickVerdict(n, action.ref);
      }
      if (key === " " || key === "space") return clickVerdict(n, action.ref);
      // Desktop chords that send, delete or close things without a button to read.
      if (ctx.target === "desktop" && /^(ctrl\+enter|ctrl\+s|alt\+s|shift\+delete|ctrl\+d|alt\+f4|ctrl\+w)$/.test(key.replace(/\s+/g, ""))) {
        return { decision: "confirm", reason: `${action.key} can send, save over or close something.` };
      }
      return { decision: "allow" };
    }

    case "select": {
      const n = nodeFor(screen, action.ref);
      if (n && soundsCommitting(action.option) && !/^(order|sort)\b/i.test(n.name)) {
        return { decision: "confirm", reason: `Choosing "${action.option}" may commit to something.` };
      }
      return { decision: "allow" };
    }

    case "scroll":
      return { decision: "allow" };
  }
}

/** A short description of an action, for the action log and the confirmation card. */
export function describeAction(action: LiveAction, screen: LiveSnapshot | null): string {
  const n = "ref" in action ? nodeFor(screen, action.ref) : undefined;
  const what = n ? `${n.role}${n.name ? ` "${n.name}"` : ""}` : "ref" in action && action.ref ? action.ref : "";
  switch (action.kind) {
    case "click":
      return `Click ${what}`;
    case "type":
      return `Type "${action.text.length > 60 ? `${action.text.slice(0, 59)}…` : action.text}" into ${what}${action.submit ? ", then Enter" : ""}`;
    case "select":
      return `Choose "${action.option}" in ${what}`;
    case "press":
      return `Press ${action.key}${what ? ` on ${what}` : ""}`;
    case "scroll":
      return `Scroll ${action.direction}${what ? ` in ${what}` : ""}`;
    case "open":
      return `Open ${action.url}`;
  }
}
