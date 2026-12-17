/**
 * The worker queue wired to the live site: the real store, the board, GitHub. The workflow's steps and the worker routes
 * call these; the rules they apply are in lib/queue.ts, lib/worker-api.ts and lib/worker-lane.ts, which tests cover.
 */
import { randomUUID } from "node:crypto";
import { AGENTS, type AgentKey, prompt, readEnv, type Line } from "./agents.ts";
import { hub } from "./board.ts";
import { githubToken, readEntries } from "./github-auth.ts";
import { configuredStore, claimSeconds } from "./queue-store.ts";
import type { Deps } from "./worker-api.ts";
import { laneOpen, offerJob, peek, queueKey, repoOf, takeBack, workerOutcome, workerModel, workerPrompt } from "./worker-lane.ts";
import { abandon, sweep } from "./queue.ts";


type Job = { agent: AgentKey; id: string; thread: string; channel: string; grant?: unknown };

/** The repository only if agents may read it: the owner's list, when there is one, still decides. */
export async function readTokenFor(repo: string): Promise<string | undefined> {
  const listed = readEntries(undefined, process.env);
  if (listed && !listed.includes(repo.toLowerCase())) return undefined;
  return githubToken({ repos: [repo] });
}

/** Everything the worker routes and the Workers panel need, or null while the queue is off. */
export function workerDeps(): Deps | null {
  const store = configuredStore(process.env);
  if (!store) return null;
  return {
    store,
    now: () => Date.now(),
    id: () => randomUUID(),
    readToken: readTokenFor,
    post: async (job, text) => {
      if (!job.statusLine) return;
      await hub.as(AGENTS[job.agent === "antigravity" ? "gemini" : job.agent as AgentKey].profile).edit(job.statusLine, text);
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

async function lines(agent: AgentKey, thread: string): Promise<Line[]> {
  const { message, replies } = await hub.as(AGENTS[agent].profile).thread(thread);
  return [message, ...replies].map((each) => ({ id: each.id, text: each.text, createdAt: each.createdAt, by: { actor: each.by.actor }, author: each.author, labels: each.labels }));
}

/** Whether this job should be offered to a worker: on, eligible, and one is online with room. Never throws: any trouble means Sandbox. */
export async function lane(input: Job): Promise<boolean> {
  try {
    return await laneOpen(configuredStore(process.env), input, process.env, Date.now());
  } catch (error) {
    console.error("The worker queue couldn't be read, so this job runs on Sandbox:", error instanceof Error ? error.message : "unknown error");
    return false;
  }
}

/** Puts the job in the queue with the prompt the Sandbox would have used. Returns how long it may wait, or null if it couldn't be queued. */
export async function offer(input: Job, status: string, notes: { notes: string } | null): Promise<number | null> {
  const store = configuredStore(process.env);
  if (!store) return null;
  try {
    const agent = AGENTS[input.agent];
    const thread = await lines(input.agent, input.thread);
    const asked = thread.find((line) => line.id === input.id)?.text;
    const model = workerModel(input, asked ?? "", process.env);
    if (model === null) return null;
    const text = workerPrompt(prompt({ agent, channel: input.channel, thread, asked: input.id, actors: await hub.as(agent.profile).actors(), env: readEnv(process.env), memory: notes ?? undefined }));
    const repo = repoOf([asked, thread[0]?.text]);
    await offerJob(store, input, status, text, repo, Date.now(), model);
    return claimSeconds(process.env);
  } catch (error) {
    console.error("The job couldn't be queued for a worker, so it runs on Sandbox:", error instanceof Error ? error.message : "unknown error");
    return null;
  }
}

export async function look(input: Job, stop: boolean) {
  const store = configuredStore(process.env);
  if (!store) return { state: "gone" as const, worker: "" };
  return peek(store, queueKey(input), stop, Date.now());
}

/** Takes back an unclaimed offer; claimed and finished jobs must be handled by the worker lane. */
export async function withdrawJob(input: Job): Promise<"withdrawn" | "claimed" | "finished" | "gone"> {
  const store = configuredStore(process.env);
  return store ? takeBack(store, queueKey(input), Date.now()) : "gone";
}

/** Reads the worker's result as a Sandbox-shaped answer and removes the job from the queue. */
export async function collectFromWorker(input: Job, state: "running" | "finished" | "lost", stopped: boolean) {
  const store = configuredStore(process.env);
  if (!store) return { run: undefined, note: "The worker queue isn't available, so the result was lost. Tag me again.", text: null };
  const key = queueKey(input);
  const now = Date.now();
  return store.update((s) => {
    sweep(s, now);
    const job = s.jobs[key] ?? { result: undefined, startedAt: undefined };
    const out = workerOutcome(job, state, stopped, now);
    // A job still out with a worker is ended here, so it can't be re-queued once nobody waits for it. Finished ones are pruned later.
    if (state !== "finished") abandon(s, key, now);
    const runner = s.workers[job.worker ?? ""]?.name ?? "PC worker";
    return { ...out, run: { runner, lane: input.agent === "claude" ? "gateway" : "subscription", model: job.model || "CLI default" } };
  });
}
