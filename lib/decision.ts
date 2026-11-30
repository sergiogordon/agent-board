/**
 * Deciding an agent's approval request from outside the board, such as from the owner's Chief Of Staff chat once
 * they've said yes there. Dependency-free: the route supplies the board and the job start as `Store`, so the rules
 * run in plain Node under test.
 *
 * Only what the agent asked for can be approved: the repository and project come from its own `APPROVAL NEEDED`
 * line, never from the caller. A request that names a Vercel project is production-level and needs `confirm: "prod"`.
 */
import { type ApprovalRequest, approvalRequest, approvalState, bindGrant, checkGrant, defaultLevel, expiresAt, type Grant, type Lookup, targetOf } from "./approval.ts";
import { untag } from "./intake.ts";
import { type Read, scopeGrant, STANDING_LABEL, standingFor, standingLabel, standingText } from "./standing.ts";

export type Decision = "approve" | "reject";

/** The message the agent asked on. */
export type Asked = { id: string; text: string; createdAt: string; labels?: Record<string, string> };

/** What a decision does to the board and the job. `note` posts in the thread without tagging anyone. */
export type Store = {
  /** `labels` are set on the note when it is first posted. */
  note(id: string, text: string, labels?: Record<string, string>): Promise<string>;
  label(state: "given" | "rejected"): Promise<void>;
  /** Starts the one job the grant allows: the same continuation the Review button starts. False if already started. */
  start(grant: Grant, noteId: string): Promise<boolean>;
  /** Looks up the repository and Vercel project by name, for the ids a grant is held to. */
  lookup: Lookup;
  /** A read of GitHub for the request's repository, for the state of the branch a standing approval would cover. */
  read: Read;
};

export type Who = { by: string; via: string };

export type Outcome = { status: number; body: Record<string, unknown> };

const say = (status: number, body: Record<string, unknown>): Outcome => ({ status, body });
const problem = (status: number, error: string): Outcome => say(status, { error });

/** `via` as written in the thread: a short label, or the default. Never text that could tag someone or break the note. */
export function readVia(value: unknown, fallback = "Chief Of Staff chat"): string {
  if (typeof value !== "string") return fallback;
  const via = value.replace(/[^\w .,:/'-]/g, "").trim();
  return via && via.length <= 60 ? via : fallback;
}

/** The line the thread records: who decided, through what, and when. */
export function decisionNote(decision: Decision, who: Who, now: Date): string {
  return `${decision === "approve" ? "Approved" : "Rejected"} by ${untag(who.by)} via ${untag(who.via)} at ${now.toISOString()}.`;
}

/** One request in a listing. */
export function summary(asked: Asked, request: ApprovalRequest, agent: string, thread: string, channel: string) {
  return { id: asked.id, agent, thread, channel, plan: request.plan, repo: request.repo, project: request.project, level: defaultLevel(request), target: targetOf(request), askedAt: asked.createdAt, expiresAt: expiresAt(asked.createdAt) };
}

/**
 * Applies a decision to a request the caller already checked is an agent's own answer. Safe to repeat: deciding a
 * request the same way twice answers 200 with `already: true`; deciding it the other way, or after it expired, is refused.
 */
export async function decide(
  asked: Asked,
  decision: Decision,
  input: { confirm?: unknown; who: Who; own: { repo: string; project: string; repoId?: string }; agent: string; now?: Date; passkey?: boolean },
  store: Store,
): Promise<Outcome> {
  const now = input.now ?? new Date();
  const state = approvalState(asked, now.getTime());
  const request = approvalRequest(asked.text);
  if (state === "none" || !request) return problem(404, "There's nothing to approve on that message.");

  const wanted = decision === "approve" ? "approved" : "rejected";
  if (state === wanted) return say(200, { ok: true, state, already: true });
  if (state === "approved" || state === "rejected") return problem(409, `That request was already ${state}.`);
  if (state === "expired") return problem(410, "That request is more than a day old. Ask the agent again.");

  const by = input.who.by;
  const stamp = decisionNote(decision, input.who, now);

  if (decision === "reject") {
    await store.note(`rejection-${asked.id}`, `Rejected the request from ${untag(input.agent)}; no access was given.\n\n> ${untag(request.plan)}\n\n${stamp}`);
    await store.label("rejected");
    return say(200, { ok: true, state: "rejected", already: false });
  }

  const level = defaultLevel(request);
  const checked = checkGrant({ level, plan: request.plan, repo: request.repo, project: request.project, confirm: input.confirm }, input.own);
  if ("problem" in checked) return problem(400, checked.problem.startsWith("Type") ? 'This request can change the live site. Send confirm: "prod" only if the owner approved production.' : checked.problem);
  const bound = await bindGrant(checked.grant, input.own, store.lookup);
  if ("problem" in bound) return problem(400, bound.problem);
  // A request naming a branch and an operation is held to that, whatever the repository-wide grant would allow.
  const grant = await scopeGrant(bound.grant, request, store.lookup);
  const where = [grant.repo && `repository ${grant.repo}`, grant.project && `Vercel project ${grant.project}`].filter(Boolean).join(" and ");
  // A push to one feature branch also stands for later fast-forward pushes to it; the note records that (see standing.ts).
  // Only a verified passkey can make one: `passkey` is true only after the route checked the owner's signature.
  const standing = await standingFor(grant, request, input.agent, store.lookup, store.read, now.getTime(), input.passkey === true);
  const note = `Approved **${grant.level}** access for ${untag(input.agent)}, for one job, on ${where}${grant.branch ? `, limited to ${grant.op === "fast-forward" ? "fast-forwarding" : grant.op === "create" ? "creating and pushing to" : "replacing"} branch \`${grant.branch}\`` : ""}:\n\n> ${untag(grant.plan)}${standing ? `\n\n${untag(standingText(standing))}` : ""}\n\n${stamp}`;
  // The note is posted under a fixed id, so a retry after a failure part-way posts it once.
  const noteId = await store.note(`approval-${asked.id}`, note, standing ? { [STANDING_LABEL]: standingLabel(standing) } : undefined);
  const started = await store.start(grant, noteId);
  await store.label("given");
  return say(200, { ok: true, state: "approved", already: !started, level: grant.level, target: where, by, standing: standing ? { branch: standing.branch, until: new Date(standing.until).toISOString() } : null });
}
