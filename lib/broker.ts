/**
 * The site-side broker for the branch writes the firewall can't judge, because they depend on a request's body:
 * creating a ref (which could be a tag) and moving one (which could be forced). An approved `changes` job's sandbox is
 * allowed to reach only these routes for them, with a ticket the site signed for that job: one repository (by GitHub's
 * permanent id), the job it belongs to, an expiry no longer than the job's. The firewall adds the ticket as a header on
 * the way out, so the sandbox never holds it and it is in no URL or log. On every request the broker checks the ticket,
 * that the job is still running, that the repository is still the approved one, and the repository's CURRENT default
 * branch, then sends the write to GitHub with a token that never entered the sandbox. Dependency-free: the route supplies GitHub as `Github`, so tests run in plain Node.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- request bodies and GitHub answers are untrusted JSON, checked field by field */
import type { Round } from "./approval.ts";
import { sign } from "./github-auth.ts";

/**
 * `repoId` is GitHub's id of the approved repository. `agent`, `thread` and `job` name the job whose end revokes the
 * ticket: `job` is the id of the message that asked, `status` the board's own id for the job's status line (not the key
 * it was posted under), and `run` the workflow run that owns the job.
 */
export type Ticket = { round?: Round; repo: string; repoId: string; agent: string; thread: string; job: string; status: string; run: string; exp: number };

/** One branch name: plain segments, nothing that could be decoded into another name. Same shape as the firewall's. */
export const BRANCH = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
/** A full commit id. The all-zero id isn't one: as a new value it deletes a ref, and as an old one it means "absent". */
const SHA = /^(?!0{40}$)[0-9a-f]{40}$/;

export function signTicket(ticket: Ticket, secret: string): string {
  const body = Buffer.from(JSON.stringify(ticket)).toString("base64url");
  return `${body}.${sign(body, secret)}`;
}

/** The ticket, if the signature holds and it hasn't expired. */
export function readTicket(text: string, secret: string, now = Date.now()): Ticket | null {
  const [body, mac, extra] = text.split(".");
  if (!body || !mac || extra !== undefined || !secret || mac !== sign(body, secret)) return null;
  try {
    const ticket = JSON.parse(Buffer.from(body, "base64url").toString());
    const str = (value: unknown) => typeof value === "string" && value !== "";
    const valid = [ticket?.repo, ticket?.agent, ticket?.thread, ticket?.job, ticket?.status, ticket?.run].every(str) && /^[1-9][0-9]*$/.test(String(ticket.repoId)) && typeof ticket.exp === "number";
    return valid && ticket.exp * 1000 > now ? ticket : null;
  } catch {
    return null;
  }
}

/** What the broker asks of GitHub. */
export type Github = {
  rest(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, any> | null }>;
  /** Atomically sets refs to new commits only if each is still at `before`. */
  updateRefs(repoNodeId: string, updates: { name: string; before: string; after: string; force: boolean }[]): Promise<{ ok: boolean; error?: string }>;
};

export type Answer = { status: number; body: Record<string, unknown> };
const no = (status: number, error: string): Answer => ({ status, body: { error } });

/** A branch the broker allows: a plain name that isn't the repository's default branch, in any spelling of it. */
export function branchProblem(branch: unknown, main: string): string | null {
  if (typeof branch !== "string" || !BRANCH.test(branch) || branch.endsWith(".lock") || branch.includes("..")) return "Use a plain branch name.";
  if (branch.toLowerCase() === main.toLowerCase()) return `Can't change ${main}: use another branch and open a pull request.`;
  return null;
}

type Repo = { repo: string; main: string; nodeId: string };

/** The repository as it is now, or the refusal: it must still be the approved one by id. */
async function current(ticket: Ticket, github: Github): Promise<Repo | Answer> {
  const info = await github.rest("GET", `/repos/${ticket.repo}`);
  const json = info.json;
  if (info.status !== 200 || typeof json?.node_id !== "string" || typeof json.default_branch !== "string" || typeof json.full_name !== "string") return no(502, "Can't read the repository.");
  if (String(json.id) !== ticket.repoId) return no(403, "That name no longer points at the repository that was approved.");
  return { repo: `/repos/${json.full_name}`, main: json.default_branch, nodeId: json.node_id };
}

/**
 * Right before a write: the ticket hasn't run out, the job is still running, and the repository is the same one with
 * the same default branch as when the request was judged. A stop or a default-branch change that arrived while the
 * request was being handled is caught here, so only the last instant between this check and GitHub remains.
 */
async function recheck(ticket: Ticket, github: Github, active: (ticket: Ticket) => Promise<boolean>, seen: Repo): Promise<Answer | null> {
  const over = () => ticket.exp * 1000 <= Date.now();
  if (over()) return no(403, "This job's time is up, so its branch access is over.");
  if (!(await active(ticket))) return no(403, "This job has ended, so its branch access is over.");
  const now = await current(ticket, github);
  if ("status" in now) return now;
  if (now.main !== seen.main || now.repo !== seen.repo) return no(409, "The repository changed while this was being checked. Try again.");
  // The lookups above can be slow: the clock is read again after them, as the last thing before the write is sent.
  if (over()) return no(403, "This job's time is up, so its branch access is over.");
  return null;
}

/**
 * `create` makes a new branch: `{ ref: "refs/heads/<branch>", sha }`, and nothing else, so never a tag.
 * `update` moves a branch forward: `{ branch, sha }`, refused by GitHub unless it is a fast-forward.
 * `replace` swaps a branch after a rebase: `{ branch, sha, expected }`, applied by GitHub only if the branch is still
 * at `expected`, in one step. If anyone moved it, nothing changes.
 */
export async function broker(op: string, ticket: Ticket, body: Record<string, any> | null, github: Github, active: (ticket: Ticket) => Promise<boolean>): Promise<Answer> {
  if (!body || typeof body !== "object") return no(400, "Send a JSON body.");
  if (!["create", "update", "replace"].includes(op) && !(op === "pull" && ticket.round)) return no(404, "Unknown operation.");
  if (op !== "pull" && !SHA.test(String(body.sha))) return no(400, "sha must be a full, nonzero commit id.");
  if (op === "replace" && !SHA.test(String(body.expected))) return no(400, "expected must be the full, nonzero commit the branch is at now.");
  if (!(await active(ticket))) return no(403, "This job has ended, so its branch access is over.");
  // The repository as it is now: still the approved one (by id, whatever its name), and which branch is its default now.
  const first = await current(ticket, github);
  if ("status" in first) return first;
  const { repo, main } = first;
  if (ticket.round) {
    const { branch } = ticket.round;
    const problem = branchProblem(branch, main);
    if (problem) return no(403, problem);
    if (op === "pull") {
      // Never forward arbitrary fields (base, state, head_repo, etc.) from the sandbox.
      const { number, title, body: description } = body;
      if (Object.keys(body).some(key => !["number", "title", "body"].includes(key)) ||
          (title !== undefined && (typeof title !== "string" || !title.trim())) ||
          (description !== undefined && typeof description !== "string") ||
          (number === undefined ? !title : !Number.isSafeInteger(number) || number < 1 || (!title && description === undefined))) {
        return no(400, "Send a title and optional body to open a PR, or its number and a title or body to update it.");
      }
      const path = number ? `${repo}/pulls/${number}` : `${repo}/pulls`;
      if (number) {
        const pull = await github.rest("GET", path);
        const head = pull.json?.head;
        if (pull.status !== 200 || head?.ref !== branch || String(head?.repo?.id) !== ticket.repoId) return no(403, "This PR is outside the approved branch.");
      }
      const late = await recheck(ticket, github, active, first);
      if (late) return late;
      const fields = { ...(title ? { title } : {}), ...(description !== undefined ? { body: description } : {}) };
      const written = number ? await github.rest("PATCH", path, fields) : await github.rest("POST", path, { ...fields, head: branch, base: main });
      return written.status < 300 ? { status: 200, body: { ok: true, number: written.json?.number, url: written.json?.html_url } } : no(written.status, "GitHub refused the PR change.");
    }
    if (op === "create" ? body.ref !== "refs/heads/" + branch : body.branch !== branch) return no(403, "Use only the approved branch.");
  }
  if (op === "create") {
    const ref = typeof body.ref === "string" ? body.ref : "";
    if (!ref.startsWith("refs/heads/")) return no(400, "Only branches can be created here, under refs/heads/.");
    const problem = branchProblem(ref.slice("refs/heads/".length), main);
    if (problem) return no(403, problem);
    const late = await recheck(ticket, github, active, first);
    if (late) return late;
    const made = await github.rest("POST", `${repo}/git/refs`, { ref, sha: body.sha });
    return made.status < 300 ? { status: 200, body: { ok: true } } : no(made.status, String(made.json?.message ?? "GitHub refused."));
  }
  const problem = branchProblem(body.branch, main);
  if (problem) return no(403, problem);
  if (op === "update") {
    const late = await recheck(ticket, github, active, first);
    if (late) return late;
    const moved = await github.rest("PATCH", `${repo}/git/refs/heads/${body.branch}`, { sha: body.sha, force: false });
    return moved.status < 300 ? { status: 200, body: { ok: true } } : no(moved.status, String(moved.json?.message ?? "GitHub refused."));
  }
  const late = await recheck(ticket, github, active, first);
  if (late) return late;
  const done = await github.updateRefs(first.nodeId, [{ name: `refs/heads/${body.branch}`, before: body.expected, after: body.sha, force: true }]);
  return done.ok ? { status: 200, body: { ok: true } } : no(409, done.error ?? "The branch changed, so nothing was replaced.");
}

/** GitHub for the route, with a token that stays on the site's side. */
export function liveGithub(token: string, fetcher: typeof fetch = fetch): Github {
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" };
  return {
    async rest(method, path, body) {
      const response = await fetcher(`https://api.github.com${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, json: await response.json().catch(() => null) };
    },
    async updateRefs(repositoryId, updates) {
      const query = "mutation($input: UpdateRefsInput!){ updateRefs(input: $input){ clientMutationId } }";
      const input = { repositoryId, refUpdates: updates.map((each) => ({ name: each.name, beforeOid: each.before, afterOid: each.after, force: each.force })) };
      const response = await fetcher("https://api.github.com/graphql", { method: "POST", headers, body: JSON.stringify({ query, variables: { input } }) });
      const json = await response.json().catch(() => null);
      // Success is GitHub saying so: a 2xx with a real `updateRefs` payload and no errors. Anything else changed nothing we know of.
      const bad = (error: string) => ({ ok: false, error });
      const plain = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);
      if (!response.ok || !plain(json)) return bad("GitHub's answer couldn't be read, so the branch wasn't confirmed replaced.");
      // A present `errors` field must be an empty array: null or any other shape is not a confirmation.
      if (json.errors !== undefined) {
        if (!Array.isArray(json.errors)) return bad("GitHub's answer had a malformed error list, so the branch wasn't confirmed replaced.");
        if (json.errors.length) return bad(String(json.errors[0]?.message ?? "GitHub refused."));
      }
      const payload = json.data?.updateRefs;
      const id = plain(payload) ? payload.clientMutationId : undefined;
      return plain(payload) && "clientMutationId" in payload && (id === null || typeof id === "string") ? { ok: true } : bad("GitHub didn't confirm the replacement.");
    },
  };
}
