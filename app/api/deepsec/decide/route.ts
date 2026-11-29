import { AGENTS, readEnv } from "@/lib/agents";
import { readAssertion } from "@/lib/approval-link";
import { checkPasskey, passkeyRequest, passkeyRequired } from "@/lib/approvals";
import { fail, hub, sameOrigin, team } from "@/lib/board";
import { DEEPSEC_CHANNEL, fixAsk, fixId, passkeyMissing, purposeFor, rowOf, STATE_LABEL, TASK_LABEL } from "@/lib/deepsec";
import { INTAKE_LABEL, intakeProfile } from "@/lib/intake";
import { postIntake, TASK_DEADLINE_MS } from "@/lib/tasks";

/** The finding a request names: a root message in #deepsec that reads as a finding. */
async function load(id: unknown) {
  if (typeof id !== "string" || !id.startsWith("deepsec-") || id.length > 64) return null;
  const { message } = await team.thread(id).catch(() => ({ message: null }));
  if (!message || message.channel !== DEEPSEC_CHANNEL || message.re) return null;
  return rowOf(message);
}

/**
 * What Approve fix needs first: `{ passkey: null }` when no passkey is set up, otherwise the challenge for the owner's
 * passkey to sign. It covers this finding's content, so a finding that changed after you read it needs a new signature.
 */
export async function GET(request: Request) {
  try {
    const row = await load(new URL(request.url).searchParams.get("id"));
    if (!row) return fail(new Error("There's no such finding."), 404);
    const missing = passkeyMissing(passkeyRequired());
    if (missing) return fail(new Error(missing), 503);
    const asking = passkeyRequest(purposeFor("approve", row.id, row.hash));
    if (!asking) return fail(new Error("Approvals need your passkey, but it isn't fully set up here: set APPROVAL_LINK_SECRET and APPROVAL_PASSKEY."), 500);
    return Response.json({ passkey: asking }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}

type Body = { id?: unknown; decision?: unknown; hash?: unknown; passkey?: unknown };

/**
 * The owner's decision on one finding. `approve` makes a board task for a fix and starts Claude on it (the same task
 * path intake uses), and needs the owner's passkey and refuses outright when none is set up; the fix job itself
 * still has no write access. `dismiss` hides it, and a later scan of it doesn't bring it back. `reopen` undoes a dismiss.
 */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = (await request.json().catch(() => null)) as Body | null;
  if (!body || !["approve", "dismiss", "reopen"].includes(body.decision as string)) return fail(new Error("Approve, dismiss or reopen."), 400);
  try {
    const row = await load(body.id);
    if (!row) return fail(new Error("There's no such finding."), 404);

    if (body.decision === "dismiss" || body.decision === "reopen") {
      if (row.state === "approved") return fail(new Error("A fix was already approved for this."), 409);
      await team.label(row.id, { set: { [STATE_LABEL]: body.decision === "dismiss" ? "dismissed" : "open" } });
      return Response.json({ ok: true, state: body.decision === "dismiss" ? "dismissed" : "open" });
    }

    if (row.state === "approved") return Response.json({ ok: true, state: "approved", already: true, task: row.task });
    if (row.state === "dismissed") return fail(new Error("That was dismissed. Reopen it first."), 409);
    // What the owner read must be what is approved.
    if (body.hash !== row.hash) return fail(new Error("The finding changed since you read it. Review it again."), 409);
    const missing = passkeyMissing(passkeyRequired());
    if (missing) return fail(new Error(missing), 503);
    const problem = checkPasskey(readAssertion(body.passkey), purposeFor("approve", row.id, row.hash));
    if (problem) return fail(new Error(problem), 403);
    const env = readEnv(process.env);
    if (!env.on.includes("claude")) return fail(new Error(`${AGENTS.claude.name} isn't switched on here.`), 409);

    const agentActor = `vercel:project:${env.project}:${env.environment}+${AGENTS.claude.profile}`;
    // Posted as the intake profile, as an intake job is, so the job claims this task and settles it when it ends. The id
    // is fixed, so a double click or a retry starts one job.
    const profile = intakeProfile(process.env.INTAKE_PROFILE, process.env.BOARD_PROFILE ?? "serg");
    if (!profile) return fail(new Error("Intake isn't set up here, so a fix task can't be made."), 503);
    const input = { id: fixId(row.id.slice("deepsec-".length)), text: fixAsk(row, agentActor), labels: { [INTAKE_LABEL]: profile } };
    const { posted } = await postIntake(hub.as(profile), { channel: "inbox" }, input, TASK_DEADLINE_MS);
    const task = posted.re ?? posted.id;
    await team.label(row.id, { set: { [STATE_LABEL]: "approved", [TASK_LABEL]: task } });
    await team.reply(row.id, { id: `${row.id}-approved`, text: `Fix approved. Task thread: ${task} in #${posted.channel}.` });
    return Response.json({ ok: true, state: "approved", task, channel: posted.channel });
  } catch (error) {
    return fail(error);
  }
}
