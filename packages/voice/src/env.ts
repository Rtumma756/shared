// Voice environment detection + platform-specific guidance.
//
// Two iOS Safari facts drive the voice design (verified against WebKit bug
// 321436 and field reports, Dec 1, 2026):
//  1. Safari only allows recognition.start() from a user gesture. A restart
//     from a timer after onend is refused (not-allowed), so the continuous +
//     auto-restart loop that works on desktop Chrome cannot work on Safari
//     or any iOS browser (all iOS browsers are WebKit). Those need
//     push-to-talk: one tap = one utterance, results accumulate.
//  2. SpeechRecognition's permission is separate from the microphone
//     permission on iOS. start() can fail (or abort right after the user
//     grants permission, iOS 18) unless the mic was primed with
//     getUserMedia first, from the same tap.
//
// Ported verbatim from Care Handover's lib/voice-env.ts.

export function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

export function isSafari(): boolean {
  if (typeof navigator === "undefined") return false;
  // Safari (not Chrome/Edge/Firefox on macOS, not Chrome on iOS — that is
  // covered by isIOS anyway, since every iOS browser is WebKit).
  return /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
}

/** True where recognition.start() only works from a user gesture. */
export function needsPushToTalk(): boolean {
  return isIOS() || isSafari();
}

/** How to re-allow the microphone, in words that match the device in hand. */
export function micBlockedMessage(): string {
  if (isIOS()) {
    return "Microphone is blocked for this site. On your iPhone: tap the aA button in Safari's address bar → Website Settings → Microphone → Allow, then reload this page.";
  }
  return "Microphone is blocked — allow it in this browser's site settings, then tap the mic to try again.";
}
