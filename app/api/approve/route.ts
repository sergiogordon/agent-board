import { mayAccess } from "@/lib/access";
import { AGENTS, KEYS, label, readEnv } from "@/lib/agents";
import { APPROVAL_HOURS, approvalRequest, checkGrant } from "@/lib/approval";
import { fail, sameOrigin, team } from "@/lib/board";

type Body = { id?: unknown; thread?: unknown; plan?: unknown; level?: unknown; repo?: unknown; project?: unknown; confirm?: unknown };

/** The id of a Vercel project given by name or id, as the agents' token sees it. */
async function projectId(project: string): Promise<string | null> {
  const token = process.env.AGENT_VERCEL_TOKEN?.replace(/\s+/g, "");
  if (!token) return null;
  const response = await fetch(`https://api.vercel.com/v9/projects/${encodeURIComponent(project)}`, { headers: { authorization: `Bearer ${token}` } });
  return response.ok ? ((await response.json()).id ?? null) : null;
}

/**
 * The owner approving what an agent asked for. This route is the only thing that grants write access: it takes the
 * request from the agent's own message, and starts one job that carries the grant.
 */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = (await request.json().catch(() => null)) as Body | null;
  if (typeof body?.id !== "string" || typeof body.thread !== "string") return fail(new Error("A request to approve is required"), 400);
  try {
    const env = readEnv(process.env);
    const { message, replies } = await team.thread(body.thread);
    const asked = [message, ...replies].find((each) => each.id === body.id);
    // Only an answer that one of this site's own sandbox agents posted can be approved.
    const key = asked && KEYS.find((each) => asked.by.actor === `vercel:project:${env.project}:${env.environment}+${AGENTS[each].profile}` && asked.labels?.[label(AGENTS[each])] === "result");
    const wanted = asked && approvalRequest(asked.text);
    if (!asked || !key || !wanted) return fail(new Error("There's nothing to approve on that message."), 400);
    if (wanted.plan !== body.plan) return fail(new Error("The request changed since you read it. Review it again."), 409);
    if (Date.now() - Date.parse(asked.createdAt) > APPROVAL_HOURS * 3_600_000) return fail(new Error("That request is more than a day old. Ask the agent again."), 400);
    if (!env.on.includes(key) || !mayAccess(key, process.env)) return fail(new Error(`${AGENTS[key].name} isn't set up for access here.`), 400);

    const owner = process.env.VERCEL_GIT_REPO_OWNER;
    const slug = process.env.VERCEL_GIT_REPO_SLUG;
    if (!owner || !slug) return fail(new Error("The site can't tell which repository is its own, so it won't grant write access."), 500);
    const checked = checkGrant({ level: body.level, plan: wanted.plan, repo: body.repo, project: body.project, confirm: body.confirm }, { repo: `${owner}/${slug}`, project: env.project });
    if ("problem" in checked) return fail(new Error(checked.problem), 400);
    const { grant } = checked;
    if (grant.repo && !process.env.AGENT_GITHUB_CONNECTOR) return fail(new Error("GitHub isn't connected yet."), 400);
    if (grant.project) {
      const id = await projectId(grant.project);
      if (!id) return fail(new Error("The agents' Vercel token can't find that project."), 400);
      if (id === env.project) return fail(new Error("Agents can't be given write access to this board's own project."), 400);
    }

    const where = [grant.repo && `repository ${grant.repo}`, grant.project && `Vercel project ${grant.project}`].filter(Boolean).join(" and ");
    // No tags in this note: the approved job is started here, not by the board's watcher.
    const posted = await team.reply(asked.id, {
      id: `approval-${asked.id}`,
      text: `Approved **${grant.level}** access for ${AGENTS[key].name}, for one job, on ${where}:\n\n> ${grant.plan.replace(/@/g, "(at)")}`,
    });
    // Loaded here because the job itself uses the board.
    const { startApproved } = await import("@/lib/agent-start");
    const started = await startApproved({ agent: key, id: posted.id, thread: message.id, channel: message.channel, grant }, asked.id);
    if (!started) return fail(new Error("That request was already approved."), 409);
    await team.label(asked.id, { set: { approval: "given" } });
    return Response.json({ ok: true });
  } catch (error) {
    return fail(error);
  }
}
