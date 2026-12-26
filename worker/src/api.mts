import type { Config } from "./config.mts";

export type Claimed = { id: string; claim: string; agent: string; model?: string; prompt: string; repo?: string; readToken?: string; seconds: number; leaseSeconds: number };
export type Registered = { worker: string; claimSeconds: number; leaseSeconds: number; heartbeatSeconds: number };
export type Outcome = "ok" | "failed" | "timeout" | "stopped";

/** A refusal from the board. `lost` is a 409: the claim is over and the job must be dropped. */
export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
  get lost() {
    return this.status === 409;
  }
  get denied() {
    return this.status === 401 || this.status === 403;
  }
}

export type Client = {
  register(info: { name: string; version: string; agents: string[]; maxJobs: number }): Promise<Registered>;
  heartbeat(running: { job: string; claim: string }[]): Promise<{ disabled: boolean; stop: string[] }>;
  claim(wait: number, signal?: AbortSignal): Promise<{ job: Claimed | null; disabled?: boolean }>;
  progress(job: string, claim: string, text: string): Promise<void>;
  finish(job: string, claim: string, result: { outcome: Outcome; answer?: string; problem?: string }): Promise<void>;
};

type Options = { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; tries?: number };

/** Calls the board. Network errors and 5xx are retried with backoff; 4xx never are. The token only goes in the header. */
export function makeClient(config: Pick<Config, "board" | "token" | "bypass">, options: Options = {}): Client {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const tries = options.tries ?? 4;

  async function call<T>(path: string, body: unknown, signal?: AbortSignal, retry = true): Promise<T> {
    let last: unknown;
    for (let attempt = 0; attempt < (retry ? tries : 1); attempt += 1) {
      if (attempt > 0) await sleep(Math.min(30_000, 500 * 2 ** attempt));
      try {
        const response = await doFetch(`${config.board}${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json", ...(config.bypass ? { "x-vercel-protection-bypass": config.bypass } : {}) },
          body: JSON.stringify(body),
          signal,
        });
        if (response.status >= 500) {
          last = new ApiError(response.status, `the board answered ${response.status}`);
          continue;
        }
        const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (!response.ok) throw new ApiError(response.status, typeof data.error === "string" ? data.error : `the board answered ${response.status}`);
        return data as T;
      } catch (error) {
        if (error instanceof ApiError && error.status < 500) throw error;
        if (signal?.aborted) throw error;
        last = error instanceof ApiError ? error : new Error("couldn't reach the board");
      }
    }
    throw last instanceof Error ? last : new Error("couldn't reach the board");
  }

  return {
    register: (info) => call("/api/worker/register", info),
    heartbeat: async (running) => {
      const data = await call<{ disabled?: boolean; stop?: string[] }>("/api/worker/heartbeat", { running }, undefined, false);
      return { disabled: data.disabled === true, stop: Array.isArray(data.stop) ? data.stop : [] };
    },
    claim: (wait, signal) => call("/api/worker/claim", { wait, supportsModel: true }, signal, false),
    progress: async (job, claim, text) => void (await call(`/api/worker/jobs/${encodeURIComponent(job)}/progress`, { claim, text }, undefined, false)),
    finish: async (job, claim, result) => void (await call(`/api/worker/jobs/${encodeURIComponent(job)}/finish`, { claim, ...result })),
  };
}
