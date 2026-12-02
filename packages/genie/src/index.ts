/**
 * @shared/genie — Talk-only Gemini Live voice helper (Gemini Live first,
 * browser-voice fallback), per-app live-data grounding via function
 * tools the app supplies, free-tier note, memory-only transcripts.
 */
export {
  LiveSession,
  CoachLiveSession,
  liveTools,
  LIVE_MODEL,
  LIVE_INPUT_RATE,
  LIVE_OUTPUT_RATE,
  LIVE_IDLE_END_MS,
  LIVE_MAX_SESSION_MS,
  MIC_GATE_TAIL_MS,
  BARGE_IN_WINDOW_MS,
  RESUMPTION_GRACE_MS,
  type LiveVoiceState,
  type LiveFailureKind,
  type LiveEngineCallbacks,
  type LiveFetchTokenResult,
  type LiveSessionLike,
  type LiveTransport,
  type LiveToolHandler,
  type LiveSessionOptions,
} from "./live";
export { fetchLiveToken, checkLiveConfigured } from "./token";
export { FREE_NOTE, FREE_DETAILS } from "./free-tier";
export { default as Genie, type GenieProps, type GenieStrings } from "./Genie";
