/**
 * What the board does when a worker calls it, and when the board's own Workers panel manages workers. Plain Node with its
 * outside reach (store, clock, GitHub, the board's status line) passed in, so tests run it; app/api/worker/* and
 * app/api/workers/* only read the request and hand it here. The protocol is in docs/worker-queue.md.
 */
import { redact } from "./agents.ts";
import {
  addWorker,
  claimNext,
  finish,
  heartbeat,
  HEARTBEAT_SECONDS,
  LEASE_SECONDS,
  online,
  type Outcome,
  type State,
  progress,
  PROGRESS_MAX,
  type QueuedJob,
  registerWorker,
  removeWorker,
  setDisabled,
  sweep,
  hashToken,
  newToken,
  workerFor,
} from "./queue.ts";
import { claimSeconds, type QueueStore } from "./queue-store.ts";

/** The agents a worker may say it can run. v1: Codex only (see docs/worker-queue.md on Antigravity). */
export const WORKER_AGENTS = ["codex","antigravity","claude"];
export const MAX_WORKERS = 10;
const MAX_ANSWER = 60_000;
const MAX_PROBLEM = 600;
const MAX_WAIT = 25;

export type Deps = {
  store: QueueStore;
  now: () => number;
  id: () => string;
  /** A short-lived, read-only GitHub token for one repository, or undefined. May throw: that means none. */
  readToken: (repo: string) => Promise<string | undefined>;
  /** Shows a worker's progress on the job's status line. */
  post: (job: { id: string; agent: string; statusLine?: string }, text: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
};

type Reply = { status: number; body: Record<string, unknown> };
const reply = (status: number, body: Record<string, unknown>): Reply => ({ status, body });
const refused = () => reply(401, { error: "Not allowed." });
const bad = (error: string) => reply(400, { error });
const lost = () => reply(409, { error: "This job is no longer yours. Stop it.", code: "claim_lost" });

const text = (value: unknown, max: number): string | null => (typeof value === "string" && value.length <= max ? value : null);
const object = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** The agents list a worker declares: only known CLIs, each once. Null if anything else is in it. */
function agentsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > WORKER_AGENTS.length) return null;
  if (!value.every((each) => typeof each === "string" && WORKER_AGENTS.includes(each))) return null;
  return [...new Set(value as string[])];
}

const jobsOf = (value: unknown): { job: string; claim: string }[] | null => {
  if (!Array.isArray(value) || value.length > 16) return null;
  const out: { job: string; claim: string }[] = [];
  for (const each of value) {
    const { job, claim } = object(each);
    if (typeof job !== "string" || typeof claim !== "string" || job.length > 200 || claim.length > 200) return null;
    out.push({ job, claim });
  }
  return out;
};

/** What a worker is given for a job. The token is minted now and never kept in the queue. */
async function handOver(deps: Deps, job: QueuedJob) {
  let readToken: string | undefined;
  if (job.repo) readToken = await deps.readToken(job.repo).catch(() => undefined);
  const now = deps.now();
  const seconds = Math.max(0, Math.floor(((job.deadline ?? now + job.seconds * 1000) - now) / 1000));
  const leaseSeconds = Math.max(0, ((job.leaseUntil ?? now) - now) / 1000);
  return { id: job.id, claim: job.claim, agent: job.agent, ...(job.model ? { model: job.model } : {}), prompt: job.prompt, ...(job.repo ? { repo: job.repo } : {}), ...(readToken ? { readToken } : {}), seconds, leaseSeconds };
}

type WorkerCall = { op: string; token: string | null; body: unknown; job?: string };

export async function handleWorker(deps: Deps, call: WorkerCall): Promise<Reply> {
  if (!call.token) return refused();
  const hash = hashToken(call.token);
  const claimId = call.op === "claim" ? deps.id() : "";
  const result = await deps.store.update((state) => {
    const worker = workerFor(state, hash);
    return worker ? applyCall(state, worker.id, deps, call, claimId) : refused();
  });
  // A CAS retry must never repeat an external side effect or sleep inside the update.
  return typeof result === "function" ? result() : result;
}

function applyCall(state: State, id: string, deps: Deps, call: WorkerCall, claimId: string): Reply | (() => Promise<Reply>) {
  const body = object(call.body);

  switch (call.op) {
    case "register": {
      const agents = agentsOf(body.agents);
      const version = text(body.version, 40);
      const name = text(body.name ?? "", 60);
      const maxJobs = body.maxJobs;
      if (!agents || version === null || name === null) return bad("Send agents, version and maxJobs.");
      if (typeof maxJobs !== "number" || !Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > 8) return bad("maxJobs must be 1 to 8.");
      registerWorker(state, id, { version, agents, maxJobs }, deps.now());
      return reply(200, { worker: id, claimSeconds: claimSeconds(process.env), leaseSeconds: LEASE_SECONDS, heartbeatSeconds: HEARTBEAT_SECONDS });
    }
    case "heartbeat": {
      const running = jobsOf(body.running ?? []);
      if (!running) return bad("running must be a list of { job, claim }.");
      const beat = heartbeat(state, id, running, deps.now());
      return reply(200, beat);
    }
    case "claim": {
      const job = claimNext(state, id, deps.now(), claimId, body.supportsModel === true);
      if (job) {
        const claimed = { ...job };
        return async () => reply(200, { job: await handOver(deps, claimed) });
      }
      const disabled = state.workers[id].disabled;
      // Leave time for the next request to pick up an offer made during this hold.
      const wait = typeof body.wait === "number" ? Math.min(MAX_WAIT, claimSeconds(process.env) / 2, body.wait) : 0;
      return async () => {
        if (!disabled && wait > 0) await deps.sleep(wait * 1000);
        return reply(200, { job: null, disabled });
      };
    }
    case "progress": {
      const claim = text(body.claim, 200);
      const line = text(body.text, 2000);
      if (!call.job || claim === null || line === null) return bad("Send claim and text.");
      const verdict = progress(state, call.job, claim, redact(line).replace(/\s+/g, " ").trim().slice(0, PROGRESS_MAX), deps.now(), id);
      const job = state.jobs[call.job];
      if (verdict === "claim_lost") return lost();
      if (verdict === "unknown" || !job) return reply(404, { error: "No such job." });
      if (verdict === "post") {
        const target = { id: job.id, agent: job.agent, statusLine: job.statusLine };
        const message = `${job.agent} · ${job.model || "CLI default"} · ${state.workers[id].name} — ${job.progress ?? ""}\nReply "stop" to end this.`;
        return async () => {
          await deps.post(target, message).catch(() => {});
          return reply(200, { ok: true });
        };
      }
      return reply(200, { ok: true });
    }
    case "finish": {
      const claim = text(body.claim, 200);
      const outcome = body.outcome;
      if (!call.job || claim === null || !["ok", "failed", "timeout", "stopped"].includes(String(outcome))) return bad("Send claim and outcome.");
      const answer = body.answer === undefined ? "" : text(body.answer, MAX_ANSWER);
      const problem = body.problem === undefined ? "" : text(body.problem, MAX_PROBLEM);
      if (answer === null || problem === null) return bad("The answer or problem is too long.");
      const verdict = finish(state, call.job, claim, { outcome: outcome as Outcome, answer: redact(answer), problem: redact(problem) }, deps.now(), id);
      if (verdict === "claim_lost") return lost();
      if (verdict === "unknown") return reply(404, { error: "No such job." });
      return reply(200, { ok: true });
    }
    default:
      return reply(404, { error: "No such call." });
  }
}

/** One worker as the Workers panel shows it. The token and its hash never appear. */
export type WorkerRow = { id: string; name: string; agents: string[]; maxJobs: number; version: string; disabled: boolean; online: boolean; lastSeen: number | null; jobs: { id: string; agent: string; thread: string; startedAt: number | null }[] };

export async function workersView(deps: Deps): Promise<WorkerRow[]> {
  const now = deps.now();
  return deps.store.update((state) => {
    sweep(state, now);
    return Object.values(state.workers)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((worker) => ({
        id: worker.id,
        name: worker.name,
        agents: worker.agents,
        maxJobs: worker.maxJobs,
        version: worker.version,
        disabled: worker.disabled,
        online: online(worker, now),
        lastSeen: worker.lastSeen,
        jobs: Object.values(state.jobs)
          .filter((job) => job.status === "claimed" && job.worker === worker.id)
          .map((job) => ({ id: job.id, agent: job.agent, thread: job.thread, startedAt: job.startedAt ?? null })),
      }));
  });
}

/** Makes a worker and its token, shown once to the person making it. */
export async function createWorker(deps: Deps, input: { name?: unknown; agents?: unknown; maxJobs?: unknown }): Promise<{ id: string; token: string } | { problem: string }> {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!/^[\w .-]{1,60}$/.test(name)) return { problem: "Give the worker a name of letters, numbers, spaces, dots and dashes." };
  const agents = agentsOf(input.agents);
  if (!agents || agents.length === 0) return { problem: `Pick at least one of: ${WORKER_AGENTS.join(", ")}.` };
  const maxJobs = input.maxJobs ?? 1;
  if (typeof maxJobs !== "number" || !Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > 8) return { problem: "Jobs at once must be 1 to 8." };
  const token = newToken();
  const hash = hashToken(token);
  const made = await deps.store.update((state) => (Object.keys(state.workers).length >= MAX_WORKERS ? null : addWorker(state, { name, hash, agents, maxJobs }, deps.now())));
  return made ? { id: made, token } : { problem: `There can be at most ${MAX_WORKERS} workers.` };
}

export async function setWorkerDisabled(deps: Deps, id: string, disabled: boolean): Promise<void> {
  await deps.store.update((state) => setDisabled(state, id, disabled, deps.now()));
}

export async function removeWorkerById(deps: Deps, id: string): Promise<void> {
  await deps.store.update((state) => removeWorker(state, id));
}
