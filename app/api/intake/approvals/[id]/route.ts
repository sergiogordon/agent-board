import { AGENTS, readEnv } from "@/lib/agents";
import { agentOf, approvable, delegateFor, projectId } from "@/lib/approvals";
import { approvalRequest, approvalState } from "@/lib/approval";
import { fail, team } from "@/lib/board";
import { decide, summary } from "@/lib/decision";
import { boardRepo, inDelegateScope } from "@/lib/delegated-approval";
import { MAX_BODY } from "@/lib/intake";

type Body = { decision?: unknown; thread?: unknown; confirm?: unknown };

async function load(id: string, thread: string | undefined) {
  const { message, replies } = await team.thread(thread ?? id);
  const asked = [message, ...replies].find((each) => each.id === id);
  return { message, asked };
}

/** One request, and where it stands: pending, approved, rejected or expired. `?thread=` is the thread's first message. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = delegateFor(request);
  if ("refused" in auth) return auth.refused;
  try {
    const { id } = await params;
    const { message, asked } = await load(id, new URL(request.url).searchParams.get("thread") ?? undefined);
    const env = readEnv(process.env);
    const key = asked && agentOf(asked, env);
    const wanted = asked && approvalRequest(asked.text);
    if (!asked || !key || !wanted || !inDelegateScope(auth.delegate, wanted, boardRepo(process.env))) return fail(new Error("There's nothing to approve on that message."), 404);
    return Response.json({ ...summary(asked, wanted, AGENTS[key].name, message.id, message.channel), state: approvalState(asked) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}

/** Chief of Staff decides a routine request; production and other repositories stay in manual Review. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = delegateFor(request);
  if ("refused" in auth) return auth.refused;
  const raw = await request.text().catch(() => "");
  if (raw.length > MAX_BODY) return fail(new Error("That is too long."), 413);
  let body: Body | null = null;
  try {
    body = JSON.parse(raw) as Body;
  } catch {}
  if (!body || typeof body !== "object" || (body.decision !== "approve" && body.decision !== "reject")) return fail(new Error('Send {"decision":"approve"} or {"decision":"reject"}.'), 400);
  if (body.confirm !== undefined) return fail(new Error("Production decisions require manual Review."), 403);
  if (body.thread !== undefined && (typeof body.thread !== "string" || !body.thread || body.thread.length > 128)) return fail(new Error("thread must be a message id."), 400);

  try {
    const { id } = await params;
    const env = readEnv(process.env);
    const { message, asked } = await load(id, body.thread as string | undefined);
    // Only an answer that one of this site's own sandbox agents posted can be decided.
    const key = asked && agentOf(asked, env);
    const wanted = asked && approvalRequest(asked.text);
    const own = boardRepo(process.env);
    if (!asked || !key || !wanted || !inDelegateScope(auth.delegate, wanted, own)) return fail(new Error("There's nothing to approve on that message."), 404);
    if (!approvable(key, env)) return fail(new Error(`${AGENTS[key].name} isn't set up for access here.`), 400);
    const outcome = await decide(
      asked,
      body.decision,
      { who: auth.delegate.who, own: { repo: own, project: env.project }, agent: AGENTS[key].name },
      {
        // No tags in these notes: the approved job is started here, not by the board's watcher.
        note: async (noteId, text) => (await team.reply(asked.id, { id: noteId, text })).id,
        label: async (state) => void (await team.label(asked.id, { set: { approval: state } })),
        start: async (grant, noteId) => {
          // Loaded here because the job itself uses the board.
          const { startApproved } = await import("@/lib/agent-start");
          return startApproved({ agent: key, id: noteId, thread: message.id, channel: message.channel, grant }, asked.id);
        },
        projectId,
      },
    );
    return Response.json(outcome.body, { status: outcome.status });
  } catch (error) {
    return fail(error);
  }
}
