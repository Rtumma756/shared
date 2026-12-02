// Voice-note recording — IndexedDB store, MediaRecorder wrapper, React
// hook, and a live mic-level meter.
//
// Settled behaviour (Care Handover, Dec 1, 2026 — preserve exactly):
//
// - Audio blobs do not fit in localStorage (5 MB quota; a 2-minute note is
//   ~1–2 MB). Voice notes are stored as blobs in IndexedDB on the device —
//   never localStorage for audio. The app record only carries the note's
//   id, length and mime type; the audio itself lives here, keyed by id.
// - Request the mic from a user gesture; handle permission errors plainly.
// - iOS Safari: getUserMedia can fail silently when the audio session is
//   in "playback" mode (e.g. after playing a voice note), so the session
//   is set to "play-and-record" before opening the mic.
// - iOS records audio/mp4; desktop prefers webm/opus.
// - MediaRecorder construction: the picked mime type can throw on some iOS
//   versions even when isTypeSupported said yes — retry with no mimeType
//   (the browser default) before giving up. start() with a timeslice can
//   throw on some iOS versions — retry without it.
// - 2:00 cap with visible timer and auto-stop; live mic-level meter;
//   play back before attaching (the hook exposes the blob URL); say
//   plainly when nothing was recorded — iOS can hand back an empty take
//   (too short, or the mic never actually fed the recorder).

import { useCallback, useEffect, useRef, useState } from "react";
import type { VoiceDiagLogFn } from "./diag";
import { micBlockedMessage } from "./env";

// ---------------------------------------------------------------------------
// IndexedDB voice-note store
// ---------------------------------------------------------------------------

const DEFAULT_DB_NAME = "shared-voice";
const STORE = "notes";
const VERSION = 1;

/** A voice note is kept short: 2 minutes max, so it stays small and quick to play. */
export const VOICE_NOTE_MAX_SECONDS = 120;

export function fmtVoiceSeconds(total: number): string {
  const s = Math.max(0, Math.round(total));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function voiceStoreSupported(): boolean {
  if (typeof window === "undefined") return false;
  return "indexedDB" in window && "MediaRecorder" in window && !!navigator.mediaDevices?.getUserMedia;
}

/** Best audio format this browser can record — iOS Safari records audio/mp4, desktop Chrome prefers webm/opus. */
export function pickVoiceMimeType(): string {
  if (typeof window === "undefined" || !("MediaRecorder" in window)) return "";
  const candidates = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg"];
  for (const t of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(t)) return t;
    } catch {
      // ignore — try the next one
    }
  }
  return "";
}

export interface VoiceNoteStore {
  save: (id: string, blob: Blob) => Promise<void>;
  get: (id: string) => Promise<Blob | null>;
  delete: (id: string) => Promise<void>;
  clear: () => Promise<void>;
}

/** Create a voice-note store backed by IndexedDB. Default db name "shared-voice". */
export function createVoiceNoteStore(dbName: string = DEFAULT_DB_NAME): VoiceNoteStore {
  function openDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, VERSION);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    });
  }

  function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return openDB().then(
      (db) =>
        new Promise<T>((resolve, reject) => {
          const t = db.transaction(STORE, mode);
          const req = run(t.objectStore(STORE));
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
          t.oncomplete = () => db.close();
          t.onerror = () => db.close();
        }),
    );
  }

  return {
    async save(id: string, blob: Blob): Promise<void> {
      await tx("readwrite", (store) => store.put(blob, id));
    },
    async get(id: string): Promise<Blob | null> {
      try {
        const blob = await tx<Blob | undefined>("readonly", (store) => store.get(id));
        return blob ?? null;
      } catch {
        return null;
      }
    },
    async delete(id: string): Promise<void> {
      try {
        await tx("readwrite", (store) => store.delete(id));
      } catch {
        // best effort — a missing note is harmless
      }
    },
    async clear(): Promise<void> {
      try {
        await tx("readwrite", (store) => store.clear());
      } catch {
        // best effort
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Voice-note recorder
// ---------------------------------------------------------------------------

export interface AttachedVoiceNote {
  id: string;
  seconds: number;
  mime: string;
}

export type VoiceRecorderState =
  | "idle"
  | "recording"
  | "recorded"
  | "unsupported"
  | "blocked"
  | "no-mic";

export interface VoiceNoteRecorderOptions {
  /** IndexedDB store for saved notes. Default: createVoiceNoteStore() ("shared-voice"). */
  store?: VoiceNoteStore;
  /** Called whenever the attached note changes (recorded, re-recorded, removed). */
  onNoteChange?: (note: AttachedVoiceNote | null) => void;
  /** Diagnostics log function (e.g. the shared voice-diag log). Default no-op. */
  diag?: VoiceDiagLogFn;
  /** Called after any state change (the hook re-reads snapshot()). */
  onChange?: () => void;
}

export interface VoiceRecorderSnapshot {
  state: VoiceRecorderState;
  seconds: number;
  /** Blob URL for playback of the recorded note (null until recorded). */
  audioUrl: string | null;
  note: AttachedVoiceNote | null;
  message: string;
  /** Live mic stream while recording (pass to useMicLevelMeter). */
  stream: MediaStream | null;
}

const noopDiag: VoiceDiagLogFn = () => undefined;

let noteCounter = 0;
function newVoiceNoteId(): string {
  noteCounter += 1;
  return `vn-${Date.now().toString(36)}-${noteCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Framework-light voice-note recorder. Record → stop → play it back to
 * check → the note is attached when the caller confirms. Re-record or
 * remove to change it. Recording caps at 2 minutes and stops itself
 * there. Audio is kept in IndexedDB on this device — nothing leaves the
 * browser.
 */
export class VoiceNoteRecorder {
  private options: VoiceNoteRecorderOptions;
  private diag: VoiceDiagLogFn;
  private store: VoiceNoteStore;

  private state: VoiceRecorderState = "idle";
  private seconds = 0;
  private audioUrl: string | null = null;
  private note: AttachedVoiceNote | null = null;
  private message = "";
  private stream: MediaStream | null = null;

  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private usedMime = "";

  constructor(options: VoiceNoteRecorderOptions = {}) {
    this.options = options;
    this.diag = options.diag ?? noopDiag;
    this.store = options.store ?? createVoiceNoteStore();
    if (!voiceStoreSupported()) this.state = "unsupported";
  }

  /** Merge new options (store, callbacks, diag) into a live recorder. */
  updateOptions(options: VoiceNoteRecorderOptions): void {
    this.options = { ...this.options, ...options };
    this.diag = this.options.diag ?? noopDiag;
    if (options.store) this.store = options.store;
  }

  /** Current state snapshot (the hook re-reads this on every onChange). */
  snapshot(): VoiceRecorderSnapshot {
    return {
      state: this.state,
      seconds: this.seconds,
      audioUrl: this.audioUrl,
      note: this.note,
      message: this.message,
      stream: this.stream,
    };
  }

  private log(kind: string, detail?: string): void {
    this.diag("record", kind, detail);
  }

  private emit(): void {
    this.options.onChange?.();
  }

  private setState(state: VoiceRecorderState, message = ""): void {
    this.state = state;
    this.message = message;
    this.emit();
  }

  /** iOS audio session: "playback" (after playing a note) silently kills
   * the mic track; "play-and-record" is the correct type for mic use. */
  private setAudioSession(type: string): void {
    try {
      const nav = navigator as unknown as { audioSession?: { type: string } };
      if (nav.audioSession) nav.audioSession.type = type;
    } catch {
      // Not supported here — ignore.
    }
  }

  private stopStream(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Start recording. Call from a user gesture (a tap) — the mic request
   * must come from one.
   */
  async start(): Promise<void> {
    this.message = "";
    if (!voiceStoreSupported()) {
      this.setState("unsupported");
      return;
    }
    this.setAudioSession("play-and-record");
    const mime = pickVoiceMimeType();
    this.log("start", `mime:${mime || "(default)"}`);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      const err = e as { name?: string; message?: string };
      this.log(`gum-error:${err?.name ?? "unknown"}`, err?.message ?? "");
      this.setAudioSession("auto");
      if (err?.name === "NotAllowedError" || err?.name === "SecurityError") {
        this.setState("blocked", micBlockedMessage());
      } else if (err?.name === "NotFoundError" || err?.name === "OverconstrainedError") {
        this.setState("no-mic", "No microphone was found on this device.");
      } else if (err?.name === "NotReadableError" || err?.name === "AbortError") {
        this.setState("blocked", "The microphone is busy — close any other app using it, then try again.");
      } else {
        this.setState("blocked", "Couldn't start the microphone — try again.");
      }
      return;
    }
    this.log("gum-ok");
    this.stream = stream;
    this.chunks = [];
    // MediaRecorder construction: the picked mime type can throw on some
    // iOS versions even when isTypeSupported said yes — retry with no
    // mimeType (the browser default) before giving up.
    let recorder: MediaRecorder | null = null;
    let usedMime = mime;
    try {
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (err) {
      this.log(`recorder-ctor-error:${mime}`, (err as { name?: string })?.name ?? "");
      try {
        recorder = new MediaRecorder(stream);
        usedMime = "";
      } catch {
        this.stopStream();
        this.setAudioSession("auto");
        this.setState("blocked", "Couldn't start recording in this browser — try again.");
        return;
      }
    }
    this.recorder = recorder;
    this.usedMime = usedMime;
    this.log(
      "recorder-created",
      `mime:${usedMime || "(default)"} actual:${recorder.mimeType || "?"}`,
    );
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    recorder.onerror = (e) => {
      const err = (e as unknown as { error?: { name?: string; message?: string } }).error;
      this.log(`recorder-error:${err?.name ?? "unknown"}`, err?.message ?? "");
    };
    recorder.onstop = () => {
      this.clearTimer();
      this.stopStream();
      this.setAudioSession("auto");
      const bytes = this.chunks.reduce((n, c) => n + c.size, 0);
      const secs = Math.max(1, Math.round((Date.now() - this.startedAt) / 1000));
      this.log("stop", `chunks:${this.chunks.length} bytes:${bytes} secs:${secs}`);
      if (bytes === 0) {
        // iOS can hand back an empty take (too short, or the mic never
        // actually fed the recorder). Say so plainly; save nothing.
        this.seconds = 0;
        this.setState("idle", "Nothing was recorded — speak for a second or two before tapping Stop.");
        return;
      }
      const blob = new Blob(this.chunks, { type: usedMime || recorder.mimeType || "audio/mp4" });
      const id = newVoiceNoteId();
      this.store
        .save(id, blob)
        .then(() => {
          const attached: AttachedVoiceNote = { id, seconds: secs, mime: blob.type };
          this.note = attached;
          if (this.audioUrl) URL.revokeObjectURL(this.audioUrl);
          this.audioUrl = URL.createObjectURL(blob);
          this.seconds = secs;
          this.setState(
            "recorded",
            secs >= VOICE_NOTE_MAX_SECONDS
              ? `Voice note saved at the ${fmtVoiceSeconds(VOICE_NOTE_MAX_SECONDS)} limit.`
              : "Voice note saved — listen to check it.",
          );
          this.log("save-ok", `id:${id} secs:${secs} bytes:${bytes}`);
          this.options.onNoteChange?.(attached);
        })
        .catch((err) => {
          this.log("save-error", (err as { name?: string })?.name ?? "");
          this.setState("blocked", "Couldn't save the voice note on this device — try again.");
        });
    };
    // start() with a timeslice can throw on some iOS versions — retry
    // without it (chunks then arrive in one batch at stop).
    try {
      recorder.start(250);
    } catch {
      this.log("start-timeslice-error");
      try {
        recorder.start();
      } catch {
        this.stopStream();
        this.setAudioSession("auto");
        this.setState("blocked", "Couldn't start recording in this browser — try again.");
        return;
      }
    }
    this.startedAt = Date.now();
    this.seconds = 0;
    this.setState("recording");
    this.log("recording");
    this.timer = setInterval(() => {
      const s = Math.floor((Date.now() - this.startedAt) / 1000);
      this.seconds = s;
      this.emit();
      if (s >= VOICE_NOTE_MAX_SECONDS) {
        // Auto-stop at the cap; onstop handles the save.
        try {
          this.recorder?.stop();
        } catch {
          // ignore — the recorder is already stopping
        }
      }
    }, 250);
  }

  /** Stop recording. The note is saved in onstop. No-op when not recording. */
  stop(): void {
    this.clearTimer();
    try {
      this.recorder?.stop();
    } catch {
      this.stopStream();
      this.setAudioSession("auto");
      this.setState("idle");
    }
  }

  /** Remove the attached note (deletes it from the store) and go back to idle. */
  async remove(): Promise<void> {
    const old = this.note;
    if (old) await this.store.delete(old.id);
    this.note = null;
    if (this.audioUrl) URL.revokeObjectURL(this.audioUrl);
    this.audioUrl = null;
    this.seconds = 0;
    this.setState("idle");
    this.options.onNoteChange?.(null);
  }

  /** Remove the current note (if any) and start a fresh take. */
  async reRecord(): Promise<void> {
    await this.remove();
    await this.start();
  }

  /** Release the mic / timer / blob URL. Safe to call repeatedly. Does not delete a saved note. */
  dispose(): void {
    this.clearTimer();
    try {
      this.recorder?.stop();
    } catch {
      // already stopped
    }
    this.recorder = null;
    this.stopStream();
    if (this.audioUrl) URL.revokeObjectURL(this.audioUrl);
    this.audioUrl = null;
  }
}

export interface UseVoiceRecorderResult extends VoiceRecorderSnapshot {
  /** Start recording — call from a tap (the mic request needs a user gesture). */
  start: () => Promise<void>;
  /** Stop recording (the note is saved on stop). */
  stop: () => void;
  /** Remove the attached note and go back to idle. */
  remove: () => Promise<void>;
  /** Remove the current note (if any) and start a fresh take. */
  reRecord: () => Promise<void>;
}

/** React hook over VoiceNoteRecorder. The recorder lives for the component's lifetime. */
export function useVoiceRecorder(options: VoiceNoteRecorderOptions = {}): UseVoiceRecorderResult {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const recorderRef = useRef<VoiceNoteRecorder | null>(null);
  if (recorderRef.current === null) {
    recorderRef.current = new VoiceNoteRecorder({
      store: options.store,
      diag: options.diag,
      onNoteChange: (note) => optionsRef.current.onNoteChange?.(note),
    });
  }

  const [snapshot, setSnapshot] = useState<VoiceRecorderSnapshot>(() =>
    (recorderRef.current as VoiceNoteRecorder).snapshot(),
  );

  useEffect(() => {
    const recorder = recorderRef.current as VoiceNoteRecorder;
    recorder.updateOptions({
      store: options.store,
      diag: options.diag,
      onChange: () => setSnapshot(recorder.snapshot()),
    });
    return () => {
      recorder.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const start = useCallback(() => (recorderRef.current as VoiceNoteRecorder).start(), []);
  const stop = useCallback(() => (recorderRef.current as VoiceNoteRecorder).stop(), []);
  const remove = useCallback(() => (recorderRef.current as VoiceNoteRecorder).remove(), []);
  const reRecord = useCallback(() => (recorderRef.current as VoiceNoteRecorder).reRecord(), []);

  return { ...snapshot, start, stop, remove, reRecord };
}

// ---------------------------------------------------------------------------
// Live mic-level meter
// ---------------------------------------------------------------------------

export interface MicLevel {
  /** RMS level 0–1 (a silent mic reads ~0). */
  level: number;
  /** "Mic live — hearing you" / "Mic silent — speak a little louder" (or "Mic — speak now" with no stream). */
  label: string;
  /** True while a stream is attached. */
  live: boolean;
}

/**
 * Live level bar from a mic stream — a silent mic is visible at once
 * instead of only showing up as an empty note after Stop. Best effort;
 * never blocks recording. Pass the recorder snapshot's `stream`.
 */
export function useMicLevelMeter(stream: MediaStream | null): MicLevel {
  const [level, setLevel] = useState(0);
  const [label, setLabel] = useState("Mic — speak now");

  useEffect(() => {
    if (!stream) {
      setLevel(0);
      setLabel("Mic — speak now");
      return;
    }
    let raf: number | null = null;
    let ctx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let lastLevel = -1;
    let lastLabel = "";
    try {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      ctx = new AC();
      void ctx.resume().catch(() => undefined);
      const src = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const buf = new Uint8Array(analyser.fftSize);
      const tick = () => {
        if (!analyser) return;
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        const next = Math.min(1, Math.sqrt(sum / buf.length) * 4);
        const rounded = Math.round(next * 100) / 100;
        if (rounded !== lastLevel) {
          lastLevel = rounded;
          setLevel(rounded);
        }
        const nextLabel =
          next > 0.02 ? "Mic live — hearing you" : "Mic silent — speak a little louder";
        if (nextLabel !== lastLabel) {
          lastLabel = nextLabel;
          setLabel(nextLabel);
        }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    } catch {
      // Meter is a diagnostic aid — recording works without it.
    }
    return () => {
      if (raf !== null) cancelAnimationFrame(raf);
      analyser = null;
      try {
        void ctx?.close();
      } catch {
        // ignore
      }
      ctx = null;
    };
  }, [stream]);

  return { level, label, live: stream !== null };
}
