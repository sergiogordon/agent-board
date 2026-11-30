/**
 * Whether a branch is still the one an owner approved, and still open for work. Used twice: when a follow-up request is
 * judged (lib/standing.ts) and again by the broker right before it writes (lib/broker.ts), so a branch that ends while a
 * job is queued or running stops being writable. Dependency-free: GitHub comes in as `Read`.
 */

/** What GitHub is asked: a read, as the agents' read-only token. */
export type Read = (path: string) => Promise<{ status: number; json: any } | null>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** What an approval remembers about the branch: when it was approved and where the branch stood, so a different branch of the same name can't inherit it. */
export type Lineage = { since: number; tip: string };

/**
 * The branch's current tip if it is still open for work under an approval made at `since` when it stood at `tip`, else
 * null. Open means all of:
 * - it exists, and the approved tip is still part of it (a deleted-and-recreated or rewritten branch is a different branch);
 * - no pull request from it has been merged, nor has any been closed since the approval, even if one was reopened;
 * - it has an open pull request, or else still holds commits the default branch doesn't.
 * Fails closed: anything GitHub doesn't answer clearly ends it.
 */
export async function openTip(repo: string, branch: string, main: string, lineage: Lineage, read: Read): Promise<string | null> {
  const ref = await read(`/repos/${repo}/git/ref/heads/${branch}`);
  const tip = ref?.json?.object?.sha;
  if (ref?.status !== 200 || typeof tip !== "string") return null;
  const grown = await read(`/repos/${repo}/compare/${lineage.tip}...${tip}`);
  if (grown?.status !== 200 || !["ahead", "identical"].includes(grown.json?.status)) return null;
  const owner = repo.split("/")[0];
  const pulls = await read(`/repos/${repo}/pulls?state=all&per_page=100&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  if (pulls?.status !== 200 || !Array.isArray(pulls.json) || pulls.json.length >= 100) return null;
  if (pulls.json.some((each: { merged_at?: unknown }) => each?.merged_at)) return null;
  for (const pull of pulls.json) {
    if (!Number.isInteger(pull?.number)) return null;
    const events = await read(`/repos/${repo}/issues/${pull.number}/events?per_page=100`);
    if (events?.status !== 200 || !Array.isArray(events.json) || events.json.length >= 100) return null;
    if (events.json.some((each: { event?: unknown; created_at?: unknown }) => (each?.event === "closed" || each?.event === "merged") && !(Date.parse(String(each.created_at)) < lineage.since))) return null;
  }
  if (pulls.json.some((each: { state?: unknown }) => each?.state === "open")) return tip;
  if (pulls.json.length) return null;
  const compared = await read(`/repos/${repo}/compare/${encodeURIComponent(main)}...${encodeURIComponent(branch)}`);
  return compared?.status === 200 && Number(compared.json?.ahead_by) > 0 ? tip : null;
}

export async function branchOpen(repo: string, branch: string, main: string, lineage: Lineage, read: Read): Promise<boolean> {
  return (await openTip(repo, branch, main, lineage, read).catch(() => null)) !== null;
}
