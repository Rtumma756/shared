/**
 * Shared Live-token client — mints a short-lived ephemeral token from
 * the app's own token route. The API key never reaches the browser:
 * the route (which lives in the app, keyed by the app's Vercel env)
 * returns a token only.
 */
import type { LiveFetchTokenResult } from "./live";

/** Mint a Live token from the app's token route (POST). Maps the
 * route's status to the engine's machine-readable failure kinds:
 * 503 → no-key, 429 → rate-limited, anything else → unavailable. */
export async function fetchLiveToken(
  route = "/api/live-token",
): Promise<LiveFetchTokenResult> {
  try {
    const res = await fetch(route, { method: "POST" });
    if (!res.ok) {
      if (res.status === 503) return { error: "no-key" };
      if (res.status === 429) return { error: "rate-limited" };
      return { error: "unavailable" };
    }
    const data = (await res.json()) as { token?: unknown };
    if (typeof data?.token !== "string" || !data.token) return { error: "unavailable" };
    return { token: data.token };
  } catch {
    return { error: "unavailable" };
  }
}

/** Lightweight configured check (GET, mints no token): true when the
 * app's Live route reports a server key is present. Used so the
 * free-tier note can show even before mic permission is granted. */
export async function checkLiveConfigured(
  route = "/api/live-token",
): Promise<boolean> {
  try {
    const res = await fetch(route, { method: "GET" });
    if (!res.ok) return false;
    const data = (await res.json()) as { configured?: unknown };
    return data?.configured === true;
  } catch {
    return false;
  }
}
