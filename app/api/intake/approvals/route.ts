import { AGENTS } from "@/lib/agents";
import { approvalLink, pending, refuse } from "@/lib/approvals";
import { fail } from "@/lib/board";
import { summary } from "@/lib/decision";

/**
 * The requests waiting for the owner: agents' answers that ask for approval, not yet decided, under a day old.
 * Same token as `POST /api/intake`. `?channel=name` looks in one channel only. Each has `link`, a fresh one-tap link
 * for the owner to approve it with their passkey, when links are set up; otherwise null.
 */
export async function GET(request: Request) {
  const refused = refuse(request);
  if (refused) return refused;
  try {
    const channel = new URL(request.url).searchParams.get("channel") ?? undefined;
    const found = await pending(channel);
    const approvals = found.map(({ message, request: asked, agent }) => {
      const listed = summary(message, asked, AGENTS[agent].name, message.re ?? message.id, message.channel);
      return { ...listed, link: approvalLink({ id: message.id, thread: listed.thread, plan: asked.plan, expiresAt: listed.expiresAt }) };
    });
    return Response.json({ approvals }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}
