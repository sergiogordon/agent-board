/**
 * How an intake job shows on the Tasks tab. Plain Node, so tests can run it.
 *
 * Intake makes the posted thread a board task; the agent's job claims it when it starts running, and finishes
 * it when it ends. Every step here is best effort: the board's chat is the record, so a task that can't be made,
 * claimed or settled never stops or fails a job.
 */

import { createHmac } from "node:crypto";
import { INTAKE_LABEL } from "./intake.ts";

/** A hosted Vercel board gives a lease of 300 seconds at most, so the job asks for that and renews well inside it. */
export const LEASE_SECONDS = 300;

/** A claim is renewed once less than this is left of its lease, so a failed try can be retried a few times before it lapses. */
export const RENEW_BEFORE_MS = 150_000;

/**
 * Whether the claim is due for renewal: from the end of the lease the board last gave (`until`), not from a counter.
 * Without a usable `until` it falls back to the time since the claim was made, so a lease is never left to lapse.
 */
export function renewDue(until: string | undefined, now: number, claimedAt: number): boolean {
  const end = until ? Date.parse(until) : NaN;
  return Number.isNaN(end) ? now - claimedAt >= LEASE_SECONDS * 1000 - RENEW_BEFORE_MS : end - now <= RENEW_BEFORE_MS;
}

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

type Root = { id: string; re: string | null; by?: { actor?: string }; labels?: Record<string, string>; task?: { claim: unknown } };

/**
 * Whether this job's own task is there to claim: the asked message IS the thread's root, intake posted it as a task
 * (its label, and its author is the intake profile) and nobody holds it. Replies and later tags in a thread, and any
 * message someone merely labelled, never qualify, so a job can only ever hold the task made for its own request.
 */
export function ownTask(root: Root | undefined, job: string, profile: string | null): boolean {
  if (!root || !profile || root.id !== job || root.re !== null || !root.task || root.task.claim) return false;
  if (!root.labels?.[INTAKE_LABEL]) return false;
  const actor = root.by?.actor ?? "";
  return actor.slice(actor.indexOf("+") + 1).toLowerCase() === profile.toLowerCase() && actor.includes("+");
}

type Posting = { post: (channel: string, input: Input) => Promise<Posted>; reply: (thread: string, input: Input) => Promise<Posted>; tasks: { create: (channel: string, input: Input) => Promise<{ task: Posted }> } };
type Input = { id: string; text: string; labels: Record<string, string> };
type Posted = { id: string; re: string | null; channel: string };

/**
 * Posts an intake job. A new thread is made a task in the same write as its tagged message, so the task exists the
 * moment the watcher can see the job, and is bound to exactly this request. A reply to a thread is only a message: it
 * never makes or takes a task. If the task can't be made (slow or refused), the same message is posted plainly, under
 * the same id, and the job runs without a task.
 */
export async function postIntake(writer: Posting, where: { thread?: string | null; channel: string }, input: Input, ms = TASK_DEADLINE_MS): Promise<{ posted: Posted; task: boolean }> {
  if (where.thread) return { posted: await writer.reply(where.thread, input), task: false };
  try {
    const made = await within(() => writer.tasks.create(where.channel, input), ms);
    return { posted: made.task, task: true };
  } catch {
    return { posted: await writer.post(where.channel, input), task: false };
  }
}

/** A refusal that won't change by asking again: someone else's claim, a settled claim, no right, or no tasks here. */
export function definitive(error: unknown): boolean {
  const e = error as { code?: string; status?: number } | null;
  return ["task_claimed", "claim_lost", "task_not_owned", "no_tasks", "claim_not_held"].includes(e?.code ?? "") || e?.status === 403 || e?.status === 409;
}

/**
 * Claims the thread's task, trying a few times for a task not seen yet or a call that failed in passing. Each try has
 * its own deadline. A definitive refusal (someone else holds it, it is settled) returns at once. Null when there is
 * no task to claim, someone else holds it, or the board is slow.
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
      if (definitive(error)) return null;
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
 * Runs the job's closing, then settles the task once, last. `deliver` posts the result, `tidy` clears the status line.
 * If the result can't be posted the task is failed with that as the reason, never completed. If only the tidy fails,
 * the result is out, so the task still records how the job really ended. Either error still surfaces. With no `held`
 * it only runs the two.
 */
export async function closing<T>(deliver: () => Promise<T>, tidy: () => Promise<void>, held: Held | null, note: string | null, answer: string | null, ms = TASK_DEADLINE_MS): Promise<T> {
  let result: T;
  try {
    result = await deliver();
  } catch (error) {
    if (held) await finishTask(held, "The result couldn't be posted.", null, ms);
    throw error;
  }
  try {
    await tidy();
  } catch (error) {
    if (held) await finishTask(held, note, answer, ms);
    throw error;
  }
  if (held) await finishTask(held, note, answer, ms);
  return result;
}
