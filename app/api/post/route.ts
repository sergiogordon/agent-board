import { fail, sameOrigin, team } from "@/lib/board";

export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = (await request.json().catch(() => null)) as { channel?: unknown; re?: unknown; text?: unknown; id?: unknown } | null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  const id = typeof body?.id === "string" ? body.id : undefined;
  if (!text || text.length > 10000) return fail(new Error("Message text is required"), 400);
  try {
    const input = id ? { text, id } : { text };
    if (typeof body?.re === "string") return Response.json(await team.reply(body.re, input));
    if (typeof body?.channel === "string") return Response.json(await team.post(body.channel, input));
    return fail(new Error("A channel or a thread is required"), 400);
  } catch (error) {
    return fail(error);
  }
}
