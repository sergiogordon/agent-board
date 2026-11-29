/**
 * How an intake job shows on the Tasks tab. Plain Node, so tests can run it.
 *
 * Intake makes the posted thread a board task; the agent's job claims it when it starts running, and finishes
 * it when it ends. Every step here is best effort: the board's chat is the record, so a task that can't be made,
 * claimed or settled never stops or fails a job.
 */

import { createHmac } from "node:crypto";
import { fromIntake } from "./intake.ts";

/** A hosted Vercel board gives a lease of 300 seconds at most, so the job asks for that and renews well inside it. */
export const LEASE_SECONDS = 300;

/** How often a running job renews its claim, by elapsed time: twice inside each lease. */
export const RENEW_EVERY_MS = 120_000;

/** How long any one task call may take. The job doesn't wait longer on a Tasks tab nicety. */
export const TASK_DEADLINE_MS = 5_000;

/** What a claim answers: the proof a later step needs to act on it, and when its lease ends. */
export type Proof = { epoch: number; token: string; until?: string };

/** A timeout is an ordinary failure of a best-effort call. */
export class TaskTimeout extends Error {
  constructor() {
    super("task call timed out");
  }
}

/** Runs a task call with a deadline: its AbortSignal for a call that takes one, and a race for one that doesn't. */
export async function within<T>(call: (signal: AbortSignal) => Promise<T>, ms = TASK_DEADLINE_MS): Promise<T> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stop.abort();
      reject(new TaskTimeout());
    }, ms);
  });
  try {
    return await Promise.race([call(stop.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether the board said the claim is over (409 `claim_lost`), as opposed to a call that merely failed. */
export function claimLost(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "claim_lost";
}

/**
 * A claim token the job can derive again, so a replayed claim step gets back the claim the board already made
 * instead of losing its proof. The token is a secret proof, so it is an HMAC keyed by a secret the site holds,
 * never the plain ids. 32 bytes in base64url (43 characters) is what the board takes. Undefined without a secret:
 * the board then makes its own token.
 */
export function claimToken(secret: string | undefined, agent: string, thread: string, job: string): string | undefined {
  if (!secret) return undefined;
  return createHmac("sha256", secret).update(`task-claim\n${agent}\n${thread}\n${job}`).digest("base64url");
}

/** Whether a job is for an outside caller that intake started, the only jobs whose task intake made. */
export function wantsTask(root: { labels?: Record<string, string> } | undefined, asked: { labels?: Record<string, string> } | undefined): boolean {
  return fromIntake(root, asked) !== null;
}

/** The thread an intake post makes a task of: its root. */
export function taskTarget(posted: { id: string; re: string | null }): string {
  return posted.re ?? posted.id;
}

/** Makes the thread a task. False, never a throw, when the board refuses, is slow, or the thread already is one. */
export async function openTask(tasks: { create: (target: { re: string }) => Promise<unknown> }, posted: { id: string; re: string | null }, ms = TASK_DEADLINE_MS): Promise<boolean> {
  try {
    await within(() => tasks.create({ re: taskTarget(posted) }), ms);
    return true;
  } catch {
    return false;
  }
}

/**
 * Claims the thread's task, trying a few times: the watcher can start a job a moment before intake has finished
 * making the task. Each try has its own deadline. Null when there is no task to claim, someone else holds it, or the
 * board is slow.
 */
export async function claimTask(
  claim: (signal: AbortSignal) => Promise<Proof>,
  tries = 3,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ms = TASK_DEADLINE_MS,
): Promise<Proof | null> {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      const { epoch, token, until } = await within(claim, ms);
      return { epoch, token, until };
    } catch (error) {
      // Someone else's claim, or a finished task, won't change in a second; only a task still being made will.
      if (attempt + 1 < tries && !(error instanceof TaskTimeout)) await pause(1500);
    }
  }
  return null;
}

/** How a job ended for its task: done with a short result, or failed with why. */
export type Outcome = { done: true; result: string } | { done: false; reason: string };

/** A clean answer completes the task. A note (a limit, a stop, a failure) fails it, even when part of an answer came. */
export function taskOutcome(note: string | null, answer: string | null, max = 500): Outcome {
  if (note) return { done: false, reason: note.slice(0, max) };
  if (!answer) return { done: false, reason: "Finished without an answer." };
  const line = answer.trim().split("\n").find(Boolean) ?? "Answered.";
  return { done: true, result: line.length > max ? `${line.slice(0, max - 1)}…` : line };
}

type Held = { complete: (result?: string) => Promise<unknown>; fail: (reason: string) => Promise<unknown>; renew: (lease?: number) => Promise<unknown> };

/** Settles the held task, within a deadline. False if the claim was already lost, or the board was slow. */
export async function finishTask(held: Held, note: string | null, answer: string | null, ms = TASK_DEADLINE_MS): Promise<boolean> {
  const outcome = taskOutcome(note, answer);
  try {
    await within(() => (outcome.done ? held.complete(outcome.result) : held.fail(outcome.reason)), ms);
    return true;
  } catch {
    return false;
  }
}

/** What a renewal found: the lease's new end, or that the claim is over for good, or that this try just failed. */
export type Kept = { ok: true; until: string | undefined } | { ok: false; lost: boolean };

/** Keeps the claim from lapsing, within a deadline. `lost` says the board ended the claim, so renewing should stop. */
export async function keepTask(held: Held, ms = TASK_DEADLINE_MS): Promise<Kept> {
  try {
    const renewed = (await within(() => held.renew(LEASE_SECONDS), ms)) as { until?: string } | undefined;
    return { ok: true, until: renewed?.until };
  } catch (error) {
    return { ok: false, lost: claimLost(error) };
  }
}

/**
 * Runs the job's closing posts, then settles the task once, last. If the posts throw, the task is failed with that as
 * the reason (never completed), and the error still surfaces. With no `held` it only runs the posts.
 */
export async function closing<T>(posts: () => Promise<T>, held: Held | null, note: string | null, answer: string | null, ms = TASK_DEADLINE_MS): Promise<T> {
  let result: T;
  try {
    result = await posts();
  } catch (error) {
    if (held) await finishTask(held, "The result couldn't be posted.", null, ms);
    throw error;
  }
  if (held) await finishTask(held, note, answer, ms);
  return result;
}
