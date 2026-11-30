import { mayAccess } from "@/lib/access";
import { AGENTS, KEYS, label, readEnv } from "@/lib/agents";
import { APPROVAL_HOURS, approvalRequest, bindGrant, type BranchOp, checkGrant } from "@/lib/approval";
import { readAssertion, reviewPurpose, type Scope } from "@/lib/approval-link";
import { checkPasskey, lookup, passkeyRequest, passkeyRequired, readGithub } from "@/lib/approvals";
import { fail, sameOrigin, team } from "@/lib/board";
import { scopeGrant, STANDING_LABEL, standingFor, standingLabel, standingText } from "@/lib/standing";

type Body = { id?: unknown; thread?: unknown; plan?: unknown; level?: unknown; repo?: unknown; project?: unknown; branch?: unknown; op?: unknown; confirm?: unknown; passkey?: unknown };

/** What the owner chose in the Review form, as the passkey signs it. Whitespace is trimmed as the grant trims it. */
function choiceOf(input: { plan?: unknown; level?: unknown; repo?: unknown; project?: unknown; branch?: unknown; op?: unknown }): Scope | null {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  if (typeof input.plan !== "string") return null;
  const level = input.level === "production" ? "production" : input.level === "changes" ? "changes" : null;
  return level ? { plan: input.plan, level, repo: text(input.repo), project: text(input.project), ...(text(input.branch) ? { branch: text(input.branch) } : {}), ...(text(input.branch) && text(input.op) ? { op: text(input.op) as BranchOp } : {}) } : null;
}

/**
 * What the Review button needs before approving: `{ passkey: null }` when no passkey is set up, otherwise the challenge
 * for the owner's passkey to sign: `?id=` the agent's answer, and `plan`, `level`, `repo`, `project` and `branch` as chosen.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const choice = choiceOf(Object.fromEntries(url.searchParams));
  if (!id || !choice) return fail(new Error("A request to approve is required"), 400);
  if (url.searchParams.get("preview")) {
    // What approving this choice would also cover: the same check the POST below makes, so the form only promises what is recorded.
    const asked = approvalRequest(`APPROVAL NEEDED: ${choice.repo ? `repo=${choice.repo} ` : ""}${choice.branch ? `branch=${choice.branch} ` : ""}${choice.op ? `op=${choice.op} ` : ""}— ${choice.plan}`);
    const named = asked && choice.level === "changes" && !choice.project && asked.repo ? await lookup.repo(asked.repo).catch(() => null) : null;
    const stands = named && asked && (await standingFor({ level: "changes", plan: asked.plan, repo: named.name, repoId: named.id }, asked, "this agent", lookup, (path) => readGithub(asked.repo, path), Date.now(), passkeyRequired()));
    return Response.json({ standing: stands ? { branch: stands.branch } : null }, { headers: { "cache-control": "no-store" } });
  }
  if (!passkeyRequired()) return Response.json({ passkey: null });
  const asking = passkeyRequest(reviewPurpose(id, choice));
  if (!asking) return fail(new Error("Approvals need your passkey, but it isn't fully set up here: set APPROVAL_LINK_SECRET and APPROVAL_PASSKEY."), 500);
  return Response.json({ passkey: asking }, { headers: { "cache-control": "no-store" } });
}

/**
 * The owner approving what an agent asked for, with the Review button. It takes the request from the agent's own
 * message, and starts one job that carries the grant. Once `APPROVAL_PASSKEY` is set it also needs the owner's
 * passkey: reaching the site isn't enough, because the protection bypass secret that outside bots hold reaches it too.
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
    if (asked.labels?.approval === "rejected") return fail(new Error("That request was rejected."), 409);
    if (wanted.plan !== body.plan || (wanted.branch ?? "") !== (typeof body.branch === "string" ? body.branch : "") || (wanted.op ?? "") !== (typeof body.op === "string" ? body.op : "")) return fail(new Error("The request changed since you read it. Review it again."), 409);
    if (Date.now() - Date.parse(asked.createdAt) > APPROVAL_HOURS * 3_600_000) return fail(new Error("That request is more than a day old. Ask the agent again."), 400);
    if (!env.on.includes(key) || !mayAccess(key, process.env)) return fail(new Error(`${AGENTS[key].name} isn't set up for access here.`), 400);
    if (passkeyRequired()) {
      // The signature covers what the owner chose, so a changed repository, project or level needs a new one.
      const choice = choiceOf(body);
      const problem = choice ? checkPasskey(readAssertion(body.passkey), reviewPurpose(asked.id, choice)) : "Choose changes or production.";
      if (problem) return fail(new Error(problem), 403);
    }

    const owner = process.env.VERCEL_GIT_REPO_OWNER;
    const slug = process.env.VERCEL_GIT_REPO_SLUG;
    if (!owner || !slug) return fail(new Error("The site can't tell which repository is its own, so it won't grant write access."), 500);
    const checked = checkGrant({ level: body.level, plan: wanted.plan, repo: body.repo, project: body.project, confirm: body.confirm }, { repo: `${owner}/${slug}`, project: env.project });
    if ("problem" in checked) return fail(new Error(checked.problem), 400);
    const bound = await bindGrant(checked.grant, { repo: `${owner}/${slug}`, project: env.project, repoId: process.env.VERCEL_GIT_REPO_ID }, lookup);
    if ("problem" in bound) return fail(new Error(bound.problem), 400);
    // A request naming a branch and an operation is held to that, whatever the repository-wide grant would allow.
    const grant = await scopeGrant(bound.grant, wanted, lookup);

    const where = [grant.repo && `repository ${grant.repo}`, grant.project && `Vercel project ${grant.project}`].filter(Boolean).join(" and ");
    // A fast-forward push to one feature branch also stands for later ones (see lib/standing.ts), but only with a verified passkey: `passkeyRequired()` is true here only because the signature was checked above.
    const standing = await standingFor(grant, wanted, AGENTS[key].name, lookup, (path) => readGithub(wanted.repo, path), Date.now(), passkeyRequired());
    // No tags in this note: the approved job is started here, not by the board's watcher.
    const posted = await team.reply(asked.id, {
      id: `approval-${asked.id}`,
      text: `Approved **${grant.level}** access for ${AGENTS[key].name}, for one job, on ${where}${grant.branch ? `, limited to ${grant.op === "fast-forward" ? "fast-forwarding" : grant.op === "create" ? "creating and pushing to" : "replacing"} branch \`${grant.branch}\`` : ""}:\n\n> ${grant.plan.replace(/@/g, "(at)")}${standing ? `\n\n${standingText(standing)}` : ""}`,
      ...(standing ? { labels: { [STANDING_LABEL]: standingLabel(standing) } } : {}),
    });
    // Loaded here because the job itself uses the board.
    const { startApproved } = await import("@/lib/agent-start");
    const started = await startApproved({ agent: key, id: posted.id, thread: message.id, channel: message.channel, grant }, asked.id);
    if (!started) return fail(new Error("That request was already approved."), 409);
    await team.label(asked.id, { set: { approval: "given" } });
    return Response.json({ ok: true, standing: standing ? { branch: standing.branch, until: new Date(standing.until).toISOString() } : null });
  } catch (error) {
    return fail(error);
  }
}
