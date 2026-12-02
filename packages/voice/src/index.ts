// @shared/voice — shared voice module: speech-to-text dictation (iOS
// push-to-talk, desktop continuous), voice-note recorder (IndexedDB),
// mic-level meter, speech typings, on-device diagnostics.
//
// Extracted from Care Handover + Interview Prep Coach (settled Dec 1, 2026).
// No keys, no network calls to any service. All user-facing strings are
// the generic ones from the sources; app-specific wording stays in the app.

export * from "./env";
export * from "./speech";
export * from "./diag";
export * from "./speak";
export * from "./recorder";
