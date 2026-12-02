# shared — reusable infrastructure for the 12 apps

One repo, versioned TypeScript packages, **$0, no new services, no keys
inside the packages** (keys are passed in by the consuming app).
Approved by the user Dec 2, 2026: start with voice + Genie.

## Packages

| Package | What it is | Extracted from |
|---|---|---|
| `@shared/voice` | Speech-to-text dictation (iOS push-to-talk, desktop continuous + restart), voice-note recorder (IndexedDB), mic-level meter, speech typings, on-device diagnostics | Care Handover + Interview Prep Coach (settled Dec 1, 2026) |
| `@shared/genie` | Talk-only Gemini Live voice helper: Live first, browser-voice fallback, mic gate + tap-to-interrupt, free-tier note, memory-only transcripts, per-app grounding via function tools the app supplies | IndiaInvest + Interview Prep Coach (Talk-only rollout Nov 29, 2026) |
| `@shared/investing` | Investing engine (pure functions): deterministic PRNG + hash, SMA/RSI/ATR, supply/demand zones, composite scoring (momentum 30 / value 20 / quality 20 / S&D 30), regime labels, R:R trade levels | IndiaInvest + InvestEasy (extracted Dec 2, 2026; InvestEasy wired in — IndiaInvest + Pilotfolio migration still open, their live copies untouched) |

## How apps consume them (vendoring)

The 12 apps are separate Vercel Hobby projects with no npm account and
no tokens on file, so the packages are **vendored**, not published:

```sh
node scripts/sync.mjs ~/workspace/interview-prep-coach-vercel all
```

This copies `packages/<pkg>/src` into `<app>/lib/@shared/<pkg>/src` and
stamps `VERSION.json` (`{ name, version, sha }`) so drift is detectable.
The app's `tsconfig.json` needs:

```json
"paths": { "@shared/*": ["./lib/@shared/*/src"] }
```

Import specifiers (`@shared/voice`, `@shared/genie`) already match real
npm names, so the upgrade path later is: publish to the npm registry and
replace the vendored copies with real dependencies — no import changes.

## Rules

- **No keys in the packages.** The Gemini API key stays in the consuming
  app's Vercel env; the token route (`/api/live-token`) stays in the app.
- **No app content in the packages.** Genie grounding (snapshots, tools,
  rule-based fallback answers, greetings) is supplied by the app.
- **Settled behaviour only.** Voice follows the iOS Safari rules in
  `~/AGENTS.md` (push-to-talk on iOS, mic priming, 15s watchdog,
  plain-language errors). Genie is Talk-only — no typing, no typing
  fallback, transcripts memory-only.
- **Never claim real-audio behaviour is proven** — only the user's phone
  proves that.

## Status

- `v0.1.0` — voice + genie extracted; Interview Prep Coach migrated
  (voice-answer capture + Genie). The other 11 apps keep their local
  copies for now; migration of the rest is a later step.
- Later, in this order: auth & roles, audit trails, analytics,
  subscription & billing (after Stripe onboarding), document processing.
