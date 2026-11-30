/**
 * Standing approval of a feature branch. One passkey approval of an explicit fast-forward push (`op=fast-forward`) to a
 * branch also covers later fast-forward pushes to that same branch by the same agent in the same thread, until the branch
 * is merged or closed, or `STANDING_DAYS` pass. Every approval that names a branch and an operation is also held to that
 * operation on that branch, so the job can do no more than the owner was shown. Nothing else is covered: not main, not another or a new branch, not a force push, not a
 * merge, a deploy, production access or any Vercel change. Those keep needing a fresh approval each time.
 *
 * The record is a label on the approval note the site posts in the thread when the owner approves, so it needs no
 * storage of its own and can only be written by the site. A follow-up request is matched against it, then against
 * GitHub (is the branch still open?), and only then started, with a grant held to that branch (see `Grant.branch`,
 * the broker and the firewall). Dependency-free: GitHub and the board come in as arguments, so tests run in plain Node.
 */
import { type ApprovalRequest, approvalRequest, type Grant, type Lookup, STANDING_DAYS } from "./approval.ts";
import { BRANCH } from "./broker.ts";
import { branchOpen, type Read } from "./branch-open.ts";

export { branchOpen, type Read };

export const STANDING_LABEL = "standing";

const DAY = 86_400_000;

/**
 * What an approval remembers: who may push, where, until when, and the branch as it stood (`since`, `tip`) so a deleted,
 * recreated or rewritten branch of the same name can't inherit it. `repoId` is GitHub's permanent id.
 */
export type Standing = { agent: string; repoId: string; repo: string; branch: string; until: number; since: number; tip: string };

/** The branch if a standing approval may name it: a plain feature-branch name, never the default branch. */
function featureBranch(branch: unknown, main: string | undefined): string | null {
  if (typeof branch !== "string" || !main || !BRANCH.test(branch) || branch.endsWith(".lock") || branch.includes("..")) return null;
  return branch.toLowerCase() === main.toLowerCase() ? null : branch;
}

/**
 * Holds an approved job to what the owner was shown. A `changes` grant on the very repository the request names (by id), for
 * a request that names a feature branch and one operation on it (`branch=` and `op=`), is held to that operation on that
 * branch: no other branch, no pull requests, issues or merges. Anything else keeps the repository-wide grant it always had.
 * Fails closed to that, never wider.
 */
export async function scopeGrant(grant: Grant, request: ApprovalRequest, lookup: Lookup): Promise<Grant> {
  if (grant.level !== "changes" || !grant.repo || !grant.repoId || grant.project || request.project || !request.branch || !request.op || !request.repo) return grant;
  const found = await lookup.repo(request.repo).catch(() => null);
  if (!found || found.id !== grant.repoId) return grant;
  const branch = featureBranch(request.branch, found.main);
  return branch ? { ...grant, branch, op: request.op } : grant;
}

/**
 * The standing approval an approval of this grant creates, or null when it can't stand for anything. Only an explicit
 * fast-forward of one feature branch, approved with a verified passkey, on a branch that is open and exists now (its tip is
 * what later pushes must descend from). A new branch, a replacement, main, production and anything with a Vercel project
 * never stand. This one check serves the server and both approval screens, so what they promise is what gets recorded.
 */
export async function standingFor(grant: Grant, request: ApprovalRequest, agent: string, lookup: Lookup, read: Read, now: number, passkey: boolean): Promise<Standing | null> {
  if (!passkey) return null;
  const scoped = await scopeGrant(grant, request, lookup);
  if (!scoped.branch || scoped.op !== "fast-forward" || !scoped.repo || !scoped.repoId) return null;
  const found = await lookup.repo(scoped.repo).catch(() => null);
  if (!found?.main || found.id !== scoped.repoId) return null;
  const tip = await read(`/repos/${found.name}/git/ref/heads/${scoped.branch}`).catch(() => null);
  const sha = tip?.status === 200 ? tip.json?.object?.sha : undefined;
  if (typeof sha !== "string" || !(await branchOpen(found.name, scoped.branch, found.main, { since: now, tip: sha }, read))) return null;
  return { agent, repoId: found.id, repo: found.name, branch: scoped.branch, until: now + STANDING_DAYS * DAY, since: now, tip: sha };
}

export function standingLabel(standing: Standing): string {
  return JSON.stringify(standing);
}

export function readStanding(value: unknown): Standing | null {
  try {
    const found = JSON.parse(String(value));
    const text = (each: unknown) => typeof each === "string" && each !== "";
    return text(found?.agent) && text(found.repoId) && text(found.repo) && text(found.branch) && text(found.tip) && typeof found.until === "number" && typeof found.since === "number" ? found : null;
  } catch {
    return null;
  }
}

/** The line the approval note adds, so the owner's thread says what the one tap also covers. */
export function standingText(standing: Standing): string {
  return `This also covers later fast-forward pushes by ${standing.agent} to branch \`${standing.branch}\` of ${standing.repo} in this thread, until the branch is merged or closed, or ${new Date(standing.until).toISOString().slice(0, 10)}. Pushes to the main branch, new branches, force pushes, merges, deploys and Vercel changes still need a fresh approval each time.`;
}

/** The board lines this reads: who wrote each, and its labels. */
type Line = { by: { actor: string }; labels?: Record<string, string> };

export type Cover = { grant: Grant; standing: Standing } | { reason: string };

/**
 * Whether an agent's new request is covered by a standing approval in its thread, and the grant to start it with. The
 * request must be an explicit `op=fast-forward` push to the very branch, from the very agent and repository (by id) the owner
 * approved; the record must be the site's or the owner's own note, unexpired; and the branch must still be open.
 */
export async function cover(input: {
  request: ApprovalRequest;
  agent: string;
  thread: Line[];
  /** Whether a line was written by the owner or this site, which are the only writers a standing approval is trusted from. */
  trusted: (actor: string) => boolean;
  lookup: Lookup;
  read: Read;
  now: number;
}): Promise<Cover> {
  const { request, agent, now } = input;
  if (!request.branch || !request.repo) return { reason: "no branch named" };
  if (request.project || request.op !== "fast-forward") return { reason: "not an explicit fast-forward push to one branch" };
  const found = await input.lookup.repo(request.repo).catch(() => null);
  if (!found?.main) return { reason: "repository can't be looked up" };
  const branch = featureBranch(request.branch, found.main);
  if (!branch) return { reason: "not a feature branch" };
  const standing = input.thread
    .filter((line) => input.trusted(line.by.actor))
    .map((line) => readStanding(line.labels?.[STANDING_LABEL]))
    .find((each) => each && each.agent === agent && each.repoId === found.id && each.branch === branch && each.until > now);
  if (!standing) return { reason: "no standing approval for this agent and branch" };
  if (!(await branchOpen(found.name, branch, found.main, standing, input.read))) return { reason: "branch is merged, closed, gone or no longer the approved one" };
  return { standing, grant: { level: "changes", plan: request.plan, repo: found.name, repoId: found.id, branch, op: "fast-forward", standing: { until: standing.until, since: standing.since, tip: standing.tip } } };
}

/** What a covered request does to the board and the job. */
export type CoverStore = {
  note(id: string, text: string): Promise<string>;
  label(state: "given"): Promise<void>;
  start(grant: Grant, noteId: string): Promise<boolean>;
};

/**
 * Handles an agent's answer that asks for approval: if a standing approval covers it, starts the follow-up job with a
 * branch-held grant and says so in the thread; otherwise does nothing, and the request waits for the owner as before.
 */
export async function autoApprove(asked: { id: string; text: string }, agent: string, input: Omit<Parameters<typeof cover>[0], "request" | "agent">, store: CoverStore): Promise<"started" | "waiting" | { reason: string }> {
  const request = approvalRequest(asked.text);
  if (!request) return { reason: "nothing asked" };
  const covered = await cover({ ...input, request, agent });
  if ("reason" in covered) return covered;
  const { grant, standing } = covered;
  const until = new Date(standing.until).toISOString().slice(0, 10);
  const text = `Covered by the owner's earlier approval of branch \`${grant.branch}\` (valid until the branch is merged or closed, or ${until}). Started ${agent} for one job that may only fast-forward that branch on ${grant.repo}:\n\n> ${grant.plan.replace(/@/g, "(at)")}`;
  // Posted under a fixed id, so a repeated wake-up posts it once; the job's own hook starts it once.
  const noteId = await store.note(`approval-${asked.id}`, text);
  const started = await store.start(grant, noteId);
  await store.label("given");
  return started ? "started" : "waiting";
}
