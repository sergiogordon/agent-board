import { fail, sameOrigin, team } from "@/lib/board";

type Body = { id?: unknown; text?: unknown; set?: unknown; unset?: unknown };

async function read(request: Request): Promise<Body | null> {
  return (await request.json().catch(() => null)) as Body | null;
}

/** Edit a message's text. */
export async function PATCH(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = await read(request);
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (typeof body?.id !== "string" || !text || text.length > 10000) return fail(new Error("A message and new text are required"), 400);
  try {
    return Response.json(await team.edit(body.id, text));
  } catch (error) {
    return fail(error);
  }
}

/** Delete a message. */
export async function DELETE(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = await read(request);
  if (typeof body?.id !== "string") return fail(new Error("A message is required"), 400);
  try {
    return Response.json(await team.delete(body.id));
  } catch (error) {
    return fail(error);
  }
}

/** Set and unset labels: `set` is `{ key: value }`, `unset` is a list of keys. */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = await read(request);
  if (typeof body?.id !== "string") return fail(new Error("A message is required"), 400);
  const set: Record<string, string> = {};
  if (body.set && typeof body.set === "object") for (const [key, value] of Object.entries(body.set)) if (typeof value === "string") set[key] = value;
  const unset = Array.isArray(body.unset) ? body.unset.filter((key): key is string => typeof key === "string") : [];
  try {
    return Response.json(await team.label(body.id, { set, unset }));
  } catch (error) {
    return fail(error);
  }
}
