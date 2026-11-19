import { fail, sameOrigin, team } from "@/lib/board";

type Attachment = { id: string; name: string; type: string; size: number };

function attachments(value: unknown): Attachment[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((each): each is Attachment => !!each && typeof each.id === "string" && typeof each.name === "string" && typeof each.type === "string" && typeof each.size === "number")
    .slice(0, 10);
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = (await request.json().catch(() => null)) as { channel?: unknown; re?: unknown; text?: unknown; id?: unknown; attachments?: unknown } | null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  const id = typeof body?.id === "string" ? body.id : undefined;
  const files = attachments(body?.attachments);
  if ((!text && files.length === 0) || text.length > 10000) return fail(new Error("Message text is required"), 400);
  try {
    const input = { text, ...(id ? { id } : {}), ...(files.length ? { attachments: files } : {}) };
    if (typeof body?.re === "string") return Response.json(await team.reply(body.re, input));
    if (typeof body?.channel === "string") return Response.json(await team.post(body.channel, input));
    return fail(new Error("A channel or a thread is required"), 400);
  } catch (error) {
    return fail(error);
  }
}
