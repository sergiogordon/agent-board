/**
 * Approving several requests at once from the dashboard with one passkey tap. Dependency-free (Node's crypto only), so
 * the routes and the tests share it.
 *
 * The passkey signs one challenge that covers the exact list: each request's id, thread, a hash of its content (agent,
 * plan, repository, project, level) and whether the owner acknowledged production for it. Add, drop or change any of
 * them and the signature stops working. Each approved request then goes through `decide` (lib/decision.ts), the same
 * path a single approval takes, so every per-request rule applies unchanged.
 */
import { createHash } from "node:crypto";
import { type ApprovalRequest, approvalState, defaultLevel } from "./approval.ts";
import { scopeHash } from "./approval-link.ts";
import type { Asked, Outcome } from "./decision.ts";

/** Most requests one tap may approve. */
export const MAX_BATCH = 20;

/** One ticked request, as the owner saw it. `prod` is their separate acknowledgement of production access for it. */
export type Item = { id: string; thread: string; hash: string; prod: boolean };

const b64url = (data: Buffer | string) => Buffer.from(data).toString("base64url");
const sha256 = (data: string) => createHash("sha256").update(data).digest();

/** A fingerprint of everything one approval would do: who asked, and the plan, repository, project and level. */
export function contentHash(agent: string, request: ApprovalRequest): string {
  return b64url(sha256(JSON.stringify([agent, scopeHash({ ...request, level: defaultLevel(request) })]))).slice(0, 22);
}

/** The ticked list from a request body: checked for shape, size and duplicates. */
export function readItems(value: unknown): { items: Item[] } | { problem: string } {
  if (!Array.isArray(value) || value.length === 0) return { problem: "Tick at least one request." };
  if (value.length > MAX_BATCH) return { problem: `Approve at most ${MAX_BATCH} requests at a time.` };
  const items: Item[] = [];
  for (const each of value) {
    const { id, thread, hash, prod } = (each && typeof each === "object" ? each : {}) as Record<string, unknown>;
    const text = (part: unknown) => typeof part === "string" && part.length > 0 && part.length <= 128;
    if (!text(id) || !text(thread) || !text(hash) || (prod !== undefined && typeof prod !== "boolean")) return { problem: "Each ticked request needs its id, thread and hash." };
    items.push({ id: id as string, thread: thread as string, hash: hash as string, prod: prod === true });
  }
  if (new Set(items.map((each) => each.id)).size !== items.length) return { problem: "A request is ticked twice." };
  return { items };
}

/** What the passkey signs for a list: the same list in any order, but nothing added, dropped or changed. */
export function batchPurpose(items: Item[]): string {
  const sorted = items.map((each) => [each.id, each.thread, each.hash, each.prod]).sort((a, b) => (a[0] as string).localeCompare(b[0] as string));
  return `batch:${b64url(sha256(JSON.stringify(sorted))).slice(0, 32)}`;
}

/** A request the board holds, as loaded by id: what `prepare` checks a ticked item against. */
export type Candidate<Context = unknown> = { asked: Asked; request: ApprovalRequest; agent: string; approvable: boolean; deleted?: boolean; context: Context };

export type Refusal = { id: string; error: string; status: number };

/**
 * Checks every ticked item against the request as it stands now. All or nothing: if any is missing, stale, expired,
 * decided, not approvable, or a production item without its acknowledgement, nothing is approved, so the signature
 * only ever covers a list that is whole and current.
 */
export function refusalFor(item: Item, candidate: Candidate | null, now = new Date()): { status: number; error: string } | null {
  if (!candidate || candidate.deleted) return { status: 404, error: "There's nothing to approve on that message." };
  const state = approvalState(candidate.asked, now.getTime());
  if (!candidate.approvable) return { status: 400, error: `${candidate.agent} isn't set up for access here.` };
  if (state === "expired") return { status: 410, error: "That request is more than a day old. Ask the agent again." };
  if (state !== "pending") return { status: 409, error: `That request was already ${state}.` };
  if (contentHash(candidate.agent, candidate.request) !== item.hash) return { status: 409, error: "The request changed since you read it. Review it again." };
  if (defaultLevel(candidate.request) === "production" && !item.prod) return { status: 400, error: "Production access needs its own acknowledgement." };
  return null;
}

export async function prepare<Context>(items: Item[], load: (item: Item) => Promise<Candidate<Context> | null>, now = new Date()): Promise<{ ready: { item: Item; candidate: Candidate<Context> }[] } | { refused: Refusal[] }> {
  const ready: { item: Item; candidate: Candidate<Context> }[] = [];
  const refused: Refusal[] = [];
  for (const item of items) {
    const candidate = await load(item).catch(() => null);
    const no = refusalFor(item, candidate, now);
    if (no) refused.push({ id: item.id, ...no });
    else ready.push({ item, candidate: candidate as Candidate<Context> });
  }
  return refused.length ? { refused } : { ready };
}

export type Result = { id: string; ok: boolean; status: number; state?: string; already?: boolean; error?: string };

/**
 * Approves each prepared request through `approve`, one after another. One failing doesn't stop or undo the others:
 * each is reported on its own, as it would have been had it been approved alone. With `reload`, each request is loaded
 * again and rechecked against what the owner signed immediately before it is decided, so an earlier item running
 * can't leave a later one approved from an old snapshot: if it was edited, rejected, decided or deleted meanwhile, it
 * is refused on its own and the rest carry on.
 */
export async function runBatch<Context>(ready: { item: Item; candidate: Candidate<Context> }[], approve: (item: Item, candidate: Candidate<Context>) => Promise<Outcome>, reload?: (item: Item) => Promise<Candidate<Context> | null>, now?: () => Date): Promise<Result[]> {
  const results: Result[] = [];
  for (const { item, candidate: first } of ready) {
    try {
      let candidate = first;
      if (reload) {
        const fresh = await reload(item).catch(() => null);
        const no = refusalFor(item, fresh, now?.());
        if (no) {
          results.push({ id: item.id, ok: false, ...no });
          continue;
        }
        candidate = fresh as Candidate<Context>;
      }
      const outcome = await approve(item, candidate);
      const body = outcome.body;
      results.push({ id: item.id, ok: outcome.status >= 200 && outcome.status < 300, status: outcome.status, ...(typeof body.state === "string" ? { state: body.state } : {}), ...(body.already === true ? { already: true } : {}), ...(typeof body.error === "string" ? { error: body.error } : {}) });
    } catch (error) {
      results.push({ id: item.id, ok: false, status: 500, error: error instanceof Error ? error.message : "Something went wrong" });
    }
  }
  return results;
}

/** Words in a plan that mean it reaches the live site or the main branch. */
const LIVE_WORDS = /\b(merge[sd]?|merging|deploy(?:s|ed|ing|ment)?|production|prod|(?:push(?:es|ed|ing)?|commit(?:s|ted|ting)?)\s+(?:\w+\s+){0,3}?(?:to\s+)?(?:main|master|trunk)|(?:to|on|into)\s+(?:main|master|trunk))\b/i;

/**
 * The live-site operations a plan names (merge, deploy, push to main, production), or null. This is for display only:
 * what an approval grants is still set by `defaultLevel` and `checkGrant`, never by these words. A repository-only plan
 * is granted `changes` (feature branches and pull requests), which can't merge to main or deploy, so the page says so.
 */
export function liveOps(request: ApprovalRequest): string | null {
  if (!LIVE_WORDS.test(request.plan)) return null;
  return defaultLevel(request) === "production"
    ? "This plan names a merge, deploy or push to main, and approving it grants production access."
    : "This plan names a merge, deploy or push to main, but approving it only grants changes access: feature branches and pull requests. It can't merge to main or deploy; you'd merge or deploy it yourself, or the agent must ask again with a Vercel project.";
}

/** The messages a window read could reach, and why it may not have reached them all. */
export type Window<M> = { messages: M[]; incomplete: string[] };

type Stamped = { id: string; createdAt: string; deleted?: boolean };
type Summary<M> = { message: M; replies?: number; last: M | null };

/** Pages to read at most per channel and channels to list, so a stuck cursor can't loop forever. */
export const MAX_PAGES = 50;

/**
 * Every message that could still be an approvable request: all channels (paged), and in each, every thread active in the
 * last `hours` (paged back by `older`), with its replies read by thread id. A request is an agent's reply, so the
 * channel feed alone, which is capped, can miss it. Whatever couldn't be read (a channel, a thread, a stuck or
 * over-long cursor) is named in `incomplete` rather than silently left out.
 */
export async function readWindow<M extends Stamped>(
  read: {
    channels: (after?: string) => Promise<{ channels: { path: string }[]; next: string | null }>;
    threads: (query: { channel: string; before?: string }) => Promise<{ threads: Summary<M>[]; older?: string | null }>;
    thread: (id: string) => Promise<{ message: M; replies: M[] }>;
  },
  hours: number,
  now = new Date(),
  scope?: string,
): Promise<Window<M>> {
  const incomplete: string[] = [];
  const cutoff = now.getTime() - (hours + 1) * 3_600_000;
  const names: string[] = [];
  if (scope) names.push(scope);
  else {
    const seen = new Set<string>();
    let after: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) {
        incomplete.push("The channel list is too long to read in full.");
        break;
      }
      const got = await read.channels(after).catch(() => null);
      if (!got) {
        incomplete.push("The channel list couldn't be read in full.");
        break;
      }
      names.push(...got.channels.map((each) => each.path));
      if (!got.next) break;
      if (seen.has(got.next)) {
        incomplete.push("The channel list didn't end.");
        break;
      }
      seen.add(got.next);
      after = got.next;
    }
  }
  const messages: M[] = [];
  await Promise.all(
    names.map(async (channel) => {
      const seen = new Set<string>();
      let before: string | undefined;
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) return void incomplete.push(`#${channel} has too many recent threads to read in full.`);
        const got = await read.threads({ channel, ...(before ? { before } : {}) }).catch(() => null);
        if (!got) return void incomplete.push(`#${channel} couldn't be read.`);
        let reachedOld = false;
        for (const summary of got.threads) {
          const active = Math.max(Date.parse(summary.message.createdAt), summary.last ? Date.parse(summary.last.createdAt) : 0);
          if (active < cutoff) {
            reachedOld = true;
            continue;
          }
          if (!summary.replies) {
            messages.push(summary.message);
            continue;
          }
          const full = await read.thread(summary.message.id).catch(() => null);
          if (!full) incomplete.push(`A thread in #${channel} couldn't be read.`);
          else messages.push(full.message, ...full.replies);
        }
        if (reachedOld || !got.older) return;
        if (seen.has(got.older)) return void incomplete.push(`#${channel}'s threads didn't end.`);
        seen.add(got.older);
        before = got.older;
      }
    }),
  );
  return { messages, incomplete };
}

/** The ticks (id -> reviewed hash) that still match a freshly loaded list: a request edited under the same id loses its tick. */
export function keepBound(current: Map<string, string>, live: { id: string; hash: string }[]): Map<string, string> {
  const hashes = new Map(live.map((each) => [each.id, each.hash]));
  return new Map([...current].filter(([id, hash]) => hashes.get(id) === hash));
}

/** What a plan says it will do, read from its words for display. Never used to decide what is granted. */
export type PlanFacts = { action: string; pr: number | null; prUrl: string | null; branch: string | null; sha: string | null };

/**
 * The action (merge, deploy, push, open PR, update PR), PR number and link, branch and commit SHA a plan names, when it
 * names them. Display only: the grant is still set by `defaultLevel` and `checkGrant`. A PR link is built only for a
 * number written as `#123`, `PR 123` or a github.com pull URL (which names its own repository).
 */
export function planFacts(request: ApprovalRequest): PlanFacts {
  const plan = request.plan;
  const url = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i.exec(plan);
  const loose = /(?:\bPR\s*#?|#)(\d{1,6})\b/i.exec(plan);
  const pr = url ? Number(url[2]) : loose ? Number(loose[1]) : null;
  const repo = url ? url[1] : request.repo;
  const branch = /\bbranch\s+`?([\w][\w./-]{0,120})`?/i.exec(plan)?.[1] ?? /`((?:claude|bundle|feat|fix|codex)\/[\w./-]+)`/.exec(plan)?.[1] ?? /\b((?:claude|bundle)\/[\w./-]+)/.exec(plan)?.[1] ?? null;
  const sha = [...plan.replace(/https?:\/\/\S+/g, "").matchAll(/\b[0-9a-f]{7,40}\b/g)].map((each) => each[0]).find((each) => /\d/.test(each) && /[a-f]/.test(each)) ?? null;
  const action = /\bmerg/i.test(plan) ? "merge" : /\bdeploy|\bpromot/i.test(plan) ? "deploy" : /\b(?:open|create|opening)\b[^.]{0,30}\b(?:PR|pull request)\b/i.test(plan) ? "open PR" : /\b(?:update|updating)\b[^.]{0,30}\b(?:PR|pull request)\b/i.test(plan) ? "update PR" : /\bpush/i.test(plan) ? "push" : "change";
  return { action, pr, prUrl: pr && repo ? `https://github.com/${repo}/pull/${pr}` : null, branch, sha };
}
