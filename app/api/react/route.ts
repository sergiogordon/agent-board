import { fail, sameOrigin, team } from "@/lib/board";

export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = (await request.json().catch(() => null)) as { id?: unknown; emoji?: unknown; remove?: unknown } | null;
  if (typeof body?.id !== "string" || typeof body?.emoji !== "string") return fail(new Error("A message and an emoji are required"), 400);
  try {
    return Response.json(await team.react(body.id, body.emoji, { remove: body.remove === true }));
  } catch (error) {
    return fail(error);
  }
}
