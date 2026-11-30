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
export type Candidate<Context = unknown> = { asked: Asked; request: ApprovalRequest; agent: string; approvable: boolean; context: Context };

export type Refusal = { id: string; error: string; status: number };

/**
 * Checks every ticked item against the request as it stands now. All or nothing: if any is missing, stale, expired,
 * decided, not approvable, or a production item without its acknowledgement, nothing is approved, so the signature
 * only ever covers a list that is whole and current.
 */
export async function prepare<Context>(items: Item[], load: (item: Item) => Promise<Candidate<Context> | null>, now = new Date()): Promise<{ ready: { item: Item; candidate: Candidate<Context> }[] } | { refused: Refusal[] }> {
  const ready: { item: Item; candidate: Candidate<Context> }[] = [];
  const refused: Refusal[] = [];
  for (const item of items) {
    const candidate = await load(item).catch(() => null);
    const no = (status: number, error: string) => void refused.push({ id: item.id, status, error });
    if (!candidate) no(404, "There's nothing to approve on that message.");
    else if (!candidate.approvable) no(400, `${candidate.agent} isn't set up for access here.`);
    else if (approvalState(candidate.asked, now.getTime()) === "expired") no(410, "That request is more than a day old. Ask the agent again.");
    else if (approvalState(candidate.asked, now.getTime()) !== "pending") no(409, `That request was already ${approvalState(candidate.asked, now.getTime())}.`);
    else if (contentHash(candidate.agent, candidate.request) !== item.hash) no(409, "The request changed since you read it. Review it again.");
    else if (defaultLevel(candidate.request) === "production" && !item.prod) no(400, "Production access needs its own acknowledgement.");
    else ready.push({ item, candidate });
  }
  return refused.length ? { refused } : { ready };
}

export type Result = { id: string; ok: boolean; status: number; state?: string; already?: boolean; error?: string };

/**
 * Approves each prepared request through `approve`, one after another. One failing doesn't stop or undo the others:
 * each is reported on its own, as it would have been had it been approved alone.
 */
export async function runBatch<Context>(ready: { item: Item; candidate: Candidate<Context> }[], approve: (item: Item, candidate: Candidate<Context>) => Promise<Outcome>): Promise<Result[]> {
  const results: Result[] = [];
  for (const { item, candidate } of ready) {
    try {
      const outcome = await approve(item, candidate);
      const body = outcome.body;
      results.push({ id: item.id, ok: outcome.status >= 200 && outcome.status < 300, status: outcome.status, ...(typeof body.state === "string" ? { state: body.state } : {}), ...(body.already === true ? { already: true } : {}), ...(typeof body.error === "string" ? { error: body.error } : {}) });
    } catch (error) {
      results.push({ id: item.id, ok: false, status: 500, error: error instanceof Error ? error.message : "Something went wrong" });
    }
  }
  return results;
}
