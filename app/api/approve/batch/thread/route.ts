import { fail, team } from "@/lib/board";

/** A thread by its root's id, whole: the Approvals page opens it from here because the chat pane's channel feed is capped. */
export async function GET(request: Request) {
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!id || id.length > 128) return fail(new Error("Name a thread."), 400);
  try {
    const { message, replies } = await team.thread(id);
    return Response.json({ message, replies }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}
