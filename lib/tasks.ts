/**
 * How an intake job shows on the Tasks tab. Dependency-free, so tests can run it in plain Node.
 *
 * Intake makes the posted thread a board task; the agent's job claims it when it starts running, and finishes
 * it when it ends. Every step here is best effort: the board's chat is the record, so a task that can't be made,
 * claimed or settled never stops or fails a job.
 */

/** How long a claim holds before the job renews it. Renewed every few minutes while the job runs. */
export const LEASE_SECONDS = 15 * 60;

/** What a claim answers: the proof a later step needs to act on it. */
export type Proof = { epoch: number; token: string };

/** The thread an intake post makes a task of: its root. */
export function taskTarget(posted: { id: string; re: string | null }): string {
  return posted.re ?? posted.id;
}

/** Makes the thread a task. False, never a throw, when the board refuses (such as a thread that's already one). */
export async function openTask(tasks: { create: (target: { re: string }) => Promise<unknown> }, posted: { id: string; re: string | null }): Promise<boolean> {
  try {
    await tasks.create({ re: taskTarget(posted) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Claims the thread's task, trying a few times: the watcher can start a job a moment before intake has finished
 * making the task. Null when there is no task to claim, or someone else holds it.
 */
export async function claimTask(
  claim: () => Promise<Proof>,
  tries = 3,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Proof | null> {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      const { epoch, token } = await claim();
      return { epoch, token };
    } catch {
      if (attempt + 1 < tries) await pause(1500);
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

/** Settles the held task. False if the claim was already lost (it lapsed, or someone canceled the task). */
export async function finishTask(held: Held, note: string | null, answer: string | null): Promise<boolean> {
  const outcome = taskOutcome(note, answer);
  try {
    if (outcome.done) await held.complete(outcome.result);
    else await held.fail(outcome.reason);
    return true;
  } catch {
    return false;
  }
}

/** Keeps the claim from lapsing. False if it already has. */
export async function keepTask(held: Held): Promise<boolean> {
  try {
    await held.renew(LEASE_SECONDS);
    return true;
  } catch {
    return false;
  }
}
