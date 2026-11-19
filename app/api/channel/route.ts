import { fail, sameOrigin, team } from "@/lib/board";

/** Lowercase segments joined by `/`: letters, digits, `-` and `_`. */
const PATH = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/;

export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = (await request.json().catch(() => null)) as { path?: unknown; private?: unknown } | null;
  const path = typeof body?.path === "string" ? body.path.trim() : "";
  if (!PATH.test(path) || path.length > 80) return fail(new Error("Use lowercase letters, numbers and dashes, like design-review."), 400);
  try {
    const made = await team.createChannel(path, body?.private === true ? { private: true } : undefined);
    return Response.json({ path: made.channel.path, created: made.created });
  } catch (error) {
    return fail(error);
  }
}
