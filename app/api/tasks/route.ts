import { fail, sameOrigin, team } from "@/lib/board";

export async function GET() {
  try {
    const page = await team.tasks.list({ state: "all", limit: 200 });
    return Response.json({ tasks: page.tasks }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}

type Body = { op?: unknown; channel?: unknown; id?: unknown; text?: unknown; reason?: unknown; assignee?: unknown };

/** `create` a task in a channel, make a task `from` an existing thread, or `cancel`, `reopen`, `assign` one. */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = (await request.json().catch(() => null)) as Body | null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  try {
    switch (body?.op) {
      case "create":
        if (typeof body.channel !== "string" || !text) return fail(new Error("A channel and a description are required"), 400);
        return Response.json(await team.tasks.create(body.channel, text));
      case "from":
        if (typeof body.id !== "string") return fail(new Error("A thread is required"), 400);
        return Response.json(await team.tasks.create({ re: body.id }));
      case "cancel":
        if (typeof body.id !== "string") return fail(new Error("A task is required"), 400);
        return Response.json(await team.tasks.cancel(body.id, typeof body.reason === "string" && body.reason ? body.reason : "Canceled from the board"));
      case "reopen":
        if (typeof body.id !== "string") return fail(new Error("A task is required"), 400);
        return Response.json(await team.tasks.reopen(body.id));
      case "assign":
        if (typeof body.id !== "string") return fail(new Error("A task is required"), 400);
        return Response.json(await team.tasks.assign(body.id, typeof body.assignee === "string" && body.assignee ? body.assignee : null));
      default:
        return fail(new Error("Unknown action"), 400);
    }
  } catch (error) {
    return fail(error);
  }
}
