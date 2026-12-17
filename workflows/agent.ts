import { createHook, sleep } from "workflow";
import { type AgentKey, LIMITS } from "@/lib/agents";
import type { Progress } from "@/lib/review-loop";
import type { Run } from "@/lib/intake";
import type { Grant } from "@/lib/approval";
import * as job from "@/lib/agent-job";
import * as lane from "@/lib/worker-live";
import { type Kept, type Proof, renewDue } from "@/lib/tasks";

/** `grant` is set only for a job the owner approved on the site: write access, for that job alone. */
export type Job = { agent: AgentKey; id: string; thread: string; channel: string; reviewOrigin?: string; intake?: string; grant?: Grant };

/** One tag of an agent: queue, run in its sandbox, post the answer, stop the sandbox. */
export async function agentJob(input: Job) {
  "use workflow";

  const opened = await begin(input);
  if (!opened.status) return { outcome: opened.reason };
  const status = opened.status;
  // Set once the job holds its task, if it has one; `settled` once the task has been given its end.
  let proof: Proof | null = null;
  let settled = false;
  let executionDeadline: number | undefined;
  // Every exit settles the job's own task: it claims it then, if it hasn't yet, and gives it its end.
  const closeTask = async () => {
    const held = proof ?? (settled ? null : await claim(input));
    settled = true;
    proof = null;
    return held;
  };

  try {
    if (input.reviewOrigin && await stopping(input)) {
      await end(input, status, "Review stopped at the owner’s request.", null);
      return { outcome: "stopped" };
    }
    // A self-hosted worker, when one is online and takes the job in time. Otherwise (and whenever anything about it goes
    // wrong) the job carries on below, on Vercel Sandbox, exactly as it always has. See docs/worker-queue.md.
    if (await onWorkerOpen(input)) {
      const memory = await recall(input);
      const wait = await offer(input, status, memory.notes);
      if (wait !== null) {
        let taken = false;
        for (let waited = 0; ; waited += 5) {
          const stop = await stopping(input);
          const seen = await look(input, stop);
          executionDeadline = seen.deadline ?? executionDeadline;
          if (seen.state !== "queued") {
            taken = seen.state === "claimed" || seen.state === "finished";
            break;
          }
          if (stop || waited >= wait) {
            const withdrawn = await withdraw(input);
            taken = withdrawn === "claimed" || withdrawn === "finished";
            if (stop && !taken) {
              await end(input, status, "Stopped before starting.", null, undefined, await closeTask());
              return { outcome: "stopped" };
            }
            break;
          }
          await sleep("5s");
        }
        if (taken) {
          const done = await onWorker(input, status, wait);
          executionDeadline = done.deadline ?? executionDeadline;
          if (done.answer) {
            await end(input, status, done.answer.note, done.answer.text, done.answer.full, await closeTask(), done.answer.run);
            if (done.answer.text) await remember(input, done.answer.text);
            return { outcome: done.answer.note ?? "answered" };
          }
          // The worker went away for good: the job starts over on Sandbox.
          await note(input, status, "The worker went away, so this is running on Sandbox instead.");
        }
      }
    }

    // One job at a time per agent: its jobs share a sandbox and a login. The run's end frees the lock.
    for (let waited = 0; ; waited += 20) {
      const lock = createHook({ token: `${input.agent}:lock` });
      if (!(await lock.getConflict())) break;
      if (waited >= LIMITS.queueSeconds) {
        await end(input, status, "I waited an hour for another job to finish and gave up. Tag me again.", null, undefined, await closeTask());
        return { outcome: "queue timeout" };
      }
      if (waited === 0) await note(input, status, "Queued behind another job.");
      if (await stopping(input)) {
        await end(input, status, "Stopped before starting.", null, undefined, await closeTask());
        return { outcome: "stopped" };
      }
      await sleep("20s");
    }

    try {
      // The ticket deadline comes from here, in the run, and is passed to every step: nothing in the sandbox can move it.
      if (executionDeadline !== undefined && Date.now() >= executionDeadline) {
        await end(input, status, "Stopped at the 30-minute limit.", null, undefined, await closeTask());
        return { outcome: "timeout" };
      }
      const began = executionDeadline === undefined ? Math.floor(Date.now() / 1000) : Math.floor(executionDeadline / 1000) - LIMITS.jobSeconds;
      const memory = await recall(input);
      const launched = await launch(input, status, began, memory.notes);
      // Held from here, once the job has started, so none of the lease goes on the queue, recall or launch.
      proof = await claim(input);
      let claimedAt = Date.now();
      if (!launched.ok) {
        await end(input, status, launched.reason, null, undefined, await closeTask());
        return { outcome: "not started" };
      }
      const run = { runner: "Vercel Sandbox", model: launched.model || "CLI default" };
      await note(input, status, `${input.agent} · ${run.model} · ${run.runner}\n` + (memory.failed ? 'On it, without shared memory: Notion couldn\'t be read. Reply "stop" to end this.' : 'On it. Reply "stop" to end this.'));

      let state = "running";
      // Renewed from the end of the lease the board last gave, until the board says the claim is over. A try that failed
      // in passing stays due, and is made again on the next pass while lease time remains.
      let stopped = false;
      // The agent is stopped from inside at the time limit; this is the backstop.
      for (let waited = 0; state === "running" && waited < LIMITS.jobSeconds + 120; ) {
        const pause = waited < 60 ? 5 : 15;
        await sleep(pause * 1000);
        waited += pause;
        if (proof && renewDue(proof.until, Date.now(), claimedAt)) {
          const kept = await renew(input, proof);
          if (kept.ok) {
            proof = { ...proof, until: kept.until ?? proof.until };
            claimedAt = Date.now();
          } else if (kept.lost) {
            // The board ended the claim: stop renewing, and leave nothing to settle or claim again.
            proof = null;
            settled = true;
          }
        }
        if (!stopped && (await stopping(input))) stopped = await halt(input);
        state = await check(input, status, began);
      }
      const answer = await collect(input, state, stopped);
      // The task is settled once: a later failure in this run must not write a second terminal state.
      await end(input, status, answer.note, answer.text, answer.full, await closeTask(), run);
      if (answer.text) await remember(input, answer.text);
      return { outcome: answer.note ?? "answered" };
    } finally {
      await shutDown(input);
    }
  } catch (error) {
    await end(input, status, "Something went wrong on the site's side and I couldn't finish. The run's log has the details.", null, undefined, await closeTask().catch(() => null));
    throw error;
  }
}

/**
 * A job a worker holds: keeps the board task claimed, passes a person's stop on, and waits for the worker's result. A
 * lease that lapses puts the job back in the queue; it gets the same short wait for another worker, and past that the
 * answer is null and the caller runs the job on Sandbox.
 */
async function onWorker(input: Job, status: string, wait: number): Promise<{ answer: { note: string | null; text: string | null; full?: string; run?: Run } | null; deadline?: number }> {
  let proof: Proof | null = await claim(input);
  let claimedAt = Date.now();
  await note(input, status, 'On it, on a worker. Reply "stop" to end this.');
  let state: "queued" | "claimed" | "finished" | "lost" | "gone" = "claimed";
  let stopped = false;
  let requeuedFor = 0;
  let waited = 0;
  let deadline: number | undefined;
  while (waited < LIMITS.jobSeconds + 120) {
    const pause = waited < 60 ? 5 : 15;
    await sleep(pause * 1000);
    waited += pause;
    if (proof && renewDue(proof.until, Date.now(), claimedAt)) {
      const kept = await renew(input, proof);
      if (kept.ok) {
        proof = { ...proof, until: kept.until ?? proof.until };
        claimedAt = Date.now();
      } else if (kept.lost) proof = null;
    }
    const stop = await stopping(input);
    if (stop) stopped = true;
    const seen = await look(input, stop);
    deadline = seen.deadline ?? deadline;
    state = seen.state;
    if (state === "finished" || state === "gone") break;
    if (state === "lost") break;
    if (state === "queued") {
      requeuedFor += pause;
      if (stopped || requeuedFor >= wait) {
        const withdrawn = await withdraw(input);
        if (withdrawn === "finished") { state = "finished"; break; }
        if (withdrawn !== "claimed") return { answer: stopped ? { note: "Stopped before starting.", text: null } : null, deadline };
      }
    } else requeuedFor = 0;
  }
  if (state === "lost" || state === "gone" || (state === "queued" && !stopped)) {
    // Ended without a result. A person's stop is an answer; anything else starts over on Sandbox.
    if (stopped) return { answer: await collectWorker(input, "lost", true) };
    await collectWorker(input, "lost", false);
    return { answer: null, deadline };
  }
  // Still running past the limit: ask the worker to stop, give it a moment to say so, then take what there is.
  if (state === "claimed") {
    await look(input, true);
    for (let more = 0; more < 6 && state === "claimed"; more += 1) {
      await sleep("5s");
      state = (await look(input, true)).state;
    }
  }
  return { answer: await collectWorker(input, state === "finished" ? "finished" : "running", stopped) };
}

/** Posts how the job ended, then tells an outside caller that started it, if any. */
async function end(input: Job, status: string, text: string | null, answer: string | null, full?: string, proof: Proof | null = null, run?: Run) {
  const posted = await settle(input, status, text, answer, proof, run, full);
  let progress: Progress | undefined;
  if (posted && answer) {
    try {
      progress = await review(input, posted, full ?? answer, text);
    } catch {
      // The result is already settled. Preserve it and its approval link even
      // when dispatch or posting the notice exhausted the step retries.
      const reason = "The board could not confirm the review follow-up. Check the thread before retrying.";
      progress = { followUp: [], reason };
      await note(input, status, reason).catch(() => {});
    }
  }
  // The caller gets the whole answer even when the board's copy was cut short.
  await report(input, text, full ?? answer, posted, run, progress);
}

async function begin(input: Job) {
  "use step";
  return job.begin(input);
}

/** Never fails the job: no task, or one someone else holds, just means the Tasks tab doesn't show it. */
async function claim(input: Job): Promise<Proof | null> {
  "use step";
  return job.claim(input);
}

async function renew(input: Job, proof: Proof): Promise<Kept> {
  "use step";
  return job.renew(input, proof);
}

async function note(input: Job, status: string, text: string) {
  "use step";
  await job.note(input, status, text);
}

async function stopping(input: Job) {
  "use step";
  return job.stopping(input);
}

/** Never fails the job: if Notion can't be read, the job starts without notes and says so. */
async function recall(input: Job): Promise<{ notes: { notes: string } | null; failed: boolean }> {
  "use step";
  try {
    return { notes: await job.recall(input), failed: false };
  } catch (error) {
    console.error("Agent memory couldn't be read:", error instanceof Error ? error.message : "unknown error");
    return { notes: null, failed: true };
  }
}

async function launch(input: Job, status: string, began: number, memory: { notes: string } | null) {
  "use step";
  return job.launch(input, status, began, memory);
}

/** Never fails the job: the answer is already on the board, which is the record. */
async function remember(input: Job, answer: string) {
  "use step";
  try {
    await job.remember(input, answer);
  } catch (error) {
    console.error("Agent memory couldn't be written:", error instanceof Error ? error.message : "unknown error");
  }
}

async function check(input: Job, status: string, began: number) {
  "use step";
  return job.check(input, status, began);
}

async function halt(input: Job) {
  "use step";
  await job.halt(input);
  return true;
}

async function collect(input: Job, state: string, stopped: boolean) {
  "use step";
  return job.collect(input, state, stopped);
}

async function settle(input: Job, status: string, text: string | null, answer: string | null, proof: Proof | null, run?: Run, full?: string) {
  "use step";
  return job.settle(input, status, text, answer, proof, run, full);
}

async function review(input: Job, posted: string, answer: string, note: string | null): Promise<Progress> {
  "use step";
  return job.review(input, posted, answer, note);
}

/** Never fails the job: the answer is already on the board, which is the record. */
async function report(input: Job, text: string | null, answer: string | null, answerId: string | null, run?: Run, progress?: Progress) {
  "use step";
  try {
    await job.report(input, text, answer, answerId, run, progress);
  } catch (error) {
    console.error("The intake report couldn't be sent:", error instanceof Error ? error.message : "unknown error");
  }
}

async function shutDown(input: Job) {
  "use step";
  await job.shutDown(input);
}

/** Never fails the job: any trouble with the queue just means Sandbox. */
async function onWorkerOpen(input: Job): Promise<boolean> {
  "use step";
  return lane.lane(input);
}

async function offer(input: Job, status: string, notes: { notes: string } | null): Promise<number | null> {
  "use step";
  return lane.offer(input, status, notes);
}

async function look(input: Job, stop: boolean) {
  "use step";
  return lane.look(input, stop);
}

async function withdraw(input: Job) {
  "use step";
  return lane.withdrawJob(input);
}

async function collectWorker(input: Job, state: "running" | "finished" | "lost", stopped: boolean) {
  "use step";
  return lane.collectFromWorker(input, state, stopped);
}
