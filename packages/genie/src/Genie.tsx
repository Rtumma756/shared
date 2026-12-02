// Shared Genie — a TALK-ONLY voice helper panel, generic across apps.
//
// Talk only: no Type mode, no text input, no typed messages, no chips,
// no persisted chat history at all. The panel is a Talk session UI:
// tap "Ask Genie" and a live call starts.
//
// Gemini Live first (./live.ts — the shared engine), falling back to
// the browser voice (Web Speech API via @shared/voice) when Live is
// not set up, busy, or fails — and the panel always says which path is
// active, in plain words. Where the browser has no SpeechRecognition
// (e.g. iOS Safari), Talk mode says so plainly. If no voice path
// works, the panel shows a plain notice naming the reason — there is
// NO typing fallback.
//
// Grounding is app-supplied: the Live session is seeded with a
// snapshot the app builds from its own live data
// (props.buildSnapshot) and can call the function tools the app
// supplies (props.tools / props.onToolCall) — executed client-side
// against already-loaded data, zero extra API cost. The browser-voice
// fallback answers from the app's rule-based engine
// (props.answerQuestion), client-side only, no API key, no backend,
// no cost, no LLM. This component imports NOTHING app-specific: every
// app value (greeting, snapshot, system instruction, tools, answers,
// grounding context, language) arrives via props.
//
// TALK IS EPHEMERAL (standing rule): Talk turns live in the in-memory
// `talkMessages` list only. They are NEVER written to any storage —
// when the session ends (End button, idle auto-end, panel close,
// unmount) the list is wiped, so one person's Talk conversation can
// never be read back by the next person who opens Genie on this
// device. Every Talk session starts fresh. A `legacyStorageKeys` prop
// names any chat key an older build of the app may have written, so
// it can be dropped on mount instead of ever being read back.
"use client";

import { useEffect, useRef, useState } from "react";
import type { Tool } from "@google/genai";
import {
  getSpeechRecognitionConstructor,
  getVoicesReady,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  pickVoice,
  type SpeechRecognitionLike,
} from "@shared/voice";
import { LiveSession, type LiveFailureKind, type LiveVoiceState } from "./live";
import { checkLiveConfigured, fetchLiveToken } from "./token";
import { FREE_DETAILS, FREE_NOTE } from "./free-tier";

/** Silence after speech started that ends the user's turn in Talk mode. */
const SILENCE_MS = 1800;
/** Delay before restarting recognition after it ends on its own. */
const RESTART_MS = 400;
/** Consecutive recognition errors before auto-retry stops (tap the circle to retry). */
const MAX_AUTO_RETRIES = 3;

interface Msg {
  id: number;
  role: "user" | "genie";
  text: string;
  /** Talk-mode turn: kept in memory only for the session, never persisted. */
  talk?: boolean;
}

/** Which voice path is actually talking right now. Shown in the Talk
 * screen in plain words, so the user always knows what he is talking
 * to: "live" = Gemini Live, "browser" = the device voice. */
type VoicePath = "live" | "browser";

type TalkNoteKey =
  | "micDenied"
  | "retry"
  | "stopped"
  | "unsupported"
  | "noVoice"
  | "fallbackNoKey"
  | "fallbackRateLimited"
  | "fallbackFailed";

/** Fixed English UI strings, overridable per app via the `strings`
 * prop (e.g. EN/TE/GU apps pass their own translations). Every string
 * the panel renders comes from here — nothing app-specific is baked in. */
export interface GenieStrings {
  fab?: string;
  title?: string;
  startTalk?: string;
  endTalk?: string;
  voicePathLive?: string;
  voicePathBrowser?: string;
  listening?: string;
  speaking?: string;
  thinking?: string;
  micDeniedStatus?: string;
  idleFootnote?: string;
  learnMore?: string;
  minimize?: string;
  expand?: string;
  close?: string;
  noteMicDenied?: string;
  noteRetry?: string;
  noteStopped?: string;
  noteUnsupported?: string;
  noteNoVoice?: string;
  noteFallbackNoKey?: string;
  noteFallbackRateLimited?: string;
  noteFallbackFailed?: string;
}

const DEFAULT_STRINGS: Required<GenieStrings> = {
  fab: "Talk to Genie",
  title: "Genie",
  startTalk: "🎙️ Start Talk",
  endTalk: "■ End Talk",
  voicePathLive: "Live voice (Gemini)",
  voicePathBrowser: "Browser voice",
  listening: "Listening…",
  speaking: "Genie speaking…",
  thinking: "Thinking…",
  micDeniedStatus:
    "Microphone access denied — allow the mic in your browser settings, or tap End and try again.",
  idleFootnote:
    "Voice only — Genie talks, there's nothing to type. Talk ends when you tap End, after a minute of silence, or when you close this panel. Nothing you say is saved.",
  learnMore: "Learn more",
  minimize: "Minimize Genie",
  expand: "Expand Genie",
  close: "Close Genie",
  noteMicDenied:
    "Microphone access was denied, so Talk can't listen yet. Allow the mic for this site in your browser settings, then tap the circle to try again.",
  noteRetry: "I didn't catch that — listening again…",
  noteStopped:
    "Talk stopped after several tries — tap the circle to try again.",
  noteUnsupported:
    "This device can't listen in Talk mode — it has no voice recognition. Genie is voice-only, so there's no way to talk on this device.",
  noteNoVoice: "Your device has no voice to speak with — replies stay as text on screen.",
  noteFallbackNoKey: "Live voice isn't set up yet, so Talk is using your browser's voice instead.",
  noteFallbackRateLimited:
    "The free voice service is busy right now, so Talk is using your browser's voice instead.",
  noteFallbackFailed:
    "Live voice couldn't connect, so Talk is using your browser's voice instead.",
};

function resolveStrings(overrides?: GenieStrings): Required<GenieStrings> {
  const out: Required<GenieStrings> = { ...DEFAULT_STRINGS };
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined) {
        (out as unknown as Record<string, string>)[key] = value;
      }
    }
  }
  return out;
}

/** BCP 47 tag for recognition / synthesis from the app's short lang
 * code. Unknown codes pass through unchanged. */
function speechLangTag(lang: string): string {
  switch (lang.toLowerCase()) {
    case "en":
      return "en-US";
    case "te":
      return "te-IN";
    case "gu":
      return "gu-IN";
    default:
      return lang;
  }
}

function GenieLamp() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M6 15c-1.5 0-2.5 1-2.5 2.2 0 .9.6 1.6 1.4 1.9C5.7 19.7 7 20 9 20h7.5c2.8 0 4.5-1.6 4.5-3.6 0-1.9-1.6-3.2-3.6-3.2-.3-2.3-1.6-4.3-3.5-5.4.3-.5.5-1.1.5-1.8 0-1.7-1.3-3-3-3s-3 1.3-3 3c0 .6.2 1.2.5 1.7C7.3 9.4 6.3 12 6 15Z"
        fill="currentColor"
      />
      <path d="M13.5 3.5c.8-.4 1.7-.6 2.5-.4M15.5 5.5c.6.3 1 .9 1.1 1.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

export interface GenieProps<Ctx = unknown> {
  /** Greeting shown as the first Talk message of every session. */
  greeting: string;
  /** The app's grounding context, passed through opaquely to
   * buildSnapshot / answerQuestion. */
  ctx: Ctx;
  /** Build the live snapshot the Live session is seeded with (and
   * re-pushed when ctx changes). Receives the app's lang too, so the
   * snapshot can be built in the reply language. */
  buildSnapshot: (ctx: Ctx, lang: string) => string;
  /** System instruction for the Live session, from the snapshot. */
  buildSystemInstruction: (snapshot: string) => string;
  /** Function tools for the Live session (return [] for none). */
  tools: () => Tool[];
  /** Execute a function tool call client-side, against already-loaded
   * app data. */
  onToolCall: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Rule-based fallback answer for the browser-voice path. */
  answerQuestion: (text: string, ctx: Ctx) => string;
  /** Free-tier note / details. Default to ./free-tier.ts. */
  freeNote?: string;
  freeDetails?: string;
  /** Reply language, passed to recognition/synthesis and the app's
   * snapshot builder. Default "en". */
  lang?: string;
  /** Override the panel's fixed English UI strings. */
  strings?: GenieStrings;
  /** Live-token route in the app. Default "/api/live-token". */
  tokenRoute?: string;
  /** Chat keys an older build of the app may have persisted — dropped
   * on mount, never read. */
  legacyStorageKeys?: string[];
}

export default function Genie<Ctx = unknown>({
  greeting,
  ctx,
  buildSnapshot,
  buildSystemInstruction,
  tools,
  onToolCall,
  answerQuestion,
  freeNote,
  freeDetails,
  lang = "en",
  strings,
  tokenRoute = "/api/live-token",
  legacyStorageKeys,
}: GenieProps<Ctx>) {
  const s = resolveStrings(strings);
  const freeNoteText = freeNote ?? FREE_NOTE;
  const freeDetailsText = freeDetails ?? FREE_DETAILS;
  const [open, setOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  /** A Talk session is live right now. False = idle panel (greeting +
   * Start Talk button), never a text chat. */
  const [inTalk, setInTalk] = useState(false);
  /** Talk turns for the CURRENT session only — in-memory, never
   * persisted. Wiped when the session ends (End, idle auto-end,
   * panel close, unmount). */
  const [talkMessages, setTalkMessages] = useState<Msg[]>([]);
  const [thinking, setThinking] = useState(false);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [liveTranscript, setLiveTranscript] = useState("");
  const [talkUnsupported, setTalkUnsupported] = useState(false);
  const [talkNote, setTalkNote] = useState<TalkNoteKey | null>(null);
  const [micDenied, setMicDenied] = useState(false);
  const [voicePath, setVoicePath] = useState<VoicePath | null>(null);
  const [liveFreeExpanded, setLiveFreeExpanded] = useState(false);
  /** Live is configured (server key present), from a lightweight GET
   * on panel open that mints no token. The free-tier note shows
   * whenever this is true — even before mic permission is granted,
   * and even after a fallback to the browser voice. */
  const [liveConfigured, setLiveConfigured] = useState(false);

  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const langRef = useRef(lang);
  langRef.current = lang;
  const propsRef = useRef({
    greeting,
    buildSnapshot,
    buildSystemInstruction,
    tools,
    onToolCall,
    answerQuestion,
    tokenRoute,
  });
  propsRef.current = {
    greeting,
    buildSnapshot,
    buildSystemInstruction,
    tools,
    onToolCall,
    answerQuestion,
    tokenRoute,
  };
  const inTalkRef = useRef(false);
  const openRef = useRef(false);
  const liveSessionRef = useRef<LiveSession | null>(null);
  /** Which Talk engine is in use: "live" while a Live session is being
   * attempted or is running, "browser" after a Live fallback. The
   * mic-circle retry follows it — Live retries the Live session,
   * browser restarts recognition. */
  const talkEngineRef = useRef<"live" | "browser" | null>(null);
  /** Accumulated Live transcripts for the current turn — flushed to the
   * in-memory Talk list when the model finishes the turn (or discarded
   * on End). Never persisted. */
  const liveUserTextRef = useRef("");
  const liveModelTextRef = useRef("");
  /** Last snapshot pushed to the Live session, so app-data refreshes
   * only push when the data actually changed. */
  const lastSnapshotRef = useRef("");
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speakTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speakTokenRef = useRef(0);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finalRef = useRef("");
  const interimRef = useRef("");
  const heardRef = useRef(false);
  const finalizingRef = useRef(false);
  const speakingRef = useRef(false);
  const micDeniedRef = useRef(false);
  /** Mirror of talkUnsupported for use inside recognition callbacks
   * (state reads stale there). Set wherever setTalkUnsupported is. */
  const talkUnsupportedRef = useRef(false);
  const errCountRef = useRef(0);
  /** The fallback notice is sticky: it must survive the listening
   * resume that follows a text-only reply, and clear only on the next
   * finished turn, entering Talk, or End. */
  const stickyNoteRef = useRef(false);
  const idRef = useRef(1);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const TALK_NOTES: Record<TalkNoteKey, string> = {
    micDenied: s.noteMicDenied,
    retry: s.noteRetry,
    stopped: s.noteStopped,
    unsupported: s.noteUnsupported,
    noVoice: s.noteNoVoice,
    fallbackNoKey: s.noteFallbackNoKey,
    fallbackRateLimited: s.noteFallbackRateLimited,
    fallbackFailed: s.noteFallbackFailed,
  };

  // Warm the TTS voice list (client-only; keeps the server prerender
  // and the first client render in agreement).
  useEffect(() => {
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.getVoices();
      const onVoices = () => window.speechSynthesis.getVoices();
      window.speechSynthesis.addEventListener("voiceschanged", onVoices);
      return () => window.speechSynthesis.removeEventListener("voiceschanged", onVoices);
    }
    return undefined;
  }, []);

  // Talk-only: no persisted chat history exists. Drop any stored chat
  // a pre-Talk-only build of the app may have written, so no Talk text
  // can ever be read back from storage.
  useEffect(() => {
    try {
      for (const key of legacyStorageKeys ?? []) localStorage.removeItem(key);
    } catch {
      /* storage unavailable — nothing to purge */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // App data refreshed mid-conversation (Live Talk): push the new
  // snapshot into the session — only when the data actually changed,
  // so a re-render never spams the model.
  useEffect(() => {
    const live = liveSessionRef.current;
    if (!live || !inTalkRef.current) return;
    const snapshot = propsRef.current.buildSnapshot(ctx, langRef.current);
    if (snapshot !== lastSnapshotRef.current) {
      lastSnapshotRef.current = snapshot;
      live.pushSnapshot(snapshot);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [talkMessages, thinking, liveTranscript]);

  // Stop everything on unmount.
  useEffect(() => () => stopAll(), []); // eslint-disable-line react-hooks/exhaustive-deps

  function setInTalkBoth(v: boolean) {
    inTalkRef.current = v;
    setInTalk(v);
  }

  function setTalkUnsupportedBoth(v: boolean) {
    talkUnsupportedRef.current = v;
    setTalkUnsupported(v);
  }

  /** Talk turns for the current Talk session, kept in memory and wiped
   * when the session ends. Never persisted — there is no persisted
   * chat history at all in the Talk-only design. */
  function pushTalkMsg(role: Msg["role"], text: string) {
    const id = idRef.current++;
    setTalkMessages((prev) => [...prev, { id, role, text, talk: true }]);
    return id;
  }

  /** Flush accumulated Live transcripts into the current Talk
   * session's in-memory list (user turn first, then Genie's spoken
   * reply) — so the user still sees what was said during the call.
   * In-memory only: never persisted. The list is wiped when the Talk
   * session ends. */
  function flushLiveTurn() {
    const user = liveUserTextRef.current.trim();
    const model = liveModelTextRef.current.trim();
    liveUserTextRef.current = "";
    liveModelTextRef.current = "";
    if (user) pushTalkMsg("user", user);
    if (model) pushTalkMsg("genie", model);
  }

  /** Cancel speech AND abort recognition, clear every voice timer.
   * One tap ends all voice. Also wipes the session's in-memory Talk
   * turns and any un-flushed Live transcript text — Talk is ephemeral,
   * nothing from it may survive into any storage or be visible to the
   * next person who opens Genie. The Talk note is deliberately NOT
   * cleared here: the idle panel shows the last notice (e.g. why Talk
   * fell back or is unsupported) until the next Talk starts. */
  function stopAll() {
    liveUserTextRef.current = "";
    liveModelTextRef.current = "";
    setTalkMessages([]);
    liveSessionRef.current?.end();
    liveSessionRef.current = null;
    talkEngineRef.current = null;
    setVoicePath(null);
    setLiveFreeExpanded(false);
    setListening(false);
    setSpeaking(false);
    setMicDenied(false);
    micDeniedRef.current = false;
    setLiveTranscript("");
    stickyNoteRef.current = false;
    finalRef.current = "";
    interimRef.current = "";
    heardRef.current = false;
    finalizingRef.current = false;
    speakingRef.current = false;
    errCountRef.current = 0;
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        /* already stopped */
      }
    }
    speakTokenRef.current++; // invalidate any in-flight chunk chain
    if (typeof window !== "undefined" && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }
    for (const ref of [timerRef, speakTimerRef, silenceTimerRef, restartTimerRef]) {
      if (ref.current) {
        clearTimeout(ref.current);
        ref.current = null;
      }
    }
    setThinking(false);
  }

  /** Stop a reply being spoken right now, without ending the session
   * — the tap-to-interrupt path on the browser voice. End/Stop
   * invalidates the chunk token, so the chain stops cleanly mid-reply. */
  function cancelSpeech() {
    speakTokenRef.current++; // invalidate any in-flight chunk chain
    if (speakTimerRef.current) {
      clearTimeout(speakTimerRef.current);
      speakTimerRef.current = null;
    }
    if (typeof window !== "undefined" && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }
    setSpeaking(false);
    speakingRef.current = false;
  }

  function scheduleRestart(ms: number) {
    if (restartTimerRef.current) return;
    restartTimerRef.current = setTimeout(() => {
      restartTimerRef.current = null;
      startListening();
    }, ms);
  }

  /**
   * Speak a reply naturally, in the panel's language, through the
   * device's native voice: the written bubble keeps the full answer,
   * but the spoken version is split into sentences and spoken as
   * separate utterances with a short pause between them, at a slightly
   * slower rate (~0.95). The best voice for the language is picked per
   * utterance. If the device has no voice for the language at all,
   * onNoVoice fires and the reply stays text-only on screen — never a
   * silent nothing. End/Stop invalidates the chunk token, so the chain
   * stops cleanly mid-reply. A safety timer moves on if the browser
   * never fires onend (headless, or no voice installed), so the Talk
   * loop never hangs.
   */
  function speak(text: string, onDone?: () => void, onNoVoice?: () => void) {
    if (typeof window === "undefined" || !isSpeechSynthesisSupported()) {
      onNoVoice?.();
      onDone?.();
      return;
    }
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* ignore */
    }
    if (speakTimerRef.current) {
      clearTimeout(speakTimerRef.current);
      speakTimerRef.current = null;
    }
    const chunks = text
      .split(/(?<=[.!?])\s+/)
      .map((c) => c.trim())
      .filter(Boolean);
    if (!chunks.length) {
      onDone?.();
      return;
    }
    const token = ++speakTokenRef.current;
    // Voices load async — on iOS getVoices() is often empty on the
    // first call, so a reply must not conclude "no voice" until
    // voiceschanged has had a chance to deliver the list.
    void getVoicesReady().then((voices) => {
      if (token !== speakTokenRef.current) return; // stopped while waiting
      const voice = pickVoice(voices, langRef.current.slice(0, 2).toLowerCase());
      if (!voice) {
        onNoVoice?.();
        onDone?.();
        return;
      }
      let idx = 0;
      setSpeaking(true);
      speakingRef.current = true;
      const finish = () => {
        if (speakTimerRef.current) {
          clearTimeout(speakTimerRef.current);
          speakTimerRef.current = null;
        }
        setSpeaking(false);
        speakingRef.current = false;
        onDone?.();
      };
      const speakNext = () => {
        if (token !== speakTokenRef.current) return; // stopped / superseded
        if (idx >= chunks.length) {
          finish();
          return;
        }
        const chunk = chunks[idx++];
        const utter = new SpeechSynthesisUtterance(chunk);
        utter.lang = speechLangTag(langRef.current);
        try {
          utter.voice = voice;
        } catch {
          /* a foreign voice object (e.g. a test stub) is rejected — the
             utterance still speaks in the right language without it */
        }
        utter.rate = 0.95;
        utter.pitch = 1;
        const startedAt = Date.now();
        let done = false;
        const next = () => {
          if (done) return;
          done = true;
          if (speakTimerRef.current) {
            clearTimeout(speakTimerRef.current);
            speakTimerRef.current = null;
          }
          // Short pause between sentences, then the next chunk.
          speakTimerRef.current = setTimeout(speakNext, 250);
        };
        const estimateMs = Math.min(30000, Math.max(2000, (chunk.length / 12) * 1000));
        speakTimerRef.current = setTimeout(next, estimateMs);
        utter.onend = () => {
          if (Date.now() - startedAt < 500) return;
          next();
        };
        utter.onerror = () => {
          if (Date.now() - startedAt < 500) return;
          next();
        };
        try {
          window.speechSynthesis.speak(utter);
        } catch {
          next();
        }
      };
      speakNext();
    });
  }

  /** Answer a spoken question (browser-voice Talk path): the app's
   * rule-based reply, shown as an in-memory Talk message and spoken
   * aloud. */
  function answer(text: string, speakReply: boolean) {
    const currentCtx = ctxRef.current;
    setThinking(true);
    timerRef.current = setTimeout(() => {
      const reply = propsRef.current.answerQuestion(text, currentCtx);
      setThinking(false);
      finalizingRef.current = false;
      setTalkNote(null); // any stale voice note is done once the reply lands
      pushTalkMsg("genie", reply);
      if (speakReply) {
        speak(
          reply,
          () => {
            // Talk loop: once the reply finishes, listen for the next turn.
            if (inTalkRef.current) startListening();
          },
          () => {
            // No voice on the device: the reply stays as text on screen,
            // and listening resumes so the conversation can continue.
            setTalkNote("noVoice");
            if (inTalkRef.current) startListening();
          },
        );
      }
    }, 450);
  }

  /** Start one listening pass in Talk mode. Recognition is paused while Genie speaks. */
  function startListening() {
    if (!inTalkRef.current) return;
    if (recognitionRef.current) return;
    if (micDeniedRef.current) return;
    const Ctor = getSpeechRecognitionConstructor();
    if (!Ctor) {
      setTalkUnsupportedBoth(true);
      setTalkNote("unsupported");
      return;
    }
    const rec: SpeechRecognitionLike = new Ctor();
    rec.lang = speechLangTag(langRef.current);
    rec.interimResults = true;
    rec.continuous = true;
    recognitionRef.current = rec;
    setListening(true);
    // A sticky note (e.g. the Live fallback notice) survives the
    // resume; a transient note (e.g. the retry note) clears once
    // listening is live again.
    if (!stickyNoteRef.current) setTalkNote(null);
    rec.onresult = (e) => {
      let newFinal = "";
      let newInterim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const transcript = r[0]?.transcript ?? "";
        if (!transcript) continue;
        if (r.isFinal) newFinal += transcript;
        else newInterim += transcript;
      }
      if (newFinal) {
        finalRef.current = (finalRef.current + " " + newFinal).trim();
        errCountRef.current = 0;
      }
      if (newInterim) interimRef.current = newInterim;
      if (newFinal || newInterim) {
        heardRef.current = true;
        errCountRef.current = 0;
        setLiveTranscript((finalRef.current + " " + interimRef.current).trim());
        // Reset the silence clock on every bit of speech — the turn ends
        // only after SILENCE_MS with nothing heard.
        if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = setTimeout(finalizeTurn, SILENCE_MS);
      }
    };
    rec.onerror = (e) => {
      recognitionRef.current = null;
      setListening(false);
      if (e.error === "aborted") return; // our own Stop/End — stay silent
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        micDeniedRef.current = true;
        setMicDenied(true);
        // A sticky fallback notice (Live failed, Talk is on the browser
        // voice) must survive: the status line already says the mic is
        // denied, and wiping the note would hide why Talk fell back.
        if (!stickyNoteRef.current) setTalkNote("micDenied");
        return;
      }
      // no-speech / network / audio-capture: keep Talk alive, retry —
      // but only while the retry budget lasts. Once it is spent Talk
      // has stopped, so the note must say that instead of "listening
      // again", which would be untrue.
      errCountRef.current += 1;
      if (inTalkRef.current && errCountRef.current < MAX_AUTO_RETRIES) {
        setTalkNote("retry");
        scheduleRestart(1000);
      } else {
        setTalkNote("stopped");
      }
    };
    rec.onend = () => {
      recognitionRef.current = null;
      setListening(false);
      // Chrome ends recognition on its own — restart while Talk is active,
      // unless we are mid-turn (speaking) or finalizing a turn, the voice
      // path is terminally unsupported, or the retry budget is spent.
      // Without the last two guards, onend fires after every onerror and
      // restarts recognition forever — bypassing MAX_AUTO_RETRIES.
      if (
        inTalkRef.current &&
        !speakingRef.current &&
        !finalizingRef.current &&
        !micDeniedRef.current &&
        !talkUnsupportedRef.current &&
        errCountRef.current < MAX_AUTO_RETRIES
      ) {
        scheduleRestart(RESTART_MS);
      }
    };
    try {
      rec.start();
    } catch {
      recognitionRef.current = null;
      setListening(false);
      // start() throwing counts against the retry budget too — without
      // this the path restarts forever and the note never turns terminal.
      errCountRef.current += 1;
      if (errCountRef.current < MAX_AUTO_RETRIES) {
        setTalkNote("retry");
        scheduleRestart(1000);
      } else {
        setTalkNote("stopped");
      }
    }
  }

  /** Silence ended the user's turn: send what was heard to Genie. */
  function finalizeTurn() {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    const q = (finalRef.current + " " + interimRef.current).trim();
    finalRef.current = "";
    interimRef.current = "";
    heardRef.current = false;
    setLiveTranscript("");
    setTalkNote(null); // a finished turn clears any stale voice note
    stickyNoteRef.current = false;
    if (!q) {
      // Silence with no speech: just keep listening.
      if (inTalkRef.current && !speakingRef.current) startListening();
      return;
    }
    if (!inTalkRef.current) return;
    finalizingRef.current = true;
    // Stop recognition before Genie speaks — it must not hear its own voice.
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        /* already stopped */
      }
    }
    setListening(false);
    pushTalkMsg("user", q);
    answer(q, true);
  }

  /** Live session failed (or the key isn't set up): say so plainly and
   * fall back to the browser voice — never a silent downgrade. If the
   * browser can't listen either, Talk says that instead. There is no
   * typing fallback. */
  function handleLiveFailure(kind: LiveFailureKind) {
    liveSessionRef.current = null;
    if (kind === "mic-denied") {
      micDeniedRef.current = true;
      setMicDenied(true);
      // Keep a sticky fallback notice if one is showing — the status
      // line already says the mic is denied.
      if (!stickyNoteRef.current) setTalkNote("micDenied");
      return; // talkEngineRef stays "live" — the circle retries Live
    }
    if (kind === "unsupported") {
      talkEngineRef.current = null;
      // No voice path at all: end the session and show the reason on
      // the idle panel, with Start Talk to retry.
      endTalk();
      setTalkUnsupportedBoth(true);
      setTalkNote("unsupported");
      return;
    }
    talkEngineRef.current = "browser";
    setVoicePath("browser");
    const noteKey =
      kind === "no-key"
        ? "fallbackNoKey"
        : kind === "rate-limited"
          ? "fallbackRateLimited"
          : "fallbackFailed";
    // The fallback notice must survive startListening() below (which
    // clears transient notes) — like the no-voice note, it is sticky
    // until the next finished turn. Without this the user never sees
    // why Talk is on the browser voice.
    stickyNoteRef.current = true;
    setTalkNote(noteKey);
    if (isSpeechRecognitionSupported()) {
      startListening();
    } else {
      setTalkUnsupportedBoth(true);
      setTalkNote("unsupported");
    }
  }

  /** Start a Gemini Live Talk session on the shared engine with a
   * Genie system instruction seeded from the app's own live data, plus
   * the app's function tools for anything not in the snapshot.
   * Failures surface through onFailure -> handleLiveFailure
   * (plain-language fallback). */
  function startLiveTalk() {
    talkEngineRef.current = "live";
    setVoicePath("live");
    const snapshot = propsRef.current.buildSnapshot(ctxRef.current, langRef.current);
    lastSnapshotRef.current = snapshot;
    const session = new LiveSession({
      fetchToken: () => fetchLiveToken(propsRef.current.tokenRoute),
      systemInstruction: propsRef.current.buildSystemInstruction(snapshot),
      tools: propsRef.current.tools(),
      onToolCall: async (name, args) => propsRef.current.onToolCall(name, args),
      callbacks: {
        onState: (st: LiveVoiceState) => {
          if (st === "listening") {
            setListening(true);
            setSpeaking(false);
          } else if (st === "speaking") {
            setSpeaking(true);
            setListening(false);
          } else {
            setListening(false);
            setSpeaking(false);
          }
        },
        onUserTranscript: (text) => {
          liveUserTextRef.current = text;
          setLiveTranscript(text);
        },
        onModelTranscript: (text) => {
          liveModelTextRef.current = text;
        },
        onTurnComplete: (userText, modelText) => {
          // The turn is done: the accumulated transcripts become
          // in-memory Talk messages (user first, then Genie's spoken
          // reply). Never persisted.
          liveUserTextRef.current = userText;
          liveModelTextRef.current = modelText;
          setLiveTranscript("");
          setTalkNote(null);
          flushLiveTurn();
        },
        onFailure: (kind) => {
          if (!inTalkRef.current) return;
          handleLiveFailure(kind);
        },
        onIdleEnd: () => {
          // ~60 s of silence: the session ended itself. Return to the
          // idle panel — an open mic bills input, so staying in Talk
          // is not an option.
          endTalk();
        },
      },
    });
    liveSessionRef.current = session;
    void session.start();
  }

  /** Lightweight configured check (GET mints no token): the free-tier
   * note shows whenever Live is configured, even before the mic is
   * granted — a mic-denied browser must still see the Live path. */
  function checkConfigured() {
    setLiveConfigured(false);
    void checkLiveConfigured(propsRef.current.tokenRoute).then((ok) => {
      if (openRef.current) setLiveConfigured(ok);
    });
  }

  function enterTalk() {
    if (inTalkRef.current) return;
    setTalkNote(null);
    setTalkUnsupportedBoth(false);
    stickyNoteRef.current = false;
    setInTalkBoth(true);
    micDeniedRef.current = false;
    setMicDenied(false);
    errCountRef.current = 0;
    liveUserTextRef.current = "";
    liveModelTextRef.current = "";
    setLiveTranscript("");
    // Every Talk session starts fresh: no trace of any earlier Talk
    // session is ever shown (the list is wiped on session end too).
    setTalkMessages([]);
    pushTalkMsg("genie", propsRef.current.greeting);
    checkConfigured();
    // Live first (Gemini, free tier). If the key isn't set up, the
    // free tier is busy, or the session fails, Talk falls back to the
    // browser voice and says so plainly — never a silent downgrade.
    // If no voice path works, the panel says so plainly instead.
    startLiveTalk();
  }

  function endTalk() {
    stopAll();
    setInTalkBoth(false);
  }

  function openPanel() {
    openRef.current = true;
    setOpen(true);
    setMinimized(false);
    checkConfigured();
    // Talk-only: opening the panel starts the call.
    setTimeout(() => enterTalk(), 0);
  }

  function closePanel() {
    openRef.current = false;
    stopAll();
    setInTalkBoth(false);
    setOpen(false);
  }

  /** Tap the mic circle: interrupt on purpose while Genie speaks,
   * retry the mic when it was denied, restart the engine otherwise.
   * Tap-to-interrupt works on BOTH voice paths — Live stops playback
   * and opens the barge-in window (engine.interruptByUser), browser
   * stops the spoken reply and listens again. */
  function onListenCircleTap() {
    if (speaking) {
      if (talkEngineRef.current === "live" && liveSessionRef.current) {
        liveSessionRef.current.interruptByUser();
      } else if (talkEngineRef.current === "browser") {
        // Browser Talk: recognition is already paused while the reply
        // speaks, so interrupting means stopping the reply itself.
        // Abort any recognition in flight too, then listen again.
        const rec = recognitionRef.current;
        recognitionRef.current = null;
        if (rec) {
          rec.onresult = null;
          rec.onerror = null;
          rec.onend = null;
          try {
            rec.abort();
          } catch {
            /* already stopped */
          }
        }
        cancelSpeech();
        setListening(false);
        startListening();
      }
      return;
    }
    if (micDeniedRef.current) {
      // Tapping the circle retries the mic: clear the denied flag and
      // start listening again. If the browser still refuses, onerror
      // fires and the state comes back with its note. In Live mode the
      // retry re-starts the Live session; after a Live fallback it
      // restarts browser recognition.
      micDeniedRef.current = false;
      setMicDenied(false);
      errCountRef.current = 0;
      if (talkEngineRef.current === "live") {
        startLiveTalk();
      } else {
        startListening();
      }
      return;
    }
    if (talkUnsupportedRef.current) {
      // Deliberate retry after a terminal failure: clear the flag
      // first, or the status would go blank (startListening clears
      // the note while the flag still forces the status to show it).
      // If the browser has no voice path either, startListening puts
      // the notice straight back — and the onend guard refuses to
      // restart once it is set again, so this cannot loop.
      setTalkUnsupportedBoth(false);
      errCountRef.current = 0;
      startListening();
      return;
    }
    if (talkEngineRef.current === "live") {
      if (!liveSessionRef.current) startLiveTalk();
      return;
    }
    // A deliberate tap is a fresh attempt: reset the error count, or
    // a tap after the retry budget was spent ("Talk stopped") would
    // show "stopped" again on the very next error with no retries.
    if (!listening) {
      errCountRef.current = 0;
      startListening();
    }
  }

  const talkNoteText = talkNote ? TALK_NOTES[talkNote] : "";
  // When the mic is denied, the status must say so — it used to keep
  // saying "Listening…" while the note said otherwise.
  const talkStatus = talkUnsupported
    ? talkNoteText
    : micDenied
      ? s.micDeniedStatus
      : thinking
        ? s.thinking
        : speaking
          ? s.speaking
          : s.listening;

  return (
    <>
      {!open && (
        <button
          type="button"
          className="genie-fab no-print"
          onClick={openPanel}
          aria-label={s.fab}
          data-testid="genie-fab"
        >
          <GenieLamp />
          <span>{s.fab}</span>
        </button>
      )}

      {open && (
        <section
          className={`genie-panel no-print ${minimized ? "genie-minimized" : ""}`}
          role="dialog"
          aria-label={`Genie — ${s.title}`}
          data-testid="genie-panel"
        >
          <div className="genie-header">
            <span className="genie-header-title">
              <GenieLamp /> {s.title}
              {inTalk && <span className="badge bg-danger ms-2">Talk</span>}
            </span>
            <span className="d-flex align-items-center gap-1">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={() => setMinimized((m) => !m)}
                aria-label={minimized ? s.expand : s.minimize}
                data-testid="genie-minimize"
              >
                {minimized ? "▢" : "—"}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={closePanel}
                aria-label={s.close}
                data-testid="genie-close"
              >
                ✕
              </button>
            </span>
          </div>

          {!minimized && (
            <>
              {!inTalk && (
                <div className="genie-idle p-3" data-testid="genie-idle">
                  <p className="mb-2">{greeting}</p>
                  {talkNoteText && (
                    <div className="genie-talk-note mb-2" data-testid="genie-talk-note">
                      {talkNoteText}
                    </div>
                  )}
                  {liveConfigured && (
                    <div className="genie-live-note mb-2" data-testid="genie-live-free-note">
                      {freeNoteText}{" "}
                      <button
                        type="button"
                        className="genie-live-more"
                        onClick={() => setLiveFreeExpanded((v) => !v)}
                        aria-expanded={liveFreeExpanded}
                        data-testid="genie-live-free-more"
                      >
                        {s.learnMore}
                      </button>
                      {liveFreeExpanded && (
                        <div className="genie-live-details">{freeDetailsText}</div>
                      )}
                    </div>
                  )}
                  <button
                    type="button"
                    className="btn btn-success w-100"
                    onClick={enterTalk}
                    data-testid="genie-start-talk"
                  >
                    {s.startTalk}
                  </button>
                  <p className="text-muted small mb-0 mt-2">{s.idleFootnote}</p>
                </div>
              )}

              {inTalk && (
                <>
                  <div className="genie-talk-status" data-testid="genie-talk-status">
                    <div className="genie-voice-path" data-testid="genie-voice-path">
                      {voicePath === "live" ? s.voicePathLive : s.voicePathBrowser}
                    </div>
                    {liveConfigured && (
                      <div className="genie-live-note" data-testid="genie-live-free-note">
                        {freeNoteText}{" "}
                        <button
                          type="button"
                          className="genie-live-more"
                          onClick={() => setLiveFreeExpanded((v) => !v)}
                          aria-expanded={liveFreeExpanded}
                          data-testid="genie-live-free-more"
                        >
                          {s.learnMore}
                        </button>
                        {liveFreeExpanded && (
                          <div className="genie-live-details">{freeDetailsText}</div>
                        )}
                      </div>
                    )}
                    <button
                      type="button"
                      className={`genie-listen-circle ${listening ? "genie-listening-on" : speaking ? "genie-speaking-on" : micDenied ? "genie-mic-denied" : ""}`}
                      onClick={onListenCircleTap}
                      aria-label={talkStatus}
                      data-testid="genie-listen-circle"
                    >
                      🎙️
                    </button>
                    <div className="genie-talk-state">{talkStatus}</div>
                    <div className="genie-transcript" data-testid="genie-transcript">
                      {liveTranscript ? `“${liveTranscript}”` : " "}
                    </div>
                    {talkNoteText && !talkUnsupported && (
                      <div className="genie-talk-note" data-testid="genie-talk-note">
                        {talkNoteText}
                      </div>
                    )}
                  </div>

                  <div className="genie-messages" data-testid="genie-messages">
                    {talkMessages.map((m) => (
                      <div key={m.id} className={`genie-msg ${m.role === "user" ? "genie-msg-user" : "genie-msg-genie"}`}>
                        <div className="genie-msg-text">{m.text}</div>
                      </div>
                    ))}
                    {thinking && (
                      <div className="genie-msg genie-msg-genie" data-testid="genie-thinking">
                        <div className="genie-msg-text">
                          <span className="genie-dots">
                            <span>.</span>
                            <span>.</span>
                            <span>.</span>
                          </span>{" "}
                          {s.thinking}
                        </div>
                      </div>
                    )}
                    <div ref={messagesEndRef} />
                  </div>

                  <button
                    type="button"
                    className="btn btn-danger w-100 genie-end"
                    onClick={endTalk}
                    data-testid="genie-end"
                  >
                    {s.endTalk}
                  </button>
                </>
              )}
            </>
          )}
        </section>
      )}
    </>
  );
}
