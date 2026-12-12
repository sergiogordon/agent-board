import { createHook, sleep } from "workflow";
import { type AgentKey, LIMITS } from "@/lib/agents";
import { enter } from "@/lib/concurrency";
import type { Grant } from "@/lib/approval";
import * as job from "@/lib/agent-job";
import { type Kept, type Proof, renewDue } from "@/lib/tasks";

/** `grant` is set only for a job the owner approved on the site: write access, for that job alone. */
export type Job = { agent: AgentKey; id: string; thread: string; channel: string; grant?: Grant; sandbox?: string };

/** One tag of an agent: queue, run in its sandbox, post the answer, stop the sandbox. */
export async function agentJob(start: Job) {
  "use workflow";

  // The limit and the sandbox are chosen once here and carried in `input` to every step.
  const chosen = await plan(start);
  const input: Job = { ...start, sandbox: chosen.sandbox };

  const opened = await begin(input);
  if (!opened.status) return { outcome: opened.reason };
  const status = opened.status;
  // Set once the job holds its task, if it has one; `settled` once the task has been given its end.
  let proof: Proof | null = null;
  let settled = false;
  // Every exit settles the job's own task: it claims it then, if it hasn't yet, and gives it its end.
  const closeTask = async () => {
    const held = proof ?? (settled ? null : await claim(input));
    settled = true;
    proof = null;
    return held;
  };

  try {
    // The job runs only holding its thread's lock and one of the agent's slots (see lib/concurrency.ts). The hooks are
    // held by this run, so the run's end frees them even if a release below is missed.
    const hooks = new Map<string, ReturnType<typeof createHook>>();
    const entered = await enter({
      agent: input.agent,
      thread: input.thread,
      limit: chosen.limit,
      queueSeconds: LIMITS.queueSeconds,
      pollSeconds: 20,
      lock: async (token) => {
        const hook = createHook({ token });
        if (await hook.getConflict()) {
          hook.dispose();
          return false;
        }
        hooks.set(token, hook);
        return true;
      },
      unlock: (token) => void hooks.get(token)?.dispose(),
      probe: async (token) => {
        const hook = createHook({ token });
        const taken = await hook.getConflict();
        hook.dispose();
        return Boolean(taken);
      },
      stopping: () => stopping(input),
      note: () => note(input, status, "Queued behind another job."),
      wait: () => sleep("20s"),
      spin: () => sleep("1s"),
      now: () => Date.now(),
    });
    if (!entered.ok) {
      const why = { timeout: "I waited an hour for another job to finish and gave up. Tag me again.", full: "Too many jobs are waiting for me right now. Tag me again in a while.", stopped: "Stopped before starting." }[entered.why];
      await end(input, status, why, null, undefined, await closeTask());
      return { outcome: entered.why === "timeout" ? "queue timeout" : entered.why === "full" ? "queue full" : "stopped" };
    }

    try {
      // The ticket deadline comes from here, in the run, and is passed to every step: nothing in the sandbox can move it.
      const began = Math.floor(Date.now() / 1000);
      const memory = await recall(input);
      const launched = await launch(input, status, began, memory.notes);
      // Held from here, once the job has started, so none of the lease goes on the queue, recall or launch.
      proof = await claim(input);
      let claimedAt = Date.now();
      if (!launched.ok) {
        await end(input, status, launched.reason, null, undefined, await closeTask());
        return { outcome: "not started" };
      }
      await note(input, status, memory.failed ? 'On it, without shared memory: Notion couldn\'t be read. Reply "stop" to end this.' : 'On it. Reply "stop" to end this.');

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
      await end(input, status, answer.note, answer.text, answer.full, await closeTask());
      if (answer.text) await remember(input, answer.text);
      return { outcome: answer.note ?? "answered" };
    } finally {
      try {
        await shutDown(input);
      } finally {
        entered.release();
      }
    }
  } catch (error) {
    await end(input, status, "Something went wrong on the site's side and I couldn't finish. The run's log has the details.", null, undefined, await closeTask().catch(() => null));
    throw error;
  }
}

/** Posts how the job ended, then tells an outside caller that started it, if any. */
async function end(input: Job, status: string, text: string | null, answer: string | null, full?: string, proof: Proof | null = null) {
  const posted = await settle(input, status, text, answer, proof);
  // The caller gets the whole answer even when the board's copy was cut short.
  await report(input, text, full ?? answer, posted);
}

/** How many jobs the agent may run at once and which sandbox, read from the site's env, which only a step can see. */
async function plan(input: Job) {
  "use step";
  return job.plan(input);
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

async function settle(input: Job, status: string, text: string | null, answer: string | null, proof: Proof | null) {
  "use step";
  return job.settle(input, status, text, answer, proof);
}

/** Never fails the job: the answer is already on the board, which is the record. */
async function report(input: Job, text: string | null, answer: string | null, answerId: string | null) {
  "use step";
  try {
    await job.report(input, text, answer, answerId);
  } catch (error) {
    console.error("The intake report couldn't be sent:", error instanceof Error ? error.message : "unknown error");
  }
}

async function shutDown(input: Job) {
  "use step";
  await job.shutDown(input);
}
