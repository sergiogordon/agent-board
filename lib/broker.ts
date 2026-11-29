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
import { sign } from "./github-auth.ts";

/** `repoId` is GitHub's id of the approved repository. `agent`, `thread` and `job` name the job whose end revokes the ticket. */
export type Ticket = { repo: string; repoId: string; agent: string; thread: string; job: string; exp: number };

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
    const valid = [ticket?.repo, ticket?.agent, ticket?.thread, ticket?.job].every(str) && /^[1-9][0-9]*$/.test(String(ticket.repoId)) && typeof ticket.exp === "number";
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

/**
 * `create` makes a new branch: `{ ref: "refs/heads/<branch>", sha }`, and nothing else, so never a tag.
 * `update` moves a branch forward: `{ branch, sha }`, refused by GitHub unless it is a fast-forward.
 * `replace` swaps a branch after a rebase: `{ branch, sha, expected }`, applied by GitHub only if the branch is still
 * at `expected`, in one step. If anyone moved it, nothing changes.
 */
export async function broker(op: string, ticket: Ticket, body: Record<string, any> | null, github: Github, active: (ticket: Ticket) => Promise<boolean>): Promise<Answer> {
  if (!body || typeof body !== "object") return no(400, "Send a JSON body.");
  if (!["create", "update", "replace"].includes(op)) return no(404, "Unknown operation.");
  if (!SHA.test(String(body.sha))) return no(400, "sha must be a full, nonzero commit id.");
  if (op === "replace" && !SHA.test(String(body.expected))) return no(400, "expected must be the full, nonzero commit the branch is at now.");
  if (!(await active(ticket))) return no(403, "This job has ended, so its branch access is over.");
  // The repository as it is now: still the approved one (by id, whatever its name), and which branch is its default now.
  const info = await github.rest("GET", `/repos/${ticket.repo}`);
  if (info.status !== 200 || typeof info.json?.node_id !== "string" || typeof info.json.default_branch !== "string" || typeof info.json.full_name !== "string") return no(502, "Can't read the repository.");
  if (String(info.json.id) !== ticket.repoId) return no(403, "That name no longer points at the repository that was approved.");
  const repo = `/repos/${info.json.full_name}`;
  const main: string = info.json.default_branch;
  if (op === "create") {
    const ref = typeof body.ref === "string" ? body.ref : "";
    if (!ref.startsWith("refs/heads/")) return no(400, "Only branches can be created here, under refs/heads/.");
    const problem = branchProblem(ref.slice("refs/heads/".length), main);
    if (problem) return no(403, problem);
    const made = await github.rest("POST", `${repo}/git/refs`, { ref, sha: body.sha });
    return made.status < 300 ? { status: 200, body: { ok: true } } : no(made.status, String(made.json?.message ?? "GitHub refused."));
  }
  const problem = branchProblem(body.branch, main);
  if (problem) return no(403, problem);
  if (op === "update") {
    const moved = await github.rest("PATCH", `${repo}/git/refs/heads/${body.branch}`, { sha: body.sha, force: false });
    return moved.status < 300 ? { status: 200, body: { ok: true } } : no(moved.status, String(moved.json?.message ?? "GitHub refused."));
  }
  const done = await github.updateRefs(info.json.node_id, [{ name: `refs/heads/${body.branch}`, before: body.expected, after: body.sha, force: true }]);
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
      if (!response.ok || !json || typeof json !== "object") return { ok: false, error: "GitHub's answer couldn't be read, so the branch wasn't confirmed replaced." };
      if (Array.isArray(json.errors) && json.errors.length) return { ok: false, error: String(json.errors[0]?.message ?? "GitHub refused.") };
      const payload = json.data?.updateRefs;
      return payload && typeof payload === "object" ? { ok: true } : { ok: false, error: "GitHub didn't confirm the replacement." };
    },
  };
}
