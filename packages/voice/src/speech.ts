// Web Speech API helpers — speech recognition (voice-to-text) and speech
// synthesis (text-to-speech). Free, built into the browser. No API key,
// no backend, no new dependency.
//
// Recognition works in Chrome/Edge/Safari; Firefox and some other browsers
// don't support it, so every caller must check
// `isSpeechRecognitionSupported()` first and keep typing as the fallback.
// Speech synthesis is more widely supported.
//
// Typings + error messages ported from Interview Prep Coach's lib/speech.ts;
// voice selection (getVoicesReady / pickVoice) ported from its Genie.tsx.
// `onstart` is included on the recognition interface because the dictation
// engine in speak.ts needs it to tell "the session never really started"
// (permission/abort) from "it ran and ended".

// ---- Minimal typings for the (still partly vendor-prefixed) APIs ----

export interface SpeechRecognitionAlternative {
  transcript: string;
  confidence: number;
}

export interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternative;
}

export interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

export interface SpeechRecognitionErrorEventLike {
  error: string;
  message?: string;
}

export interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

export type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

declare global {
  interface Window {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  }
}

export function getSpeechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  return window.SpeechRecognition ?? window.webkitSpeechRecognition ?? null;
}

export function isSpeechRecognitionSupported(): boolean {
  return getSpeechRecognitionConstructor() !== null;
}

export function isSpeechSynthesisSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof window.speechSynthesis?.speak === "function"
  );
}

/** Plain-language explanation for a SpeechRecognition error code. */
export function speechErrorMessage(error: string): string {
  switch (error) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone access was blocked. Allow microphone access for this site in your browser settings, then try again — or type your answer instead.";
    case "no-speech":
      return "I didn't hear anything — try again, a little closer to the mic.";
    case "network":
      return "Voice input needs an internet connection (your browser sends the audio to its speech service). Check your connection, or type your answer instead.";
    case "audio-capture":
      return "No microphone was found on this device. Type your answer instead.";
    case "aborted":
      return "";
    default:
      return "Voice input stopped unexpectedly — you can try again, or type your answer instead.";
  }
}

/** Read text aloud via the browser's built-in speech synthesis. No-ops if unsupported. */
export function speakText(text: string, onEnd?: () => void): boolean {
  if (!isSpeechSynthesisSupported()) return false;
  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang =
      typeof navigator !== "undefined" && navigator.language ? navigator.language : "en-US";
    utterance.rate = 0.95;
    if (onEnd) utterance.onend = onEnd;
    window.speechSynthesis.speak(utterance);
    return true;
  } catch {
    return false;
  }
}

export function stopSpeaking(): void {
  if (isSpeechSynthesisSupported()) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Ignore — speech was already stopped.
    }
  }
}

/**
 * Voices load async — on iOS getVoices() is often empty on the first
 * call, so a caller must not conclude "no voice" until voiceschanged
 * has had a chance to deliver the list. Waits for voiceschanged, with a
 * 1500ms cap, then returns whatever is available (possibly empty).
 */
export function getVoicesReady(): Promise<SpeechSynthesisVoice[]> {
  if (typeof window === "undefined" || !window.speechSynthesis) return Promise.resolve([]);
  const have = window.speechSynthesis.getVoices();
  if (have.length) return Promise.resolve(have);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.speechSynthesis.removeEventListener("voiceschanged", onChange);
      resolve(window.speechSynthesis.getVoices());
    };
    const onChange = () => finish();
    window.speechSynthesis.addEventListener("voiceschanged", onChange);
    setTimeout(finish, 1500);
  });
}

/**
 * Best voice for a language prefix (default "en"), or null when there is
 * none. Prefers natural/enhanced/premium/Google voices, then a matching
 * language, then the browser default — the same scoring Interview Prep
 * Coach's Genie used for English.
 */
export function pickVoice(
  voices: SpeechSynthesisVoice[],
  langPrefix = "en",
): SpeechSynthesisVoice | null {
  const prefix = langPrefix.toLowerCase();
  const matching = voices.filter((v) => v.lang.toLowerCase().startsWith(prefix));
  if (!matching.length) return null;
  const score = (v: SpeechSynthesisVoice) => {
    const name = v.name.toLowerCase();
    let s = 0;
    if (name.includes("natural")) s += 40;
    if (name.includes("enhanced") || name.includes("premium")) s += 30;
    if (name.includes("google")) s += 20;
    if (v.lang.toLowerCase() === `${prefix}-us`) s += 5;
    if (v.default) s += 1;
    return s;
  };
  return [...matching].sort((a, b) => score(b) - score(a))[0] ?? null;
}
