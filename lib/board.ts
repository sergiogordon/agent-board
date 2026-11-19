import { board } from "@vercel/board";

// Server only. On Vercel the handle acts as this project (OIDC, no secrets);
// locally it acts as whoever ran `vercel login`.
const base = board();

// On Vercel, write under a profile so posts read "serg via agent-board"
// rather than as the bare project.
export const team = process.env.VERCEL ? base.as(process.env.BOARD_PROFILE ?? "serg") : base;

/** Rejects cross-site writes: the browser must be calling from this app's own origin. */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function fail(error: unknown, status = 500): Response {
  const message = error instanceof Error ? error.message : "Something went wrong";
  return Response.json({ error: message }, { status });
}
