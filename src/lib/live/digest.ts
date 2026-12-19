/**
 * What the model reads: the screen as a short list of elements, then only what
 * changed. This is the whole point of Live mode — after a click the model is
 * told "+ [e40] dialog "Save changes?"" in a dozen tokens, instead of being sent
 * a fresh 1,500-token screenshot it has to search for the dialog in.
 */
import type { LiveNode, LiveSnapshot } from "./types";

export interface DigestLimits {
  /** Cap on the full-screen text, in characters. */
  fullChars: number;
  /** Cap on a change list, in characters. Past this a full screen is cheaper to read. */
  deltaChars: number;
}

export const DEFAULT_LIMITS: DigestLimits = { fullChars: 9000, deltaChars: 2500 };

function q(s: string): string {
  return JSON.stringify(s);
}

/** One element as a line: `[e3] textbox "Email" = "a@b.c" (focused, required)`. */
export function nodeLine(n: LiveNode): string {
  let s = `[${n.ref}] ${n.role}`;
  if (n.role === "heading" && n.level) s += `(${n.level})`;
  if (n.name) s += ` ${q(n.name)}`;
  if (n.value !== undefined) s += ` = ${q(n.value)}`;
  if (n.states?.length) s += ` (${n.states.join(", ")})`;
  return s;
}

function header(s: LiveSnapshot): string {
  const where = s.app ? ` in ${s.app}` : "";
  const url = s.url ? ` ${s.url}` : "";
  return `${q(s.title || "Untitled")}${where}${url}`;
}

function cap(lines: string[], max: number): { text: string; dropped: number } {
  let used = 0;
  let i = 0;
  for (; i < lines.length; i++) {
    const len = lines[i].length + 1;
    if (used + len > max) break;
    used += len;
  }
  return { text: lines.slice(0, i).join("\n"), dropped: lines.length - i };
}

/** The whole screen, for the start of a session or after a page change. */
export function formatFull(s: LiveSnapshot, limits: DigestLimits = DEFAULT_LIMITS): string {
  const head = `Screen: ${header(s)}`;
  if (!s.nodes.length) return `${head}\n(nothing on it can be read or clicked yet)`;
  const { text, dropped } = cap(s.nodes.map(nodeLine), limits.fullChars);
  const more = dropped + (s.truncated ? 1 : 0);
  return more ? `${head}\n${text}\n… more not shown — scroll or use read_text` : `${head}\n${text}`;
}

function sameNode(a: LiveNode, b: LiveNode): boolean {
  return (
    a.role === b.role &&
    a.name === b.name &&
    a.value === b.value &&
    a.level === b.level &&
    (a.states ?? []).join() === (b.states ?? []).join()
  );
}

export interface Delta {
  added: LiveNode[];
  removed: LiveNode[];
  changed: LiveNode[];
  /** The title or address changed. */
  moved: boolean;
}

export function diff(prev: LiveSnapshot, next: LiveSnapshot): Delta {
  const before = new Map(prev.nodes.map((n) => [n.ref, n]));
  const after = new Set<string>();
  const added: LiveNode[] = [];
  const changed: LiveNode[] = [];
  for (const n of next.nodes) {
    after.add(n.ref);
    const old = before.get(n.ref);
    if (!old) added.push(n);
    else if (!sameNode(old, n)) changed.push(n);
  }
  const removed = prev.nodes.filter((n) => !after.has(n.ref));
  const moved = prev.title !== next.title || (prev.url ?? "") !== (next.url ?? "") || (prev.app ?? "") !== (next.app ?? "");
  return { added, removed, changed, moved };
}

export function isEmpty(d: Delta): boolean {
  return !d.added.length && !d.removed.length && !d.changed.length && !d.moved;
}

/** A different page or window: refs from before mean nothing any more. */
export function isNewScreen(prev: LiveSnapshot, next: LiveSnapshot): boolean {
  if ((prev.app ?? "") !== (next.app ?? "")) return true;
  if (!prev.url || !next.url) return prev.title !== next.title && sharedRefs(prev, next) < 0.2;
  const strip = (u: string) => u.replace(/#.*$/, "");
  if (strip(prev.url) !== strip(next.url)) return true;
  // A reload keeps the address but replaces every element.
  return sharedRefs(prev, next) === 0 && prev.nodes.length > 0 && next.nodes.length > 0;
}

function sharedRefs(a: LiveSnapshot, b: LiveSnapshot): number {
  if (!a.nodes.length || !b.nodes.length) return 0;
  const refs = new Set(a.nodes.map((n) => n.ref));
  return b.nodes.filter((n) => refs.has(n.ref)).length / Math.max(a.nodes.length, b.nodes.length);
}

/** Removed elements are named briefly: the model only needs to know they're gone. */
function goneLine(n: LiveNode): string {
  return `[${n.ref}] ${n.role}${n.name ? ` ${q(n.name)}` : ""}`;
}

export function formatDelta(prev: LiveSnapshot, next: LiveSnapshot, d: Delta = diff(prev, next)): string {
  const lines: string[] = [];
  if (d.moved) lines.push(`Now: ${header(next)}`);
  for (const n of d.added) lines.push(`+ ${nodeLine(n)}`);
  for (const n of d.changed) lines.push(`~ ${nodeLine(n)}`);
  for (const n of d.removed) lines.push(`- ${goneLine(n)}`);
  return lines.join("\n");
}

export interface DigestResult {
  kind: "full" | "delta" | "none";
  text: string;
}

/**
 * What to tell the model about the move from `prev` to `next`: nothing if
 * nothing it can see changed; the changes if they're a small part of the
 * screen; the whole screen if it's a new page or the change list would be
 * longer than just reading it again.
 */
export function digest(
  prev: LiveSnapshot | null,
  next: LiveSnapshot,
  limits: DigestLimits = DEFAULT_LIMITS,
): DigestResult {
  if (!prev || isNewScreen(prev, next)) return { kind: "full", text: formatFull(next, limits) };
  const d = diff(prev, next);
  if (isEmpty(d)) return { kind: "none", text: "" };
  const text = formatDelta(prev, next, d);
  const churn = d.added.length + d.removed.length + d.changed.length;
  if (text.length > limits.deltaChars || churn > Math.max(12, next.nodes.length * 0.6)) {
    return { kind: "full", text: formatFull(next, limits) };
  }
  return { kind: "delta", text };
}

/** A rough token count (~4 characters a token), for the cost meter and the benchmark. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
