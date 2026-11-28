/**
 * The site-side broker for the branch writes the firewall can't judge, because they depend on a request's body:
 * creating a ref (which could be a tag) and moving one (which could be forced). An approved `changes` job's sandbox is
 * allowed to reach only these routes for them, with a ticket the site signed for that job: one repository, its main
 * branch, an expiry. The broker checks each request against the ticket and sends it to GitHub with a token that
 * never entered the sandbox. Dependency-free: the route supplies GitHub as `Github`, so tests run in plain Node.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- request bodies and GitHub answers are untrusted JSON, checked field by field */
import { sign } from "./github-auth.ts";

export type Ticket = { repo: string; main: string; exp: number };

/** One branch name: plain segments, nothing that could be decoded into another name. Same shape as the firewall's. */
export const BRANCH = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const SHA = /^[0-9a-f]{40}$/;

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
    return typeof ticket?.repo === "string" && typeof ticket.main === "string" && typeof ticket.exp === "number" && ticket.exp * 1000 > now ? ticket : null;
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

/** A branch the ticket allows: a plain name that isn't main, in any spelling of it. */
export function branchProblem(branch: unknown, ticket: Ticket): string | null {
  if (typeof branch !== "string" || !BRANCH.test(branch) || branch.endsWith(".lock") || branch.includes("..")) return "Use a plain branch name.";
  if (branch.toLowerCase() === ticket.main.toLowerCase()) return `Can't change ${ticket.main}: use another branch and open a pull request.`;
  return null;
}

/**
 * `create` makes a new branch: `{ ref: "refs/heads/<branch>", sha }`, and nothing else, so never a tag.
 * `update` moves a branch forward: `{ branch, sha }`, refused by GitHub unless it is a fast-forward.
 * `replace` swaps a branch after a rebase: `{ branch, sha, expected }`, applied by GitHub only if the branch is still
 * at `expected`, in one step. If anyone moved it, nothing changes.
 */
export async function broker(op: string, ticket: Ticket, body: Record<string, any> | null, github: Github): Promise<Answer> {
  const repo = `/repos/${ticket.repo}`;
  if (!body || typeof body !== "object") return no(400, "Send a JSON body.");
  if (!SHA.test(String(body.sha))) return no(400, "sha must be a full commit id.");
  if (op === "create") {
    const ref = typeof body.ref === "string" ? body.ref : "";
    if (!ref.startsWith("refs/heads/")) return no(400, "Only branches can be created here, under refs/heads/.");
    const problem = branchProblem(ref.slice("refs/heads/".length), ticket);
    if (problem) return no(403, problem);
    const made = await github.rest("POST", `${repo}/git/refs`, { ref, sha: body.sha });
    return made.status < 300 ? { status: 200, body: { ok: true } } : no(made.status, String(made.json?.message ?? "GitHub refused."));
  }
  const problem = branchProblem(body.branch, ticket);
  if (problem) return no(403, problem);
  if (op === "update") {
    const moved = await github.rest("PATCH", `${repo}/git/refs/heads/${body.branch}`, { sha: body.sha, force: false });
    return moved.status < 300 ? { status: 200, body: { ok: true } } : no(moved.status, String(moved.json?.message ?? "GitHub refused."));
  }
  if (op === "replace") {
    if (!SHA.test(String(body.expected))) return no(400, "expected must be the full commit the branch is at now.");
    const info = await github.rest("GET", repo);
    if (info.status !== 200 || typeof info.json?.node_id !== "string") return no(502, "Can't read the repository.");
    const done = await github.updateRefs(info.json.node_id, [{ name: `refs/heads/${body.branch}`, before: body.expected, after: body.sha, force: true }]);
    return done.ok ? { status: 200, body: { ok: true } } : no(409, done.error ?? "The branch changed, so nothing was replaced.");
  }
  return no(404, "Unknown operation.");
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
      return response.ok && !json?.errors?.length ? { ok: true } : { ok: false, error: String(json?.errors?.[0]?.message ?? "GitHub refused.") };
    },
  };
}
