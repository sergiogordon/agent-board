import { ApiError, type Claimed, type Client } from "./api.mts";
import type { Config } from "./config.mts";
import type { Logger } from "./log.mts";
import type { Handle, Runner } from "./runner.mts";

type Running = { job: Claimed; handle: Handle; lastProgress: number; dropped: boolean };
type Deps = {
  config: Pick<Config, "name" | "agents" | "maxJobs">;
  client: Client;
  runner: Runner;
  log: Logger;
  version?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/** At most one progress line per job in this long. */
export const PROGRESS_EVERY_MS = 10_000;
const LONG_POLL = 25;

export class Worker {
  readonly jobs = new Map<string, Running>();
  disabled = false;
  heartbeatSeconds = 15;
  private stopping = false;
  private d: Required<Deps>;

  constructor(deps: Deps) {
    this.d = { version: "0.1.0", now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)), ...deps };
  }

  async register() {
    const { client, config, log } = this.d;
    const info = await client.register({ name: config.name, version: this.d.version, agents: config.agents, maxJobs: config.maxJobs });
    this.heartbeatSeconds = info.heartbeatSeconds || 15;
    log(`registered as ${info.worker}; heartbeat every ${this.heartbeatSeconds}s`);
  }

  /** One heartbeat: renews the leases of running jobs, and obeys the board's kill switch and stop list. */
  async heartbeatOnce() {
    const { client, log } = this.d;
    try {
      const running = [...this.jobs.values()].filter((each) => !each.dropped).map((each) => ({ job: each.job.id, claim: each.job.claim }));
      const answer = await client.heartbeat(running);
      if (answer.disabled && !this.disabled) log("disabled from the board: stopping all jobs and claiming nothing");
      if (!answer.disabled && this.disabled) log("enabled again");
      this.disabled = answer.disabled;
      if (this.disabled) for (const each of this.jobs.values()) this.drop(each, "worker disabled");
      for (const id of answer.stop) {
        const each = this.jobs.get(id);
        if (each) this.kill(each, "the board asked it to stop");
      }
    } catch (error) {
      if (error instanceof ApiError && error.denied) {
        // The token is refused: treat it as a kill switch rather than keep running unseen work.
        this.disabled = true;
        for (const each of this.jobs.values()) this.drop(each, "token refused");
        log(`the board refused this worker's token (${error.status}); claiming stopped`);
      } else {
        log(`heartbeat failed: ${error instanceof Error ? error.message : "unknown error"}`);
      }
    }
  }

  /** One claim attempt; true if it started a job. Only asks when a slot is free and the worker isn't disabled. */
  async claimOnce(signal?: AbortSignal): Promise<boolean> {
    if (this.disabled || this.stopping || this.jobs.size >= this.d.config.maxJobs) return false;
    try {
      const { job } = await this.d.client.claim(LONG_POLL, signal);
      if (!job) return false;
      this.begin(job);
      return true;
    } catch (error) {
      if (!this.stopping) this.d.log(`claim failed: ${error instanceof Error ? error.message : "unknown error"}`);
      await this.d.sleep(5000);
      return false;
    }
  }

  private begin(job: Claimed) {
    const { runner, log } = this.d;
    log(`job ${job.id}: starting (${job.agent}${job.repo ? `, ${job.repo}` : ""})`);
    const entry = { job, lastProgress: 0, dropped: false } as Running;
    entry.handle = runner.start(job, (text) => void this.progress(entry, text));
    this.jobs.set(job.id, entry);
    void entry.handle.done
      .catch((error): { outcome: "failed"; problem: string } => ({ outcome: "failed", problem: error instanceof Error ? error.message.slice(0, 300) : "The worker hit an error." }))
      .then(async (result) => {
        try {
          if (!entry.dropped) {
            await this.d.client.finish(job.id, job.claim, result);
            log(`job ${job.id}: finished (${result.outcome})`);
          } else log(`job ${job.id}: ended without a report (${result.outcome})`);
        } catch (error) {
          log(`job ${job.id}: couldn't report the result: ${error instanceof ApiError && error.lost ? "claim lost" : error instanceof Error ? error.message : "error"}`);
        } finally {
          this.jobs.delete(job.id);
        }
      });
  }

  private async progress(entry: Running, text: string) {
    const at = this.d.now();
    if (entry.dropped || at - entry.lastProgress < PROGRESS_EVERY_MS) return;
    entry.lastProgress = at;
    try {
      await this.d.client.progress(entry.job.id, entry.job.claim, text);
    } catch (error) {
      if (error instanceof ApiError && error.lost) this.drop(entry, "claim lost");
    }
  }

  /** Kills the container and forgets the job without reporting: the board no longer holds our claim. */
  private drop(entry: Running, why: string) {
    if (entry.dropped) return;
    entry.dropped = true;
    this.d.log(`job ${entry.job.id}: dropped (${why})`);
    entry.handle.kill();
  }

  /** Kills the container; the job's result is then reported as stopped. */
  private kill(entry: Running, why: string) {
    this.d.log(`job ${entry.job.id}: stopping (${why})`);
    entry.handle.kill();
  }

  /** Runs until `signal` aborts, then kills what is running. Nothing is reported for jobs that were cut short by the shutdown. */
  async run(signal: AbortSignal) {
    await this.register();
    const beat = (async () => {
      while (!signal.aborted) {
        await this.heartbeatOnce();
        await this.d.sleep(this.heartbeatSeconds * 1000);
      }
    })();
    const claims = (async () => {
      while (!signal.aborted) {
        const got = await this.claimOnce(signal);
        // An idle board answers after the long poll; a refusal waits inside claimOnce. Slots full: wait a moment.
        if (!got && this.jobs.size >= this.d.config.maxJobs) await this.d.sleep(2000);
        if (this.disabled) await this.d.sleep(5000);
      }
    })();
    await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    this.stopping = true;
    // Their leases lapse and the board re-queues them: reporting "stopped" would claim the user asked for it.
    for (const each of this.jobs.values()) this.drop(each, "shutting down");
    await Promise.allSettled([beat, claims, ...[...this.jobs.values()].map((each) => each.handle.done)]);
  }
}
