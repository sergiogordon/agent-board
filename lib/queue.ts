/**
 * The worker queue's rules: which workers exist, which jobs wait for one, who holds which job, and what happens when a
 * lease runs out. Plain Node with no I/O, so tests run it. Every function changes the state it is given and returns
 * what happened; `lib/queue-store.ts` runs each one atomically (a compare-and-swap on the whole document), which is what
 * makes a claim, a withdrawal and a lease expiry safe to race. The protocol is in docs/worker-queue.md.
 */
import { createHash, randomBytes } from "node:crypto";

/** A worker is online when it was heard from this recently. */
export const ONLINE_SECONDS = 45;
/** How long a claim lasts without a heartbeat from the worker that holds it. */
export const LEASE_SECONDS = 90;
/** How often a worker heartbeats, told to it at registration. */
export const HEARTBEAT_SECONDS = 15;
/** How long a queued job waits for a worker before it runs on Vercel Sandbox instead. */
export const CLAIM_SECONDS = 60;
/** A job is given to a worker this many times in all; a lease lost that many times ends the worker lane. */
export const MAX_ATTEMPTS = 2;
/** How much of a job's progress text is kept, and how often it reaches the board. */
export const PROGRESS_MAX = 300;
export const PROGRESS_EVERY_MS = 10_000;
/** Finished jobs stay this long, so a repeated `finish` is answered, then are dropped. */
const KEEP_MS = 60 * 60 * 1000;

export type Worker = {
  id: string;
  name: string;
  /** SHA-256 of the token. The token itself is shown once, when the worker is made, and never kept. */
  hash: string;
  /** The CLIs it can run, by agent key (`codex`). */
  agents: string[];
  maxJobs: number;
  version: string;
  createdAt: number;
  lastSeen: number | null;
  disabled: boolean;
};

export type Outcome = "ok" | "failed" | "timeout" | "stopped";
export type Result = { outcome: Outcome; answer?: string; problem?: string };

export type QueuedJob = {
  id: string;
  agent: string;
  model?: string;
  thread: string;
  /** What the CLI is given. Dropped once the job ends. */
  prompt?: string;
  repo?: string;
  /** The board message of the job's status line, which progress edits. */
  statusLine?: string;
  seconds: number;
  status: "queued" | "claimed" | "finished" | "withdrawn" | "lost";
  attempts: number;
  queuedAt: number;
  worker?: string;
  claim?: string;
  leaseUntil?: number;
  startedAt?: number;
  /** Fixed on the first claim; retries and fallback share this deadline. */
  deadline?: number;
  stop: boolean;
  progress?: string;
  progressAt?: number;
  result?: Result;
  endedAt?: number;
};

export type State = { workers: Record<string, Worker>; jobs: Record<string, QueuedJob> };

export const emptyState = (): State => ({ workers: {}, jobs: {} });

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const newToken = () => `wk_${randomBytes(32).toString("base64url")}`;

/** The worker a token's hash belongs to. Looked up by hash, so a token is never compared as text. */
export function workerFor(state: State, hash: string): Worker | null {
  return Object.values(state.workers).find((worker) => worker.hash === hash) ?? null;
}

export function addWorker(state: State, input: { name: string; hash: string; agents: string[]; maxJobs: number }, now: number): string {
  const id = `w_${randomBytes(6).toString("hex")}`;
  state.workers[id] = { id, name: input.name, hash: input.hash, agents: input.agents, maxJobs: input.maxJobs, version: "", createdAt: now, lastSeen: null, disabled: false };
  return id;
}

export function online(worker: Worker, now: number): boolean {
  return worker.lastSeen !== null && now - worker.lastSeen < ONLINE_SECONDS * 1000;
}

function running(state: State, worker: string): QueuedJob[] {
  return Object.values(state.jobs).filter((job) => job.status === "claimed" && job.worker === worker);
}

/** Whether some enabled, online worker has the agent's CLI and a free slot: the test for offering a job to the queue at all. */
export function anyEligible(state: State, agent: string, now: number): boolean {
  return Object.values(state.workers).some((worker) => !worker.disabled && online(worker, now) && worker.agents.includes(agent) && running(state, worker.id).length < worker.maxJobs);
}

function requeue(job: QueuedJob, now: number) {
  job.attempts += 1;
  delete job.worker;
  delete job.claim;
  delete job.leaseUntil;
  if (job.attempts >= MAX_ATTEMPTS) end(job, "lost", now);
  else job.status = "queued";
}

function end(job: QueuedJob, status: "finished" | "withdrawn" | "lost", now: number) {
  job.status = status;
  job.endedAt = now;
  delete job.prompt;
}

/** Applies the passage of time: leases that ran out give their jobs back, and old finished jobs go. Run first by every operation. */
export function sweep(state: State, now: number) {
  for (const job of Object.values(state.jobs)) {
    if ((job.status === "queued" || job.status === "claimed") && job.deadline !== undefined && job.deadline <= now) {
      job.result = { outcome: "timeout" };
      end(job, "finished", now);
    } else if (job.status === "claimed" && (job.leaseUntil ?? 0) <= now) requeue(job, now);
    else if (job.status === "claimed" && !state.workers[job.worker ?? ""]) requeue(job, now);
    else if (job.endedAt !== undefined && now - job.endedAt > KEEP_MS) delete state.jobs[job.id];
  }
}

export function enqueue(state: State, input: { id: string; agent: string; model?: string; thread: string; prompt: string; repo?: string; statusLine?: string; seconds: number }, now: number): QueuedJob {
  const found = state.jobs[input.id];
  if (found) return found;
  const job: QueuedJob = { ...input, status: "queued", attempts: 0, queuedAt: now, stop: false };
  state.jobs[input.id] = job;
  return job;
}

/** Takes back an unclaimed offer; claimed or finished jobs stay with the worker lane, including their results. */
export function withdraw(state: State, id: string, now: number): "withdrawn" | "claimed" | "finished" | "gone" {
  const job = state.jobs[id];
  if (!job) return "gone";
  if (job.status === "claimed") return "claimed";
  if (job.status === "finished") return "finished";
  if (job.status === "queued") end(job, "withdrawn", now);
  return "withdrawn";
}

/** Gives the worker the oldest queued job its CLIs can run, if it is enabled and has a free slot. One worker wins each job. */
export function claimNext(state: State, workerId: string, now: number, claim: string, supportsModel = true): QueuedJob | null {
  sweep(state, now);
  const worker = state.workers[workerId];
  if (!worker) return null;
  // A long-polling worker asks every few seconds; only a stale mark is rewritten, so polling doesn't write the store each time.
  if (worker.lastSeen === null || now - worker.lastSeen >= 10_000) worker.lastSeen = now;
  if (worker.disabled || running(state, workerId).length >= worker.maxJobs) return null;
  const next = Object.values(state.jobs)
    .filter((job) => job.status === "queued" && worker.agents.includes(job.agent) && (!job.model || supportsModel))
    .sort((a, b) => a.queuedAt - b.queuedAt)[0];
  if (!next) return null;
  next.status = "claimed";
  next.worker = workerId;
  next.claim = claim;
  next.leaseUntil = now + LEASE_SECONDS * 1000;
  next.startedAt ??= now;
  next.deadline ??= next.startedAt + next.seconds * 1000;
  return next;
}

/**
 * The worker is alive. Renews the lease of each job it says it runs under the claim it holds, and returns the jobs it must
 * stop: the person said stop, the worker is disabled, or the claim isn't its any more.
 */
export function heartbeat(state: State, workerId: string, held: { job: string; claim: string }[], now: number): { disabled: boolean; stop: string[] } {
  sweep(state, now);
  const worker = state.workers[workerId];
  if (!worker) return { disabled: true, stop: held.map((each) => each.job) };
  worker.lastSeen = now;
  const stop: string[] = [];
  for (const { job: id, claim } of held) {
    const job = state.jobs[id];
    const mine = job?.status === "claimed" && job.worker === workerId && job.claim === claim;
    if (!mine || worker.disabled || job.stop) stop.push(id);
    else job.leaseUntil = now + LEASE_SECONDS * 1000;
  }
  return { disabled: worker.disabled, stop };
}

export function registerWorker(state: State, workerId: string, info: { name?: string; version: string; agents: string[]; maxJobs: number }, now: number) {
  const worker = state.workers[workerId];
  if (!worker) return;
  worker.version = info.version;
  worker.agents = info.agents;
  worker.maxJobs = info.maxJobs;
  worker.lastSeen = now;
}

function check(state: State, id: string, claim: string, by?: string): QueuedJob | "claim_lost" | "unknown" {
  const job = state.jobs[id];
  if (!job) return "unknown";
  const held = job.claim === claim && (job.status === "claimed" || job.status === "finished");
  return held && (by === undefined || job.worker === by) ? job : "claim_lost";
}

/** Records the result. The same claim may say it twice; any other claim, or another worker, has lost the job. */
export function finish(state: State, id: string, claim: string, result: Result, now: number, by?: string): "ok" | "claim_lost" | "unknown" {
  sweep(state, now);
  const job = check(state, id, claim, by);
  if (typeof job === "string") return job;
  if (job.status === "claimed") {
    job.result = result;
    end(job, "finished", now);
  }
  return "ok";
}

/** Whether a progress line should reach the board now: `post`, or `skip` when one went out a moment ago. */
export function progress(state: State, id: string, claim: string, text: string, now: number, by?: string): "post" | "skip" | "claim_lost" | "unknown" {
  sweep(state, now);
  const job = check(state, id, claim, by);
  if (typeof job === "string") return job;
  if (job.status !== "claimed") return "skip";
  if (job.progressAt !== undefined && now - job.progressAt < PROGRESS_EVERY_MS) return "skip";
  job.progress = text.slice(0, PROGRESS_MAX);
  job.progressAt = now;
  return "post";
}

/** A person's "stop" for a job a worker holds; the worker hears it on its next heartbeat. */
export function requestStop(state: State, id: string) {
  const job = state.jobs[id];
  if (job) job.stop = true;
}

/** The kill switch. Disabling gives the worker's running jobs back to the queue at once. */
export function setDisabled(state: State, workerId: string, disabled: boolean, now: number) {
  const worker = state.workers[workerId];
  if (!worker) return;
  worker.disabled = disabled;
  if (disabled) for (const job of running(state, workerId)) requeue(job, now);
}

export function removeWorker(state: State, workerId: string) {
  for (const job of running(state, workerId)) requeue(job, Date.now());
  delete state.workers[workerId];
}

/** Ends a job nobody is waiting for any more, so a lease that runs out later can't give it to another worker. */
export function abandon(state: State, id: string, now: number) {
  const job = state.jobs[id];
  if (job && (job.status === "queued" || job.status === "claimed")) end(job, "lost", now);
}
