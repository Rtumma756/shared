// On-device voice diagnostics — triage only, nothing user-facing.
//
// The apps have no server, so when Speak or the voice recorder fails on a
// real phone there is no log anywhere to look at. Every voice transition
// (recognition start/result/error/end, recorder getUserMedia/MediaRecorder
// steps, version checks) appends one small event here, kept in localStorage
// (last 100 events). During triage, read it from the phone's browser
// console with:  window.__SHARED_VOICE__.voiceDiag()
// and clear it with:       window.__SHARED_VOICE__.voiceDiagClear()
//
// Ported from Care Handover's lib/voice-diag.ts, generalised: the storage
// key and the console-hook name are configurable via options instead of
// being hard-coded to one app. Defaults keep the shared-package identity.
//
// Diagnostics must never break the feature they watch — every storage
// access is wrapped in try/catch.

export type VoiceDiagArea = "speak" | "record" | "version";

export interface VoiceDiagEvent {
  /** ISO time the event was recorded. */
  t: string;
  /** Which voice path: Speak-now dictation, voice-note recorder, or version check. */
  area: VoiceDiagArea;
  /** Short event name, e.g. "start", "onerror:not-allowed", "gum-error:NotAllowedError". */
  kind: string;
  /** Free-form detail (error message, mime type, byte counts). Never audio. */
  detail?: string;
}

export interface VoiceDiagOptions {
  /** localStorage key for the event log. Default "shared-voice-diag". */
  storageKey?: string;
  /** window property exposing the triage hook. Default "__SHARED_VOICE__". */
  hookName?: string;
}

export interface VoiceDiagHook {
  voiceDiag: () => VoiceDiagEvent[];
  voiceDiagClear: () => void;
}

/** A log function with the same shape as logVoiceEvent, for passing into the dictation engine / recorder. */
export type VoiceDiagLogFn = (area: VoiceDiagArea, kind: string, detail?: string) => void;

const DEFAULT_STORAGE_KEY = "shared-voice-diag";
const DEFAULT_HOOK_NAME = "__SHARED_VOICE__";
const MAX_EVENTS = 100;

function resolveOptions(options?: VoiceDiagOptions): Required<VoiceDiagOptions> {
  return {
    storageKey: options?.storageKey ?? DEFAULT_STORAGE_KEY,
    hookName: options?.hookName ?? DEFAULT_HOOK_NAME,
  };
}

export function logVoiceEvent(
  area: VoiceDiagArea,
  kind: string,
  detail?: string,
  options?: VoiceDiagOptions,
): void {
  try {
    const { storageKey } = resolveOptions(options);
    const raw = localStorage.getItem(storageKey);
    const events: VoiceDiagEvent[] = raw ? (JSON.parse(raw) as VoiceDiagEvent[]) : [];
    events.push({ t: new Date().toISOString(), area, kind, detail });
    localStorage.setItem(storageKey, JSON.stringify(events.slice(-MAX_EVENTS)));
  } catch {
    // Diagnostics must never break the feature they watch.
  }
}

export function getVoiceDiag(options?: VoiceDiagOptions): VoiceDiagEvent[] {
  try {
    const { storageKey } = resolveOptions(options);
    const raw = localStorage.getItem(storageKey);
    return raw ? (JSON.parse(raw) as VoiceDiagEvent[]) : [];
  } catch {
    return [];
  }
}

export function clearVoiceDiag(options?: VoiceDiagOptions): void {
  try {
    const { storageKey } = resolveOptions(options);
    localStorage.removeItem(storageKey);
  } catch {
    // ignore
  }
}

/**
 * Test hook for triage from the phone's browser console. Safe to call
 * repeatedly. Merges into any existing hook object instead of replacing
 * it, so installing the shared hook never wipes an app's own hook.
 */
export function installVoiceDiagHook(options?: VoiceDiagOptions): void {
  try {
    const { hookName } = resolveOptions(options);
    const w = window as unknown as Record<string, unknown>;
    const existing = (w[hookName] as Record<string, unknown> | undefined) ?? {};
    w[hookName] = {
      ...existing,
      voiceDiag: () => getVoiceDiag(options),
      voiceDiagClear: () => clearVoiceDiag(options),
    } satisfies VoiceDiagHook;
  } catch {
    // ignore
  }
}

/**
 * A diagnostics bundle bound to one storage key / hook name. Pass its
 * `log` into the dictation engine or recorder; install its hook once at
 * app startup for on-device triage.
 */
export function createVoiceDiag(options?: VoiceDiagOptions): {
  log: VoiceDiagLogFn;
  get: () => VoiceDiagEvent[];
  clear: () => void;
  installHook: () => void;
} {
  return {
    log: (area, kind, detail) => logVoiceEvent(area, kind, detail, options),
    get: () => getVoiceDiag(options),
    clear: () => clearVoiceDiag(options),
    installHook: () => installVoiceDiagHook(options),
  };
}
