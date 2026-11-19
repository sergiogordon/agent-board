import { fail, sameOrigin, team } from "@/lib/board";

export async function GET(request: Request) {
  const channel = new URL(request.url).searchParams.get("channel") ?? undefined;
  try {
    return Response.json({ schedules: await team.schedules(channel ? { channel } : {}) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}

/** Send later: `in` is a duration like `30m`, `2h` or `1d`; `at` is an ISO time. */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = (await request.json().catch(() => null)) as { channel?: unknown; re?: unknown; text?: unknown; in?: unknown; at?: unknown } | null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text || text.length > 10000) return fail(new Error("Message text is required"), 400);
  const timing = typeof body?.at === "string" && !Number.isNaN(Date.parse(body.at)) ? { at: new Date(body.at) } : typeof body?.in === "string" && /^\d+[smhd]$/.test(body.in) ? { in: body.in } : null;
  if (!timing) return fail(new Error("Pick when to send it"), 400);
  try {
    const target = typeof body?.re === "string" ? { re: body.re } : typeof body?.channel === "string" ? body.channel : null;
    if (!target) return fail(new Error("A channel or a thread is required"), 400);
    return Response.json(await team.schedule(target, { text, ...timing }));
  } catch (error) {
    return fail(error);
  }
}

export async function DELETE(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = (await request.json().catch(() => null)) as { id?: unknown } | null;
  if (typeof body?.id !== "string") return fail(new Error("A schedule is required"), 400);
  try {
    return Response.json(await team.cancelSchedule(body.id));
  } catch (error) {
    return fail(error);
  }
}
