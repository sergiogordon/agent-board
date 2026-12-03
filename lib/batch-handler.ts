/**
 * The batch approve endpoint's logic with its dependencies passed in, so the route stays thin and the tests can drive the
 * whole request: origin, passkey, all-or-nothing check, one ceremony, then each approval. Relative imports only.
 */
import { type Candidate, type Item, type Refusal, type Result, batchPurpose, prepare, readItems, runBatch } from "./batch.ts";
import type { Outcome } from "./decision.ts";

export type Reply = { status: number; body: Record<string, unknown> };

export type Deps<Context> = {
  /** Whether the request came from this site's own pages. */
  sameOrigin: boolean;
  /** Why approving can't work here (no passkey set up), or null. */
  setupProblem: () => string | null;
  /** Why the passkey assertion doesn't cover `purpose`, or null when it does. Called once per batch. */
  checkPasskey: (purpose: string) => string | null;
  load: (item: Item) => Promise<Candidate<Context> | null>;
  approve: (item: Item, candidate: Candidate<Context>) => Promise<Outcome>;
  now?: () => Date;
};

/** Worded for a row: expired, failed or approved. */
export function rowState(result: { ok: boolean; status: number }): "approved" | "expired" | "failed" {
  return result.ok ? "approved" : result.status === 410 ? "expired" : "failed";
}

/**
 * Approves the ticked list. The passkey is verified once, over the exact list, then each id is approved through
 * `approve`. Every id is checked as still pending first and, if any isn't, nothing is approved and each refused id is
 * named with why (including `expired`).
 */
export async function approveBatch<Context>(deps: Deps<Context>, body: { items?: unknown } | null): Promise<Reply> {
  if (!deps.sameOrigin) return { status: 403, body: { error: "Cross-site request refused" } };
  const read = readItems(body?.items);
  if ("problem" in read) return { status: 400, body: { error: read.problem } };
  const missing = deps.setupProblem();
  if (missing) return { status: 503, body: { error: missing } };
  const now = deps.now?.() ?? new Date();
  const checked = await prepare(read.items, deps.load, now);
  if ("refused" in checked) return { status: 409, body: { error: "Nothing was approved: some of these can't be approved as ticked.", refused: rows(checked.refused) } };
  const problem = deps.checkPasskey(batchPurpose(read.items));
  if (problem) return { status: 403, body: { error: problem } };
  const results = await runBatch(checked.ready, deps.approve, deps.load, deps.now);
  return { status: 200, body: { ok: results.every((each) => each.ok), results: results.map(withState) } };
}

const withState = (result: Result) => ({ ...result, rowState: rowState(result) });
const rows = (refused: Refusal[]) => refused.map((each) => ({ ...each, rowState: rowState({ ok: false, status: each.status }) }));
