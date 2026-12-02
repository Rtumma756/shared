/**
 * Shared Gemini Live voice engine — the "live voice" path for Genie Talk
 * in any app.
 *
 * Base: Interview Prep Coach's lib/coach-live.ts (itself adapted from
 * IndiaInvest's lib/genie-live.ts), plus the IndiaInvest mic gate carried
 * over in full (see micSendAllowed / sendMicAudio / interruptByUser
 * below). Gemini Live is a native speech-to-speech session: it listens
 * AND speaks, with barge-in (interrupt Genie mid-sentence) and
 * sub-second turn-taking.
 *
 * Free tier: model gemini-3.8-live on the Gemini free tier ($0 at the
 * user's usage; input/output audio free up to the published caps, hard
 * stop on 429 — no charge). The browser never sees the API key: the
 * session connects with a short-lived ephemeral token minted by the
 * app's token route (the app supplies `fetchToken`; the route itself
 * stays in the app — see ./token.ts for the shared client helper).
 *
 * Audio: mic via getUserMedia + AudioWorklet, resampled to 16 kHz PCM
 * in the worklet; model audio comes back as 24 kHz PCM and is played
 * gaplessly through scheduled AudioContext buffers. Barge-in stops
 * playback the moment the server says the user interrupted.
 *
 * Safety valves (an open mic bills input, and a session can run away):
 *  - idle auto-end: ~60 s with no user speech and no model speech ends
 *    the session (mandatory);
 *  - max session: a proactive resumption reconnect at ~9 minutes, so
 *    the server never force-closes the call mid-sentence (GoAway is
 *    handled the same way);
 *  - one automatic reconnect on an unexpected drop, using the session
 *    resumption handle + a fresh token; after that the failure is
 *    surfaced honestly and the caller falls back (browser voice).
 *
 * Test hook (no production effect): when `window.__SHARED_LIVE_TEST__`
 * is set, `connect` is taken from there instead of the real SDK, and
 * `idleMs` / `maxSessionMs` override the timers — a Playwright suite
 * drives the whole engine through a mock transport this way. Legacy
 * alias for Interview Prep Coach: `window.__COACH_LIVE_TEST__` is
 * accepted as a fallback hook name, and the debug object is written to
 * BOTH `window.__SHARED_LIVE_DEBUG__` and `window.__COACH_LIVE_DEBUG__`,
 * so the existing Interview Prep suite keeps passing without edits.
 */
import {
  GoogleGenAI,
  Modality,
  type LiveServerMessage,
  type Tool,
} from "@google/genai";

export const LIVE_MODEL = "gemini-3.8-live";
/** Mic in: 16 kHz 16-bit PCM mono. Model out: 24 kHz 16-bit PCM mono. */
export const LIVE_INPUT_RATE = 16000;
export const LIVE_OUTPUT_RATE = 24000;
/** Silence (no user speech, no model speech) that ends the session. */
export const LIVE_IDLE_END_MS = 60_000;
/** Proactive resumption reconnect before the server ends a long call. */
export const LIVE_MAX_SESSION_MS = 9 * 60 * 1000;
/** After the last model buffer drains, hold the mic gate this long so
 * the speaker echo dies before the mic opens again. */
export const MIC_GATE_TAIL_MS = 250;
/** Tap-to-interrupt window: after the user taps the mic circle while
 * Genie speaks, the mic stays open this long for their voice to reach
 * the server and end the model's turn for real. */
export const BARGE_IN_WINDOW_MS = 5_000;
/** A resumption held back because the model was speaking reconnects
 * no later than this after it fell due (server session cap). */
export const RESUMPTION_GRACE_MS = 60_000;

export type LiveVoiceState = "connecting" | "listening" | "speaking" | "ended";
export type LiveFailureKind =
  | "no-key"
  | "rate-limited"
  | "unavailable"
  | "mic-denied"
  | "unsupported";

export interface LiveEngineCallbacks {
  onState: (state: LiveVoiceState) => void;
  onUserTranscript: (text: string, isFinal: boolean) => void;
  onModelTranscript: (text: string, isFinal: boolean) => void;
  onTurnComplete: (userText: string, modelText: string) => void;
  onFailure: (kind: LiveFailureKind) => void;
  onIdleEnd: () => void;
}

export interface LiveFetchTokenResult {
  token?: string;
  /** "no-key" | "rate-limited" | "unavailable" — mirrors the token route. */
  error?: string;
}

export interface LiveSessionLike {
  sendRealtimeInput: (params: { audio?: { data?: string; mimeType?: string } }) => void;
  sendClientContent: (params: {
    turns?: Array<{ role: string; parts: Array<{ text: string }> }>;
    turnComplete?: boolean;
  }) => void;
  sendToolResponse: (params: {
    functionResponses: Array<{
      id?: string;
      name?: string;
      response?: Record<string, unknown>;
    }>;
  }) => void;
  sendContextUpdate: (params: { systemInstruction?: string }) => void;
  close: () => void;
}

export interface LiveTransport {
  connect: (opts: {
    model: string;
    config: Record<string, unknown>;
    callbacks: {
      onopen: () => void;
      onmessage: (msg: LiveServerMessage) => void;
      onerror: (e: unknown) => void;
      onclose: () => void;
    };
  }) => Promise<LiveSessionLike>;
}

interface LiveTestHook {
  connect?: LiveTransport["connect"];
  idleMs?: number;
  /** Proactive-resumption override (tests only) — defaults to LIVE_MAX_SESSION_MS. */
  maxSessionMs?: number;
}

function getTestHook(): LiveTestHook | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    __SHARED_LIVE_TEST__?: LiveTestHook;
    /** Legacy alias for Interview Prep Coach's suite. */
    __COACH_LIVE_TEST__?: LiveTestHook;
  };
  const hook = w.__SHARED_LIVE_TEST__ ?? w.__COACH_LIVE_TEST__;
  return hook && typeof hook === "object" ? hook : null;
}

/** AudioWorklet processor: resample mic input to 16 kHz Int16 PCM. */
const CAPTURE_WORKLET = `
class SharedCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.pos = 0;
    this.carry = new Float32Array(0);
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;
    const merged = new Float32Array(this.carry.length + input.length);
    merged.set(this.carry, 0);
    merged.set(input, this.carry.length);
    this.carry = merged;
    const out = [];
    while (this.pos + 1 < this.carry.length) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      out.push(this.carry[i] + (this.carry[i + 1] - this.carry[i]) * frac);
      this.pos += this.step;
    }
    const consumed = Math.floor(this.pos);
    if (consumed > 0) {
      this.carry = this.carry.slice(consumed);
      this.pos -= consumed;
    }
    if (out.length > 0) {
      const pcm = new Int16Array(out.length);
      for (let n = 0; n < out.length; n++) {
        const s = Math.max(-1, Math.min(1, out[n]));
        pcm[n] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor('shared-capture', SharedCaptureProcessor);
`;

function pcmToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
  }
  return btoa(binary);
}

function base64ToPcm(b64: string): Int16Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

function isRateLimitError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  return /429|RESOURCE_EXHAUSTED|quota|exceeded/i.test(msg);
}

export type LiveToolHandler = (
  name: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export interface LiveSessionOptions {
  fetchToken: () => Promise<LiveFetchTokenResult>;
  systemInstruction: string;
  callbacks: LiveEngineCallbacks;
  /** Function tools for the session (Genie Talk only — answer capture
   * uses liveTools(), i.e. none). Executed client-side against
   * already-loaded app data; zero extra API cost. */
  tools?: Tool[];
  /** Handler for a function tool call. Absent when there are no tools. */
  onToolCall?: LiveToolHandler;
  /** Idle auto-end override (tests only) — defaults to LIVE_IDLE_END_MS. */
  idleMs?: number;
  /** Proactive-resumption override (tests only) — defaults to LIVE_MAX_SESSION_MS. */
  maxSessionMs?: number;
}

export class LiveSession {
  private opts: LiveSessionOptions;
  private session: LiveSessionLike | null = null;
  private audioCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private captureNode: AudioWorkletNode | ScriptProcessorNode | null = null;
  private playSources = new Set<AudioBufferSourceNode>();
  private playCursor = 0;
  private resumptionHandle: string | null = null;
  private state: LiveVoiceState = "connecting";
  private ended = false;
  private reconnectAttempts = 0;
  private lastActivityAt = 0;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private maxSessionTimer: ReturnType<typeof setTimeout> | null = null;
  private userTranscript = "";
  private modelTranscript = "";
  /** Mic gate: while the model is speaking, the mic stream is NOT sent
   * to the server — on a phone the speaker's own voice reaches the mic
   * and the server VAD reads it as the user interrupting, which cuts
   * Genie's reply mid-sentence. `micGateUntil` is the earliest time
   * mic frames may flow again after playback drains (echo tail). */
  private micGateUntil = 0;
  /** Set by a deliberate tap on the mic circle while Genie speaks:
   * the user means to interrupt, so mic frames flow again even while
   * the model is still generating (the server VAD then ends its turn
   * for real). Cleared on `interrupted`, `turnComplete`, or timeout. */
  private bargeInOpen = false;
  private bargeInTimer: ReturnType<typeof setTimeout> | null = null;
  /** Snapshot push that arrived while the model was speaking: held
   * back (a user-role turn injected mid-generation cuts the reply)
   * and sent when the turn completes. */
  private pendingSnapshot: string | null = null;
  /** The 9-min (or goAway) resumption fell due while the model was
   * speaking: held back until the turn completes instead of cutting
   * the reply to reconnect. A hard deadline reconnects regardless. */
  private resumptionPending = false;
  private resumptionDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  /** How the last playback stop happened: an `interrupted` stop means
   * the user is speaking right now, so no echo-tail delay applies;
   * a natural drain gets the tail. Reset when new audio starts. */
  private lastPlaybackStopReason: "interrupt" | null = null;

  constructor(opts: LiveSessionOptions) {
    this.opts = opts;
  }

  private setState(s: LiveVoiceState) {
    if (this.state === s) return;
    this.state = s;
    this.opts.callbacks.onState(s);
    this.debug();
  }

  /** Test-only: expose state + playback/gate activity when the test
   * hook is present, so Playwright can prove barge-in stops playback
   * and the idle timer ends the session. Written to both the shared
   * name and the legacy `__COACH_LIVE_DEBUG__` alias (Interview Prep
   * Coach's suite reads the legacy name). No production effect. */
  private debug() {
    if (typeof window === "undefined" || !getTestHook()) return;
    const dbg = {
      state: this.state,
      playing: this.playSources.size > 0,
      hasResumptionHandle: this.resumptionHandle !== null,
      gated: !this.micSendAllowed(),
      pendingSnapshot: this.pendingSnapshot !== null,
      resumptionPending: this.resumptionPending,
      bargeInOpen: this.bargeInOpen,
    };
    const w = window as unknown as {
      __SHARED_LIVE_DEBUG__?: unknown;
      /** Legacy alias for Interview Prep Coach's suite. */
      __COACH_LIVE_DEBUG__?: unknown;
    };
    w.__SHARED_LIVE_DEBUG__ = dbg;
    w.__COACH_LIVE_DEBUG__ = dbg;
  }

  /** May mic audio flow to the server right now? Closed while the
   * model is speaking or its audio is still playing (echo guard),
   * and for a short tail after playback drains — unless the user
   * deliberately tapped to interrupt (bargeInOpen). */
  micSendAllowed(): boolean {
    if (this.ended || this.bargeInOpen) return !this.ended;
    if (this.state === "speaking" || this.playSources.size > 0) return false;
    return Date.now() >= this.micGateUntil;
  }

  /** One send site for mic audio (worklet + ScriptProcessor paths):
   * drops frames while the mic gate is closed — while the model is
   * speaking, the mic hears the speaker, and the server VAD would
   * read that echo as the user interrupting and cut the reply. */
  private sendMicAudio(pcm: Int16Array) {
    if (!this.session || !pcm.length || !this.micSendAllowed()) return;
    try {
      this.session.sendRealtimeInput({
        audio: { data: pcmToBase64(pcm), mimeType: `audio/pcm;rate=${LIVE_INPUT_RATE}` },
      });
    } catch {
      /* session closing */
    }
  }

  /** The user tapped the mic circle while Genie was speaking: stop
   * its reply at once and open the mic so their voice — not the
   * speaker's echo — reaches the server and ends the model's turn
   * for real. No-op when nothing is playing. */
  interruptByUser() {
    if (this.ended) return;
    if (this.state !== "speaking" && this.playSources.size === 0) return;
    this.stopPlayback("interrupt");
    this.setState("listening");
    this.touchActivity();
    this.bargeInOpen = true;
    if (this.bargeInTimer) clearTimeout(this.bargeInTimer);
    this.bargeInTimer = setTimeout(() => {
      this.bargeInOpen = false;
      this.debug();
    }, BARGE_IN_WINDOW_MS);
    this.debug();
  }

  private clearBargeIn() {
    this.bargeInOpen = false;
    if (this.bargeInTimer) {
      clearTimeout(this.bargeInTimer);
      this.bargeInTimer = null;
    }
  }

  private touchActivity() {
    this.lastActivityAt = Date.now();
  }

  /** Words the user has spoken in the current turn that have not been
   * committed yet (no turnComplete arrived). The caller commits this
   * text into the answer box when the session ends or fails, so spoken
   * words are never lost. */
  getPendingUserTranscript(): string {
    return this.userTranscript.trim();
  }

  /** Send a plain instruction turn to the model (no new turn). */
  sendInstruction(text: string) {
    if (!this.session || this.ended) return;
    try {
      this.session.sendClientContent({
        turns: [{ role: "user", parts: [{ text }] }],
        turnComplete: false,
      });
    } catch {
      /* session closing — ignore */
    }
  }

  /** Push a fresh data snapshot into the running session (no new
   * turn), so the model answers from current numbers when the app's
   * data changes mid-conversation. Never injected while the model is
   * generating — the server treats a user-role turn as new user input
   * and cuts the reply to answer it. While the model speaks the
   * snapshot is held and sent when the turn completes (finishTurn). */
  pushSnapshot(snapshotText: string) {
    if (!this.session || this.ended) return;
    if (this.state === "speaking" || this.playSources.size > 0 || this.bargeInOpen) {
      this.pendingSnapshot = snapshotText;
      this.debug();
      return;
    }
    this.sendSnapshotNow(snapshotText);
  }

  private sendSnapshotNow(snapshotText: string) {
    if (!this.session || this.ended) return;
    try {
      this.session.sendClientContent({
        turns: [{ role: "user", parts: [{ text: snapshotText }] }],
        turnComplete: false,
      });
    } catch {
      /* session closing — ignore */
    }
  }

  /** Start the session: token -> mic -> Live connect. */
  async start(): Promise<void> {
    if (this.ended) return;
    this.setState("connecting");
    this.touchActivity();
    if (
      typeof window === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      !(window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext) ||
      !window.WebSocket
    ) {
      this.fail("unsupported");
      return;
    }
    const tokenResult = await this.opts.fetchToken();
    if (this.ended) return;
    if (!tokenResult.token) {
      this.fail(
        tokenResult.error === "rate-limited"
          ? "rate-limited"
          : tokenResult.error === "no-key"
            ? "no-key"
            : "unavailable",
      );
      return;
    }
    try {
      await this.startMic();
    } catch (e) {
      if (this.ended) return;
      const name = e instanceof Error ? e.name : "";
      this.fail(name === "NotAllowedError" || name === "SecurityError" ? "mic-denied" : "unsupported");
      return;
    }
    if (this.ended) return;
    try {
      await this.connectLive(tokenResult.token, null);
    } catch (e) {
      if (this.ended) return;
      this.fail(isRateLimitError(e) ? "rate-limited" : "unavailable");
      return;
    }
    // Test-only: expose the session so Playwright can drive engine
    // methods directly (pushSnapshot / interruptByUser) without going
    // through app state changes. No production effect.
    if (getTestHook()) {
      (window as unknown as { __SHARED_LIVE_SESSION__?: LiveSession }).__SHARED_LIVE_SESSION__ = this;
    }
    this.startTimers();
  }

  private async connectLive(token: string, resumptionHandle: string | null): Promise<void> {
    const config: Record<string, unknown> = {
      responseModalities: [Modality.AUDIO],
      systemInstruction: this.opts.systemInstruction,
      tools: this.opts.tools ?? ([] as Tool[]),
      sessionResumption: resumptionHandle ? { handle: resumptionHandle } : {},
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    };
    const callbacks = {
      onopen: () => {
        this.touchActivity();
        this.setState("listening");
      },
      onmessage: (msg: LiveServerMessage) => this.handleMessage(msg),
      onerror: (e: unknown) => {
        if (this.ended) return;
        if (isRateLimitError(e)) {
          this.fail("rate-limited");
          return;
        }
        this.handleUnexpectedClose();
      },
      onclose: () => {
        if (this.ended) return;
        this.handleUnexpectedClose();
      },
    };
    const hook = getTestHook();
    if (hook?.connect) {
      this.session = await hook.connect({ model: LIVE_MODEL, config, callbacks });
    } else {
      const ai = new GoogleGenAI({
        apiKey: token,
        httpOptions: { apiVersion: "v1beta" },
      });
      this.session = (await ai.live.connect({
        model: LIVE_MODEL,
        config: config as never,
        callbacks: callbacks as never,
      })) as unknown as LiveSessionLike;
    }
  }

  private handleMessage(msg: LiveServerMessage) {
    if (this.ended) return;
    const content = msg.serverContent;
    if (msg.setupComplete) {
      this.touchActivity();
      this.setState("listening");
    }
    if (msg.sessionResumptionUpdate?.newHandle) {
      this.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.goAway) {
      // Server will end the call soon — resume proactively instead,
      // but not mid-reply: hold it until the turn completes (a
      // reconnect now would cut the reply to save the call).
      if (this.state === "speaking" || this.playSources.size > 0) {
        this.resumptionPending = true;
        this.armResumptionDeadline();
        this.debug();
      } else {
        void this.reconnectWithResumption();
      }
      return;
    }
    if (msg.toolCall?.functionCalls?.length) {
      this.touchActivity();
      void this.handleToolCalls(msg.toolCall.functionCalls);
    }
    if (content?.inputTranscription?.text) {
      const text = content.inputTranscription.text;
      this.touchActivity();
      // Trim each chunk before joining: transcription chunks often
      // arrive with a leading space, which would double up in the
      // captured answer ("engineers  to rebuild...").
      this.userTranscript = (this.userTranscript + " " + text.trim()).trim();
      this.opts.callbacks.onUserTranscript(this.userTranscript, !!content.inputTranscription.finished);
    }
    if (content?.outputTranscription?.text) {
      const text = content.outputTranscription.text;
      this.touchActivity();
      this.modelTranscript = (this.modelTranscript + " " + text.trim()).trim();
      this.setState("speaking");
      this.opts.callbacks.onModelTranscript(this.modelTranscript, !!content.outputTranscription.finished);
    }
    const parts = content?.modelTurn?.parts ?? [];
    for (const part of parts) {
      const inline = (part as { inlineData?: { data?: string; mimeType?: string } }).inlineData;
      if (inline?.data && (inline.mimeType ?? "").startsWith("audio/")) {
        this.touchActivity();
        this.setState("speaking");
        this.playAudio(inline.data);
      }
    }
    if (content?.interrupted) {
      // Barge-in: the user spoke over Genie — stop playback at once.
      // The mic gate opens immediately (no echo tail): the user is
      // speaking right now and their first words must not be dropped.
      this.clearBargeIn();
      this.stopPlayback("interrupt");
      this.setState("listening");
      this.touchActivity();
    }
    if (content?.turnComplete) {
      this.finishTurn();
    }
  }

  /** Execute function tool calls client-side and return the results
   * to the model. Only used by Genie Talk (answer capture declares no
   * tools, so this never runs there). */
  private async handleToolCalls(
    calls: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>,
  ) {
    if (!this.opts.onToolCall) return;
    const responses: Array<{ id?: string; name?: string; response?: Record<string, unknown> }> = [];
    for (const call of calls) {
      if (!call.name) continue;
      try {
        const result = await this.opts.onToolCall(call.name, call.args ?? {});
        responses.push({
          id: call.id,
          name: call.name,
          response: { output: result as Record<string, unknown> },
        });
      } catch {
        responses.push({
          id: call.id,
          name: call.name,
          response: { error: "tool failed" },
        });
      }
    }
    if (responses.length && this.session && !this.ended) {
      try {
        this.session.sendToolResponse({ functionResponses: responses });
      } catch {
        /* session closing — the turn will end on its own */
      }
    }
  }

  private finishTurn() {
    const user = this.userTranscript.trim();
    const model = this.modelTranscript.trim();
    this.userTranscript = "";
    this.modelTranscript = "";
    this.setState("listening");
    this.touchActivity();
    this.clearBargeIn();
    // A snapshot held back while the model spoke goes out now that
    // the turn is over — never injected mid-generation.
    if (this.pendingSnapshot) {
      const snap = this.pendingSnapshot;
      this.pendingSnapshot = null;
      this.sendSnapshotNow(snap);
    }
    // A resumption held back while the model spoke happens now.
    if (this.resumptionPending) {
      this.resumptionPending = false;
      if (this.resumptionDeadlineTimer) {
        clearTimeout(this.resumptionDeadlineTimer);
        this.resumptionDeadlineTimer = null;
      }
      void this.reconnectWithResumption();
    }
    if (!user && !model) return;
    this.opts.callbacks.onTurnComplete(user, model);
  }

  private async reconnectWithResumption() {
    if (this.ended || this.reconnectAttempts >= 1) return;
    this.reconnectAttempts++;
    await this.reconnect();
  }

  private async reconnect() {
    if (this.ended) return;
    // Any reconnect consumes a pending resumption (the goAway /
    // max-session hold-back must not fire a second reconnect after
    // this one).
    this.resumptionPending = false;
    if (this.resumptionDeadlineTimer) {
      clearTimeout(this.resumptionDeadlineTimer);
      this.resumptionDeadlineTimer = null;
    }
    this.clearBargeIn();
    this.closeSessionOnly();
    this.stopPlayback();
    const tokenResult = await this.opts.fetchToken();
    if (this.ended) return;
    if (!tokenResult.token) {
      this.fail(
        tokenResult.error === "rate-limited"
          ? "rate-limited"
          : tokenResult.error === "no-key"
            ? "no-key"
            : "unavailable",
      );
      return;
    }
    try {
      await this.connectLive(tokenResult.token, this.resumptionHandle);
      this.touchActivity();
    } catch (e) {
      if (this.ended) return;
      this.fail(isRateLimitError(e) ? "rate-limited" : "unavailable");
    }
  }

  private handleUnexpectedClose() {
    if (this.ended) return;
    if (this.reconnectAttempts < 1 && this.resumptionHandle) {
      this.reconnectAttempts++;
      void this.reconnect();
      return;
    }
    this.fail("unavailable");
  }

  private startTimers() {
    const hook = getTestHook();
    const idleMs = this.opts.idleMs ?? hook?.idleMs ?? LIVE_IDLE_END_MS;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = setInterval(() => {
      if (this.ended) return;
      if (Date.now() - this.lastActivityAt > idleMs) {
        this.end("idle");
        this.opts.callbacks.onIdleEnd();
      }
    }, 1000);
    if (this.maxSessionTimer) clearTimeout(this.maxSessionTimer);
    const maxSessionMs = this.opts.maxSessionMs ?? hook?.maxSessionMs ?? LIVE_MAX_SESSION_MS;
    this.maxSessionTimer = setTimeout(() => {
      if (this.ended) return;
      // Never cut a reply to reconnect: if the model is speaking,
      // hold the resumption until the turn completes (finishTurn) —
      // with a hard deadline so a very long turn cannot run past the
      // server's session cap.
      if (this.state === "speaking" || this.playSources.size > 0) {
        this.resumptionPending = true;
        this.armResumptionDeadline();
        this.debug();
        return;
      }
      void this.reconnectWithResumption();
    }, maxSessionMs);
  }

  /** Hard deadline for a held-back resumption: reconnect regardless
   * once it fires, so a very long turn cannot outrun the server cap. */
  private armResumptionDeadline() {
    if (this.resumptionDeadlineTimer) clearTimeout(this.resumptionDeadlineTimer);
    this.resumptionDeadlineTimer = setTimeout(() => {
      this.resumptionDeadlineTimer = null;
      if (this.ended || !this.resumptionPending) return;
      this.resumptionPending = false;
      void this.reconnectWithResumption();
    }, RESUMPTION_GRACE_MS);
  }

  private async startMic(): Promise<void> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    this.micStream = stream;
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) throw new Error("no AudioContext");
    const ctx = new AC();
    this.audioCtx = ctx;
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        /* resume on next gesture */
      }
    }
    const source = ctx.createMediaStreamSource(stream);
    let node: AudioWorkletNode | ScriptProcessorNode | null = null;
    try {
      const blob = new Blob([CAPTURE_WORKLET], { type: "application/javascript" });
      const url = URL.createObjectURL(blob);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // AudioWorklet.addModule can hang forever in headless Chromium
        // (and on some devices): race it against a 5s timeout so a hung
        // load falls through to the ScriptProcessor path below instead
        // of stalling the Live session before it ever connects.
        await Promise.race([
          ctx.audioWorklet.addModule(url),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("AudioWorklet addModule timed out")), 5000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
      const worklet = new AudioWorkletNode(ctx, "shared-capture");
      worklet.port.onmessage = (e: MessageEvent) => {
        if (this.ended || !this.session) return;
        const pcm = new Int16Array(e.data as ArrayBuffer);
        this.sendMicAudio(pcm);
      };
      node = worklet;
    } catch {
      // AudioWorklet unavailable (older Safari) — ScriptProcessor fallback.
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const ratio = ctx.sampleRate / LIVE_INPUT_RATE;
      let carry = new Float32Array(0);
      let pos = 0;
      proc.onaudioprocess = (e) => {
        if (this.ended || !this.session) return;
        const input = e.inputBuffer.getChannelData(0);
        const merged = new Float32Array(carry.length + input.length);
        merged.set(carry, 0);
        merged.set(input, carry.length);
        carry = merged;
        const out: number[] = [];
        while (pos + 1 < carry.length) {
          const i = Math.floor(pos);
          const frac = pos - i;
          out.push(carry[i] + (carry[i + 1] - carry[i]) * frac);
          pos += ratio;
        }
        const consumed = Math.floor(pos);
        if (consumed > 0) {
          carry = carry.slice(consumed);
          pos -= consumed;
        }
        if (!out.length) return;
        const pcm = new Int16Array(out.length);
        for (let n = 0; n < out.length; n++) {
          const s = Math.max(-1, Math.min(1, out[n]));
          pcm[n] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        this.sendMicAudio(pcm);
      };
      node = proc;
    }
    if (node) {
      source.connect(node);
      // ScriptProcessor needs a destination connection to run; the
      // worklet does not, but connecting a zero-gain node is harmless
      // for both and keeps one code path.
      const silent = ctx.createGain();
      silent.gain.value = 0;
      node.connect(silent);
      silent.connect(ctx.destination);
      this.captureNode = node;
    }
  }

  private playAudio(base64: string) {
    if (!this.audioCtx || this.ended) return;
    // The user tapped to interrupt: the model is being cut off on
    // purpose — do not play its tail while the user takes the turn.
    if (this.bargeInOpen) return;
    const ctx = this.audioCtx;
    let pcm: Int16Array;
    try {
      pcm = base64ToPcm(base64);
    } catch {
      return;
    }
    if (!pcm.length) return;
    this.lastPlaybackStopReason = null;
    const buffer = ctx.createBuffer(1, pcm.length, LIVE_OUTPUT_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const startAt = Math.max(this.playCursor, ctx.currentTime + 0.02);
    try {
      src.start(startAt);
    } catch {
      return;
    }
    this.playCursor = startAt + buffer.duration;
    this.playSources.add(src);
    this.debug();
    src.onended = () => {
      this.playSources.delete(src);
      if (this.playSources.size === 0 && !this.bargeInOpen) {
        // Last model buffer drained: hold the mic gate a short tail
        // so the speaker echo dies before the mic opens again. No
        // tail after a barge-in stop — the user is speaking now.
        this.micGateUntil =
          Date.now() + (this.lastPlaybackStopReason === "interrupt" ? 0 : MIC_GATE_TAIL_MS);
      }
      this.debug();
    };
  }

  /** Barge-in / End: stop every scheduled playback buffer at once.
   * `reason` records how the stop happened, so the mic-gate tail
   * after the drain knows whether the user is speaking right now. */
  private stopPlayback(reason: "interrupt" | null = null) {
    this.lastPlaybackStopReason = reason;
    for (const src of this.playSources) {
      try {
        src.stop();
      } catch {
        /* already stopped */
      }
      try {
        src.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.playSources.clear();
    if (this.audioCtx) this.playCursor = this.audioCtx.currentTime;
    this.debug();
  }

  private closeSessionOnly() {
    const s = this.session;
    this.session = null;
    if (s) {
      try {
        s.close();
      } catch {
        /* ignore */
      }
    }
  }

  private fail(kind: LiveFailureKind) {
    if (this.ended) return;
    this.end("failed");
    this.opts.callbacks.onFailure(kind);
  }

  /** End everything: session, mic, audio, timers. One tap ends all voice. */
  end(_reason: "user" | "idle" | "failed" = "user") {
    if (this.ended) {
      this.setState("ended");
      return;
    }
    this.ended = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.maxSessionTimer) {
      clearTimeout(this.maxSessionTimer);
      this.maxSessionTimer = null;
    }
    if (this.resumptionDeadlineTimer) {
      clearTimeout(this.resumptionDeadlineTimer);
      this.resumptionDeadlineTimer = null;
    }
    this.clearBargeIn();
    this.resumptionPending = false;
    this.pendingSnapshot = null;
    this.stopPlayback();
    this.closeSessionOnly();
    if (this.captureNode) {
      try {
        this.captureNode.disconnect();
      } catch {
        /* ignore */
      }
      this.captureNode = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        try {
          track.stop();
        } catch {
          /* ignore */
        }
      }
      this.micStream = null;
    }
    if (this.audioCtx) {
      const ctx = this.audioCtx;
      this.audioCtx = null;
      void ctx.close().catch(() => undefined);
    }
    this.setState("ended");
  }
}

/** Compatibility alias for the Interview Prep Coach engine name. */
export { LiveSession as CoachLiveSession };

/** No function tools: the app supplies its own tools (or none) via
 * LiveSessionOptions. Scores / answers never come from the voice model. */
export function liveTools(): Tool[] {
  return [];
}
