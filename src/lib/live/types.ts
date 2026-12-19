/**
 * Live mode: a model that watches the screen as a stream of changes and acts on
 * it while you talk, instead of the screenshot → send → act → screenshot loop.
 *
 * Three moving parts, each behind an interface here so they can be swapped and
 * tested on their own:
 *
 *   LiveTarget  what is being controlled — the practice page, the in-app
 *               browser, the user's Chrome (extension) or the Windows desktop.
 *               It reports what's on screen as text (LiveSnapshot) whenever it
 *               changes, and performs actions by element ref, not by pixel.
 *   LiveModel   the model session — a realtime speech model (OpenAI Realtime,
 *               Gemini Live) or any chat model with tools. It stays connected
 *               for the whole session, so each step doesn't re-send the world.
 *   LiveSession the loop between them (session.ts): screen changes go in as
 *               context, tool calls come out as actions, the user's input always
 *               wins, and sensitive actions wait for a yes.
 */

// ---------------------------------------------------------------- perception

/** One thing on screen the model can refer to and act on. */
export interface LiveNode {
  /** Stable for as long as the element exists: "e12" in a page, "d12" on the desktop. */
  ref: string;
  /** button, link, textbox, checkbox, radio, combobox, option, tab, menuitem, heading, dialog, alert, text, … */
  role: string;
  /** Accessible name, trimmed. */
  name: string;
  /** Current value. Never present for password fields. */
  value?: string;
  /**
   * focused | disabled | checked | unchecked | mixed | expanded | collapsed |
   * selected | required | invalid | password | readonly | offscreen
   */
  states?: string[];
  /** Heading level, when role is "heading". */
  level?: number;
}

/** What is on screen right now, as text. */
export interface LiveSnapshot {
  title: string;
  /** Page URL, for browser targets. */
  url?: string;
  /** Application (process) name, for the desktop target. */
  app?: string;
  nodes: LiveNode[];
  /** More elements existed than were listed (the list is capped). */
  truncated?: boolean;
  /** The screen shows it's still working: a spinner, a progress bar, "Loading…". */
  busy?: boolean;
}

/** Things that happen that aren't a change in what's on screen. */
export type LiveSignal =
  | { type: "navigated"; url: string; title: string }
  /** The user touched the mouse or keyboard themselves — they take over. */
  | { type: "user-input"; kind: "pointer" | "keyboard" }
  /** The user asked to stop from inside the target (e.g. Escape twice). */
  | { type: "stop"; reason: string }
  /** The desktop target's foreground window changed. */
  | { type: "window"; title: string; app?: string }
  | { type: "error"; message: string };

/** One delivery from a target: a fresh snapshot (only if something changed) plus signals. */
export interface LiveBatch {
  snapshot?: LiveSnapshot;
  signals: LiveSignal[];
}

// ---------------------------------------------------------------- action

export type LiveAction =
  | { kind: "click"; ref: string }
  /** Type into a field. `replace` clears it first (default true); `submit` presses Enter after. */
  | { kind: "type"; ref: string; text: string; replace?: boolean; submit?: boolean }
  /** Choose an option in a select / combobox / list, by its visible text or value. */
  | { kind: "select"; ref: string; option: string }
  /** A key or chord: "Enter", "Escape", "Tab", "ArrowDown", "ctrl+a". Sent to `ref` if given, else the focus. */
  | { kind: "press"; key: string; ref?: string }
  | { kind: "scroll"; direction: "up" | "down"; ref?: string }
  /** Browser targets only. */
  | { kind: "open"; url: string };

export interface LiveActResult {
  ok: boolean;
  error?: string;
  /** Anything worth telling the model that the next snapshot won't show. */
  note?: string;
}

/**
 * How fast actions happen. The model's speed is the model's; this is the
 * pause before each action, so a person watching can follow along.
 */
export type LiveSpeed = "deliberate" | "normal" | "instant";

export const SPEED_DELAY_MS: Record<LiveSpeed, number> = {
  deliberate: 700,
  normal: 220,
  instant: 0,
};

export type LiveTargetKind = "practice" | "inapp" | "extension" | "desktop";

export interface LiveTarget {
  readonly kind: LiveTargetKind;
  /** Whether look() can return a picture of the screen. */
  readonly canLook: boolean;
  /**
   * Begin observing. `onBatch` receives an initial snapshot promptly, then a
   * batch whenever the screen changes or a signal fires. Changes are coalesced
   * by the target (~100–150 ms), so a burst of DOM churn is one batch.
   */
  start(onBatch: (b: LiveBatch) => void): Promise<void>;
  act(action: LiveAction, speed: LiveSpeed): Promise<LiveActResult>;
  /** The readable text on screen, for when the model needs to read rather than act. */
  readText(maxChars?: number): Promise<string>;
  /** A JPEG data URL of what's on screen, for content that has no text (charts, images, canvas). */
  look?(): Promise<string | null>;
  stop(): Promise<void>;
}

// ---------------------------------------------------------------- model

export interface LiveToolDef {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
}

export interface LiveToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LiveUsage {
  input: number;
  output: number;
}

export interface LiveModelEvents {
  /** What the user said, as recognised. `final` once the utterance is complete. */
  onUserTranscript(text: string, final: boolean): void;
  /** Streaming text of the reply (or the transcript of its spoken reply). */
  onAssistantText(delta: string): void;
  /** The reply for this turn is complete. */
  onAssistantTurnDone(text: string): void;
  /** Spoken reply audio, 16-bit mono PCM. */
  onAudio(pcm: Int16Array, sampleRate: number): void;
  /** The model wants an action run. Answer with sendToolResult(call.id, …). */
  onToolCall(call: LiveToolCall): void;
  /** The user started talking — stop playback, the user goes first. */
  onSpeechStarted(): void;
  onUsage(usage: LiveUsage): void;
  onError(message: string): void;
  onClose(reason?: string): void;
}

export interface LiveModelConfig {
  instructions: string;
  tools: LiveToolDef[];
  /** Speak replies (when the model can). */
  audioOut: boolean;
  /** Voice name, for models that speak. */
  voice?: string;
}

export interface LiveModel {
  /** Shown in the UI: "OpenAI Realtime · gpt-realtime". */
  readonly label: string;
  /** Takes a continuous microphone stream (sendAudio) rather than typed/dictated turns. */
  readonly audioIn: boolean;
  /** Sample rate sendAudio expects, in Hz (0 when audioIn is false). */
  readonly inputRate: number;
  /** Accepts images (sendImage). */
  readonly vision: boolean;
  /**
   * A small model, such as one running on this computer. It gets each tool
   * without the optional settings that only fine-tune it, which small models
   * fill in and then repeat.
   */
  readonly small?: boolean;
  connect(cfg: LiveModelConfig, ev: LiveModelEvents): Promise<void>;
  /** A typed (or dictated) instruction from the user. Starts a response. */
  sendText(text: string): void;
  /** Background context — screen changes. Never starts a response by itself. */
  addContext(text: string): void;
  /** 16-bit mono PCM at `inputRate`. */
  sendAudio(pcm: Int16Array): void;
  /** The user stopped talking (local gate closed); lets the server end the turn. */
  endAudio(): void;
  sendImage(dataUrl: string): void;
  /** The result of an onToolCall. The model continues once every pending call is answered. */
  sendToolResult(callId: string, name: string, output: string): void;
  /** Stop the current response (barge-in, takeover, stop). */
  cancel(): void;
  close(): void;
}
