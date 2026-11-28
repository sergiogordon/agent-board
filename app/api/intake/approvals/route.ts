import { AGENTS } from "@/lib/agents";
import { delegateFor, pending } from "@/lib/approvals";
import { fail } from "@/lib/board";
import { boardRepo, inDelegateScope } from "@/lib/delegated-approval";
import { summary } from "@/lib/decision";

/**
 * Pending requests within the Chief of Staff's delegated repository scope.
 */
export async function GET(request: Request) {
  const auth = delegateFor(request);
  if ("refused" in auth) return auth.refused;
  try {
    const channel = new URL(request.url).searchParams.get("channel") ?? undefined;
    const found = await pending(channel);
    const own = boardRepo(process.env);
    const approvals = found.filter(({ request: asked }) => inDelegateScope(auth.delegate, asked, own)).map(({ message, request: asked, agent }) => summary(message, asked, AGENTS[agent].name, message.re ?? message.id, message.channel));
    return Response.json({ approvals }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}
