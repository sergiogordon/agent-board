/**
 * Standing approval of a feature branch. One passkey approval of a `changes` push to a branch also covers later
 * fast-forward pushes to that same branch by the same agent in the same thread, until the branch is merged or closed,
 * or `STANDING_DAYS` pass. Nothing else is covered: not main, not another or a new branch, not a force push, not a
 * merge, a deploy, production access or any Vercel change. Those keep needing a fresh approval each time.
 *
 * The record is a label on the approval note the site posts in the thread when the owner approves, so it needs no
 * storage of its own and can only be written by the site. A follow-up request is matched against it, then against
 * GitHub (is the branch still open?), and only then started, with a grant held to that branch (see `Grant.branch`,
 * the broker and the firewall). Dependency-free: GitHub and the board come in as arguments, so tests run in plain Node.
 */
import { type ApprovalRequest, approvalRequest, defaultLevel, type Grant, type Lookup, STANDING_DAYS } from "./approval.ts";
import { BRANCH } from "./broker.ts";

export const STANDING_LABEL = "standing";

const DAY = 86_400_000;

/** What an approval note remembers: who may push, where, until when. `repoId` is GitHub's permanent id. */
export type Standing = { agent: string; repoId: string; repo: string; branch: string; until: number };

/** The branch if a standing approval may name it: a plain feature-branch name, never the default branch. */
function featureBranch(branch: unknown, main: string | undefined): string | null {
  if (typeof branch !== "string" || !main || !BRANCH.test(branch) || branch.endsWith(".lock") || branch.includes("..")) return null;
  return branch.toLowerCase() === main.toLowerCase() ? null : branch;
}

/**
 * The standing approval an approved grant creates, or null when it can't stand for anything: only a `changes` grant on a
 * repository (no Vercel project) for a request that names a feature branch. Fails closed if the default branch is unknown.
 */
export async function standingFor(grant: Grant, request: ApprovalRequest, agent: string, lookup: Lookup, now: number): Promise<Standing | null> {
  if (grant.level !== "changes" || !grant.repo || !grant.repoId || grant.project || !request.branch) return null;
  if (defaultLevel(request) !== "changes") return null;
  const found = await lookup.repo(grant.repo).catch(() => null);
  if (!found || found.id !== grant.repoId) return null;
  const branch = featureBranch(request.branch, found.main);
  return branch ? { agent, repoId: found.id, repo: found.name, branch, until: now + STANDING_DAYS * DAY } : null;
}

export function standingLabel(standing: Standing): string {
  return JSON.stringify(standing);
}

export function readStanding(value: unknown): Standing | null {
  try {
    const found = JSON.parse(String(value));
    const text = (each: unknown) => typeof each === "string" && each !== "";
    return text(found?.agent) && text(found.repoId) && text(found.repo) && text(found.branch) && typeof found.until === "number" ? found : null;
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

/** What GitHub is asked: a read, as the agents' read-only token. */
export type Read = (path: string) => Promise<{ status: number; json: any } | null>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Whether the branch is still open for work: it exists, and no pull request from it has been merged, nor has it been
 * closed without one open. A branch already folded into the default branch with no pull request counts as merged.
 * Fails closed: anything GitHub doesn't answer clearly ends the standing approval.
 */
export async function branchOpen(repo: string, branch: string, main: string, read: Read): Promise<boolean> {
  const ref = await read(`/repos/${repo}/git/ref/heads/${branch}`);
  if (ref?.status !== 200) return false;
  const owner = repo.split("/")[0];
  const pulls = await read(`/repos/${repo}/pulls?state=all&per_page=100&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  if (pulls?.status !== 200 || !Array.isArray(pulls.json)) return false;
  if (pulls.json.some((each: { merged_at?: unknown }) => each?.merged_at)) return false;
  if (pulls.json.some((each: { state?: unknown }) => each?.state === "open")) return true;
  if (pulls.json.length) return false;
  // No pull request yet: open as long as the branch holds something the default branch doesn't.
  const compared = await read(`/repos/${repo}/compare/${encodeURIComponent(main)}...${encodeURIComponent(branch)}`);
  return compared?.status === 200 && Number(compared.json?.ahead_by) > 0;
}

export type Cover = { grant: Grant; standing: Standing } | { reason: string };

/**
 * Whether an agent's new request is covered by a standing approval in its thread, and the grant to start it with. The
 * request must be a plain `changes` push to the very branch, from the very agent and repository (by id) the owner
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
  if (request.project || defaultLevel(request) !== "changes") return { reason: "not a plain repository push" };
  const found = await input.lookup.repo(request.repo).catch(() => null);
  if (!found?.main) return { reason: "repository can't be looked up" };
  const branch = featureBranch(request.branch, found.main);
  if (!branch) return { reason: "not a feature branch" };
  const standing = input.thread
    .filter((line) => input.trusted(line.by.actor))
    .map((line) => readStanding(line.labels?.[STANDING_LABEL]))
    .find((each) => each && each.agent === agent && each.repoId === found.id && each.branch === branch && each.until > now);
  if (!standing) return { reason: "no standing approval for this agent and branch" };
  if (!(await branchOpen(found.name, branch, found.main, input.read).catch(() => false))) return { reason: "branch is merged, closed or gone" };
  return { standing, grant: { level: "changes", plan: request.plan, repo: found.name, repoId: found.id, branch } };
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
