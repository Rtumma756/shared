// Speech dictation engine — framework-light class + React hook.
//
// Settled behaviour (Care Handover, Dec 1, 2026 — preserve exactly):
//
// - iOS Safari allows recognition.start() ONLY from a user gesture. A timer
//   auto-restart is refused (not-allowed) and must NEVER be reported as a
//   blocked mic. iOS ignores `continuous`, so on iOS/Safari this is
//   push-to-talk: one tap = one utterance, results accumulate, tap again to
//   add more. Desktop keeps continuous + the restart loop.
// - Mic priming: SpeechRecognition's permission is separate from the
//   microphone permission on iOS. start() can fail — or abort the moment
//   the user grants permission (iOS 18 grant-abort) — unless the mic was
//   primed with getUserMedia first, from the same tap. Prime once, then
//   retry; after that, say so plainly instead of looping.
// - 15s watchdog for the silent hang after audio playback (WebKit bug
//   321436): after an <audio> element plays, start() can hang with NO
//   events at all, so the UI would show "Listening…" forever.
// - Live interim text ("Heard: …"), a silence hint after 6s with no
//   result, and never silently reset the button — the state machine owns
//   listening/not-listening and says so in words.
// - On stop, commit any pending interim text: iOS often delivers interim
//   only and the session ends on a pause before anything is marked final,
//   so interim must be committed when stopping (Interview Prep Coach,
//   Nov 28) — otherwise everything spoken is lost.
// - Stop with abort(), not stop(): stop() is graceful and can hang on iOS
//   Safari / in-app webviews (onend never fires, the mic stays live).
//   abort() ends the session immediately.

import { useCallback, useEffect, useRef, useState } from "react";
import { micBlockedMessage, needsPushToTalk } from "./env";
import type { VoiceDiagArea, VoiceDiagLogFn } from "./diag";
import {
  getSpeechRecognitionConstructor,
  isSpeechRecognitionSupported,
  type SpeechRecognitionLike,
} from "./speech";

export interface SpeechDictationCallbacks {
  /** A chunk of text was marked final. Called once per final result. */
  onFinalText?: (text: string) => void;
  /** Live interim text (latest view within the session). Empty when cleared. */
  onInterim?: (text: string) => void;
  /** A status message for the user (plain language, never a raw error). */
  onNote?: (message: string) => void;
  /** Listening state changed (the button must never silently reset). */
  onListeningChange?: (listening: boolean) => void;
  /** Hint while listening (e.g. after silence). Empty when cleared. */
  onHint?: (hint: string) => void;
}

export interface SpeechDictationOptions extends SpeechDictationCallbacks {
  /** Recognition language. Default: navigator.language || "en-US". */
  lang?: string;
  /** Max timer restarts on desktop before giving up. Default 20. */
  maxRestarts?: number;
  /** Delay before a desktop restart. Default 200ms. */
  restartDelayMs?: number;
  /** Delay before retrying after the iOS 18 grant-abort. Default 300ms. */
  grantAbortRetryDelayMs?: number;
  /** Watchdog for the silent hang (WebKit bug 321436). Default 15000ms. */
  watchdogMs?: number;
  /** Silence before the "still listening" hint. Default 6000ms. */
  silenceHintMs?: number;
  /** Diagnostics log function (e.g. the shared voice-diag log). Default no-op. */
  diag?: VoiceDiagLogFn;
}

const DEFAULT_MAX_RESTARTS = 20;
const DEFAULT_RESTART_DELAY_MS = 200;
const DEFAULT_GRANT_ABORT_RETRY_DELAY_MS = 300;
const DEFAULT_WATCHDOG_MS = 15000;
const DEFAULT_SILENCE_HINT_MS = 6000;

const noopDiag: VoiceDiagLogFn = () => undefined;

type Timer = ReturnType<typeof setTimeout> | null;

export class SpeechDictation {
  private options: SpeechDictationOptions;
  private diag: VoiceDiagLogFn;
  private rec: SpeechRecognitionLike | null = null;
  private listeningState = false;
  private heardSoFarState = "";
  private hintState = "";
  private pushToTalk: boolean;

  // Refs the restart loop reads — state alone is stale inside onend.
  private wantListening = false;
  private heardAnything = false;
  private restarts = 0;
  private restartTimer: Timer = null;
  private silenceTimer: Timer = null;
  private watchdogTimer: Timer = null;
  // Whether onstart ever fired for the current session — distinguishes "the
  // session never really started" (permission/abort) from "it ran and ended".
  private started = false;
  // Whether ANY recognition event fired for the current session — the
  // watchdog uses it to spot the silent hang (WebKit bug 321436).
  private anyEvent = false;
  // Mic stream held only while priming permission (see primeAndRetry).
  private primer: MediaStream | null = null;
  private primerTried = false;
  private retryStart = false;
  // A permission/abort retry is in flight — the old instance's onend must
  // not tear down the new session.
  private recovering = false;
  // Generation counter — events from a superseded instance are ignored.
  private gen = 0;
  // Latest interim text not yet marked final (the iOS interim-only case).
  private pendingInterim = "";

  constructor(options: SpeechDictationOptions = {}) {
    this.options = options;
    this.diag = options.diag ?? noopDiag;
    this.pushToTalk = needsPushToTalk();
  }

  /** Merge new options (callbacks, limits, diag) into a live engine. */
  updateOptions(options: SpeechDictationOptions): void {
    this.options = { ...this.options, ...options };
    this.diag = this.options.diag ?? noopDiag;
  }

  get supported(): boolean {
    return isSpeechRecognitionSupported();
  }

  get listening(): boolean {
    return this.listeningState;
  }

  get heardSoFar(): string {
    return this.heardSoFarState;
  }

  get hint(): string {
    return this.hintState;
  }

  /** True where one tap = one utterance (iOS/Safari). */
  get isPushToTalk(): boolean {
    return this.pushToTalk;
  }

  private log(kind: string, detail?: string): void {
    this.diag("speak" as VoiceDiagArea, kind, detail);
  }

  private setListening(value: boolean): void {
    if (this.listeningState === value) return;
    this.listeningState = value;
    this.options.onListeningChange?.(value);
  }

  private setHeardSoFar(value: string): void {
    this.heardSoFarState = value;
    this.options.onInterim?.(value);
  }

  private setHint(value: string): void {
    this.hintState = value;
    this.options.onHint?.(value);
  }

  private note(message: string): void {
    this.options.onNote?.(message);
  }

  private clearTimers(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.silenceTimer !== null) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private stopPrimer(): void {
    this.primer?.getTracks().forEach((t) => t.stop());
    this.primer = null;
  }

  /**
   * End listening and say why in plain language. Aborts the session:
   * stop() can hang on iOS and leave the mic live, abort() ends it now.
   * Does NOT commit pending interim — use stop() for the user-facing stop.
   */
  private endListening(message?: string): void {
    this.wantListening = false;
    this.recovering = false;
    this.clearTimers();
    this.stopPrimer();
    try {
      this.rec?.abort();
    } catch {
      // already stopped
    }
    this.setListening(false);
    this.setHint("");
    this.log("stop", message ?? (this.heardAnything ? "heard something" : "heard nothing"));
    if (message) this.note(message);
  }

  /** Push-to-talk path (iOS/Safari): a session ended. No timer restart —
   * Safari refuses start() outside a gesture — so return to idle with the
   * text kept and one tap away from continuing. */
  private endSessionToIdle(): void {
    this.wantListening = false;
    this.recovering = false;
    this.clearTimers();
    this.stopPrimer();
    this.setListening(false);
    this.setHint("");
    this.log("session-end", this.heardAnything ? "heard something" : "heard nothing");
    this.note(
      this.pendingInterim.trim() || this.heardAnything
        ? "Tap the mic to add more."
        : "Didn't hear anything — tap the mic to try again.",
    );
  }

  /**
   * Mic primer (iOS): SpeechRecognition's permission is separate from the
   * microphone permission, and start() can fail — or abort the moment the
   * user grants permission (iOS 18) — unless the mic was primed with
   * getUserMedia first, from the same tap. Ask for the mic, then retry
   * recognition once. If the mic itself is blocked, that is the real
   * answer, and the message says how to fix it on the device in hand.
   */
  private async primeAndRetry(): Promise<void> {
    if (this.primerTried) {
      this.endListening("Voice couldn't start here — type instead.");
      return;
    }
    this.primerTried = true;
    this.log("primer:gum-request");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      const err = e as { name?: string; message?: string };
      this.log(`primer:gum-error:${err?.name ?? "unknown"}`, err?.message ?? "");
      if (err?.name === "NotAllowedError" || err?.name === "SecurityError") {
        this.endListening(micBlockedMessage());
      } else {
        this.endListening("Couldn't start the microphone — try again.");
      }
      return;
    }
    this.primer = stream;
    this.log("primer:gum-ok");
    this.recovering = true;
    this.startRecognition();
    // Permission is granted now; recognition has its own access — release
    // the primer stream right away so it never holds the mic open.
    this.stopPrimer();
  }

  private startRecognition(): void {
    const gen = ++this.gen;
    const Ctor = getSpeechRecognitionConstructor();
    if (!Ctor) {
      this.note("Voice isn't available in this browser — type instead.");
      this.setListening(false);
      this.log("unsupported");
      return;
    }
    const pushToTalk = this.pushToTalk;
    const rec = new Ctor();
    rec.lang =
      this.options.lang ??
      (typeof navigator !== "undefined" && navigator.language ? navigator.language : "en-US");
    rec.interimResults = true;
    // iOS Safari ignores `continuous` and ends the session after the first
    // short pause; on push-to-talk that is the design (one tap = one
    // utterance), on desktop continuous + the restart loop keeps listening.
    rec.continuous = !pushToTalk;
    const stale = () => gen !== this.gen;
    const markEvent = () => {
      this.anyEvent = true;
      if (this.watchdogTimer !== null) {
        clearTimeout(this.watchdogTimer);
        this.watchdogTimer = null;
      }
    };
    rec.onstart = () => {
      if (stale()) return;
      markEvent();
      this.started = true;
      // A retry landed — the old instance's onend must no longer be held off.
      this.recovering = false;
      this.log("onstart", pushToTalk ? "push-to-talk" : "continuous");
    };
    rec.onresult = (e) => {
      if (stale()) return;
      markEvent();
      this.recovering = false;
      this.heardAnything = true;
      this.setHint("");
      if (this.silenceTimer !== null) {
        clearTimeout(this.silenceTimer);
        this.silenceTimer = null;
      }
      let interim = "";
      let finalText = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (!res[0]) continue;
        if (res.isFinal) finalText += res[0].transcript;
        else interim += res[0].transcript;
      }
      if (interim.trim()) {
        this.pendingInterim = interim.trim();
        this.setHeardSoFar(interim.trim());
      } else {
        this.pendingInterim = "";
        this.setHeardSoFar("");
      }
      if (finalText.trim()) {
        this.pendingInterim = "";
        this.setHeardSoFar("");
        this.log("onresult:final", `${finalText.trim().length} chars`);
        this.options.onFinalText?.(finalText.trim());
      }
    };
    rec.onerror = (e) => {
      if (stale()) return;
      markEvent();
      this.log(`onerror:${e.error}`);
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        // A restart refusal looks identical to a blocked mic — it is not
        // one. Only the first attempt from the tap may prime the mic; a
        // refusal after that really is a blocked mic.
        if (!this.started && !this.primerTried) {
          this.recovering = true;
          void this.primeAndRetry();
        } else {
          this.endListening(micBlockedMessage());
        }
      } else if (e.error === "network") {
        this.endListening("Speech needs a connection — check Wi-Fi or data and try again.");
      } else if (e.error === "no-speech") {
        // iOS ends a session on silence with no-speech. On push-to-talk the
        // session ends anyway; on desktop the restart loop keeps listening.
        this.setHint("Didn't hear anything yet — keep talking.");
      } else if (e.error === "aborted") {
        // iOS 18 fires "aborted" the moment the user grants permission —
        // the session never started. Retry once from the same tap's window;
        // after that, re-arm with one tap instead of dead-ending.
        // (Guarded on wantListening: a user-initiated stop never retries.)
        if (this.wantListening && !this.started && !this.retryStart) {
          this.retryStart = true;
          this.recovering = true;
          this.restartTimer = setTimeout(() => {
            if (this.wantListening) this.startRecognition();
          }, this.options.grantAbortRetryDelayMs ?? DEFAULT_GRANT_ABORT_RETRY_DELAY_MS);
        } else if (pushToTalk) {
          this.endSessionToIdle();
        } else {
          this.endListening("Voice stopped — tap the mic to listen again.");
        }
      } else {
        this.setHint(`Voice paused (${e.error}) — still listening.`);
      }
    };
    rec.onend = () => {
      if (stale()) return;
      markEvent();
      this.log(
        "onend",
        this.recovering ? "recovering" : this.started ? "started" : "never-started",
      );
      // A retry is in flight — the new session owns the state now.
      if (this.recovering) return;
      if (!this.wantListening) {
        this.setListening(false);
        return;
      }
      if (pushToTalk) {
        // Safari refuses start() outside a user gesture, so there is no
        // timer restart here by design — one tap, one utterance, text kept.
        this.endSessionToIdle();
        return;
      }
      // Desktop: keep listening across pauses with the restart loop.
      const maxRestarts = this.options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
      if (this.restarts >= maxRestarts) {
        this.endListening("Voice stopped after several tries — tap the mic to listen again.");
        return;
      }
      this.restarts += 1;
      this.restartTimer = setTimeout(() => {
        if (this.wantListening) {
          try {
            this.startRecognition();
          } catch {
            this.endListening("Voice couldn't restart — tap the mic to listen again.");
          }
        }
      }, this.options.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS);
    };
    this.rec = rec;
    this.anyEvent = false;
    try {
      rec.start();
      this.log("start", pushToTalk ? "push-to-talk" : "continuous");
    } catch (err) {
      // start() throws synchronously when Safari refuses it outside a
      // gesture, or when called twice in quick succession. Prime the mic
      // once; after that, say so plainly instead of looping.
      this.log("start-throw", (err as { name?: string })?.name ?? "");
      if (!this.primerTried) {
        this.recovering = true;
        void this.primeAndRetry();
        return;
      }
      this.endListening("Voice couldn't start here — type instead.");
      return;
    }
    // Watchdog: WebKit bug 321436 — after an <audio> element plays, a later
    // start() can hang with NO events at all (no onresult/onerror/onend),
    // so the UI would show "Listening…" forever. 15s gives a permission
    // prompt time to be answered; a real hang never fires anything.
    this.watchdogTimer = setTimeout(() => {
      if (gen !== this.gen || this.anyEvent) return;
      this.log("watchdog:stuck");
      this.endListening("Voice seems stuck — tap the mic to try again.");
    }, this.options.watchdogMs ?? DEFAULT_WATCHDOG_MS);
  }

  /**
   * Start listening. Call from a user gesture (a tap) — on iOS/Safari,
   * recognition.start() only works from one. One tap = one utterance on
   * push-to-talk; continuous + auto-restart on desktop.
   */
  start(): void {
    if (this.listeningState) return;
    this.wantListening = true;
    this.heardAnything = false;
    this.restarts = 0;
    this.started = false;
    this.primerTried = false;
    this.retryStart = false;
    this.recovering = false;
    this.pendingInterim = "";
    this.setHeardSoFar("");
    this.setHint("");
    this.note("");
    this.setListening(true);
    this.startRecognition();
    // If nothing comes back after 6 seconds, say so — the user should not
    // have to guess whether the mic is hearing them.
    this.silenceTimer = setTimeout(() => {
      if (this.wantListening && !this.heardAnything) {
        this.setHint("Still listening — speak now, a little louder or closer to the phone.");
      }
    }, this.options.silenceHintMs ?? DEFAULT_SILENCE_HINT_MS);
  }

  /**
   * Stop listening. Commits any pending interim text first (iOS often
   * delivers interim only), then aborts — stop() can hang on iOS and
   * leave the mic live, abort() ends the session immediately.
   */
  stop(): void {
    // Save any words heard so far that were never marked final.
    const pending = this.pendingInterim.trim();
    this.pendingInterim = "";
    this.setHeardSoFar("");
    if (pending) this.options.onFinalText?.(pending);
    const heard = this.heardAnything;
    this.endListening(
      heard ? undefined : "Didn't hear anything — try again, speaking a little closer to the phone.",
    );
  }

  /** Stop any recognition still running. Safe to call repeatedly. */
  dispose(): void {
    this.wantListening = false;
    this.recovering = false;
    this.clearTimers();
    this.stopPrimer();
    try {
      this.rec?.abort();
    } catch {
      // already stopped
    }
    this.rec = null;
    this.setListening(false);
  }
}

export interface UseSpeechDictationResult {
  listening: boolean;
  heardSoFar: string;
  /** Last status message from the engine ("" when cleared). */
  note: string;
  hint: string;
  supported: boolean;
  /** True where one tap = one utterance (iOS/Safari). */
  pushToTalk: boolean;
  /** Start listening — call from a tap (iOS requires a user gesture). */
  start: () => void;
  /** Stop listening, committing any pending interim text. */
  stop: () => void;
}

/** React hook over SpeechDictation. The engine lives for the component's lifetime. */
export function useSpeechDictation(options: SpeechDictationOptions = {}): UseSpeechDictationResult {
  const [listening, setListening] = useState(false);
  const [heardSoFar, setHeardSoFar] = useState("");
  const [note, setNote] = useState("");
  const [hint, setHint] = useState("");
  const [supported] = useState(() => isSpeechRecognitionSupported());
  const [pushToTalk] = useState(() => needsPushToTalk());

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const engineRef = useRef<SpeechDictation | null>(null);
  if (engineRef.current === null) {
    engineRef.current = new SpeechDictation({
      lang: options.lang,
      maxRestarts: options.maxRestarts,
      restartDelayMs: options.restartDelayMs,
      grantAbortRetryDelayMs: options.grantAbortRetryDelayMs,
      watchdogMs: options.watchdogMs,
      silenceHintMs: options.silenceHintMs,
      diag: options.diag,
      onFinalText: (text) => optionsRef.current.onFinalText?.(text),
      onInterim: (text) => {
        setHeardSoFar(text);
        optionsRef.current.onInterim?.(text);
      },
      onNote: (message) => {
        setNote(message);
        optionsRef.current.onNote?.(message);
      },
      onListeningChange: (value) => {
        setListening(value);
        optionsRef.current.onListeningChange?.(value);
      },
      onHint: (value) => {
        setHint(value);
        optionsRef.current.onHint?.(value);
      },
    });
  }

  // Keep limits / lang / diag fresh if the caller changes them.
  useEffect(() => {
    engineRef.current?.updateOptions({
      lang: options.lang,
      maxRestarts: options.maxRestarts,
      restartDelayMs: options.restartDelayMs,
      grantAbortRetryDelayMs: options.grantAbortRetryDelayMs,
      watchdogMs: options.watchdogMs,
      silenceHintMs: options.silenceHintMs,
      diag: options.diag,
    });
  }, [
    options.lang,
    options.maxRestarts,
    options.restartDelayMs,
    options.grantAbortRetryDelayMs,
    options.watchdogMs,
    options.silenceHintMs,
    options.diag,
  ]);

  // Stop any recognition still running when the component leaves.
  useEffect(() => {
    const engine = engineRef.current;
    return () => {
      engine?.dispose();
    };
  }, []);

  const start = useCallback(() => {
    engineRef.current?.start();
  }, []);

  const stop = useCallback(() => {
    engineRef.current?.stop();
  }, []);

  return { listening, heardSoFar, note, hint, supported, pushToTalk, start, stop };
}
