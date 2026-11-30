import { AGENTS, readEnv } from "@/lib/agents";
import { approvalRequest, approvalState, defaultLevel, expiresAt, STANDING_DAYS, targetOf } from "@/lib/approval";
import { linkSetup, readAssertion, readLink, scopeHash } from "@/lib/approval-link";
import { agentOf, approvable, boardStore, checkPasskey, loadAsked, lookup, readGithub, ownerName, ownTargets, passkeyRequest } from "@/lib/approvals";
import { scopeGrant, standingFor } from "@/lib/standing";
import { fail } from "@/lib/board";
import { type Decision, decide } from "@/lib/decision";

type Body = { token?: unknown; decision?: unknown; confirm?: unknown; passkey?: unknown };

const noStore = { "cache-control": "no-store" };

/** The request a link names, checked: signed here, not expired, an agent's own answer, and what it grants unchanged. */
async function open(token: unknown) {
  const setup = linkSetup(process.env);
  if (!setup) return { problem: "Approval links aren't set up here.", status: 503 } as const;
  const read = readLink(token, setup.secret);
  if ("problem" in read) return { problem: read.problem === "expired" ? "This link has expired. Ask Chief Of Staff for a fresh one." : "This link isn't valid.", status: read.problem === "expired" ? 410 : 400 } as const;
  const env = readEnv(process.env);
  const { message, asked } = await loadAsked(read.link.id, read.link.thread);
  const key = asked && agentOf(asked, env);
  const request = asked && approvalRequest(asked.text);
  if (!asked || !key || !request) return { problem: "There's nothing to approve on that message.", status: 404 } as const;
  // The repository and project aren't part of the plan's text, so the whole scope is compared.
  if (scopeHash(request) !== read.link.scope) return { problem: "The request changed since this link was made. Ask for a fresh one.", status: 409 } as const;
  if (!approvable(key, env)) return { problem: `${AGENTS[key].name} isn't set up for access here.`, status: 400 } as const;
  return { token: token as string, env, message, asked, key, request } as const;
}

/** What the link's page shows: the request, where it stands, and what the passkey must sign. */
export async function GET(request: Request) {
  try {
    const found = await open(new URL(request.url).searchParams.get("token"));
    if ("problem" in found) return Response.json({ error: found.problem }, { status: found.status, headers: noStore });
    const { asked, key, request: wanted, message } = found;
    // What the one tap also covers, only if approving would really record it (a feature branch, not the default branch).
    const named = wanted.branch && wanted.repo && !wanted.project ? await lookup.repo(wanted.repo).catch(() => null) : null;
    const stands = named && (await standingFor({ level: "changes", plan: wanted.plan, repo: named.name, repoId: named.id }, wanted, AGENTS[key].name, lookup, (path) => readGithub(wanted.repo, path), Date.now(), true));
    const scoped = named && defaultLevel(wanted) === "changes" ? await scopeGrant({ level: "changes", plan: wanted.plan, repo: named.name, repoId: named.id }, wanted, lookup) : null;
    return Response.json(
      {
        agent: AGENTS[key].name,
        channel: message.channel,
        plan: wanted.plan,
        target: targetOf(wanted),
        level: defaultLevel(wanted),
        limited: scoped?.branch ? { branch: scoped.branch, op: scoped.op } : null,
        standing: stands ? { branch: stands.branch, days: STANDING_DAYS } : null,
        expiresAt: expiresAt(asked.createdAt),
        state: approvalState(asked),
        passkey: passkeyRequest(`link:${found.token}`),
      },
      { headers: noStore },
    );
  } catch (error) {
    return fail(error);
  }
}

/**
 * The owner's decision from the link's page. Approving needs their passkey's signature over this link; rejecting
 * doesn't. Body: `{ "token": "...", "decision": "approve" | "reject", "passkey": {...}, "confirm": "prod" }`.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as Body | null;
  if (!body || (body.decision !== "approve" && body.decision !== "reject")) return fail(new Error("Approve or reject."), 400);
  try {
    const found = await open(body.token);
    if ("problem" in found) return fail(new Error(found.problem), found.status);
    const { env, message, asked, key } = found;
    const own = ownTargets(env);
    if (!own) return fail(new Error("The site can't tell which repository is its own, so it won't grant write access."), 500);
    if (body.decision === "approve") {
      const problem = checkPasskey(readAssertion(body.passkey), `link:${found.token}`);
      if (problem) return fail(new Error(problem), 403);
    }
    const via = body.decision === "approve" ? "approval link, with passkey" : "approval link";
    const outcome = await decide(asked, body.decision as Decision, { confirm: body.confirm, who: { by: ownerName(), via }, own, agent: AGENTS[key].name, passkey: body.decision === "approve" }, boardStore(asked, message, key));
    return Response.json(outcome.body, { status: outcome.status });
  } catch (error) {
    return fail(error);
  }
}
