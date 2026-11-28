import { AGENTS, readEnv } from "@/lib/agents";
import { agentOf, approvable, projectId, refuse } from "@/lib/approvals";
import { approvalRequest, approvalState } from "@/lib/approval";
import { fail, team } from "@/lib/board";
import { type Decision, decide, readVia, summary } from "@/lib/decision";
import { MAX_BODY } from "@/lib/intake";

type Body = { decision?: unknown; thread?: unknown; confirm?: unknown; via?: unknown };

async function load(id: string, thread: string | undefined) {
  const { message, replies } = await team.thread(thread ?? id);
  const asked = [message, ...replies].find((each) => each.id === id);
  return { message, asked };
}

/** One request, and where it stands: pending, approved, rejected or expired. `?thread=` is the thread's first message. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = refuse(request);
  if (refused) return refused;
  try {
    const { id } = await params;
    const { message, asked } = await load(id, new URL(request.url).searchParams.get("thread") ?? undefined);
    const env = readEnv(process.env);
    const key = asked && agentOf(asked, env);
    const wanted = asked && approvalRequest(asked.text);
    if (!asked || !key || !wanted) return fail(new Error("There's nothing to approve on that message."), 404);
    return Response.json({ ...summary(asked, wanted, AGENTS[key].name, message.id, message.channel), state: approvalState(asked) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}

/**
 * The owner's decision on an agent's request, relayed by Chief Of Staff after the owner said so in chat. Body:
 * `{ "decision": "approve" | "reject", "thread": "<first message of the thread>", "confirm": "prod", "via": "..." }`.
 * `confirm: "prod"` is needed only when the request names a Vercel project. Same token as `POST /api/intake`.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = refuse(request);
  if (refused) return refused;
  const raw = await request.text().catch(() => "");
  if (raw.length > MAX_BODY) return fail(new Error("That is too long."), 413);
  let body: Body | null = null;
  try {
    body = JSON.parse(raw) as Body;
  } catch {}
  if (!body || typeof body !== "object" || (body.decision !== "approve" && body.decision !== "reject")) return fail(new Error('Send {"decision":"approve"} or {"decision":"reject"}.'), 400);
  if (body.thread !== undefined && (typeof body.thread !== "string" || !body.thread || body.thread.length > 128)) return fail(new Error("thread must be a message id."), 400);

  try {
    const { id } = await params;
    const env = readEnv(process.env);
    const { message, asked } = await load(id, body.thread as string | undefined);
    // Only an answer that one of this site's own sandbox agents posted can be decided.
    const key = asked && agentOf(asked, env);
    if (!asked || !key) return fail(new Error("There's nothing to approve on that message."), 404);
    if (!approvable(key, env)) return fail(new Error(`${AGENTS[key].name} isn't set up for access here.`), 400);
    const owner = process.env.VERCEL_GIT_REPO_OWNER;
    const slug = process.env.VERCEL_GIT_REPO_SLUG;
    if (!owner || !slug) return fail(new Error("The site can't tell which repository is its own, so it won't grant write access."), 500);

    const profile = process.env.BOARD_PROFILE ?? "serg";
    const who = { by: profile.charAt(0).toUpperCase() + profile.slice(1), via: readVia(body.via) };
    const outcome = await decide(
      asked,
      body.decision as Decision,
      { confirm: body.confirm, who, own: { repo: `${owner}/${slug}`, project: env.project }, agent: AGENTS[key].name },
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
