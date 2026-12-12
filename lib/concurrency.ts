/**
 * How many jobs an agent may run at once, and how a job gets in. Dependency-free, so tests run it in plain Node;
 * workflows/agent.ts supplies the hooks and the sleeping.
 *
 * A job runs only while it holds two locks: its thread's (two jobs on one thread never overlap) and one of the
 * agent's N slots. The thread lock is taken first and is the only thing held while waiting for a slot, and a slot is
 * only ever taken by a job that already holds its thread lock and never waits for anything afterwards, so no wait can
 * form a cycle.
 */
import { createHash } from "node:crypto";
import { type Agent, type AgentKey, slug } from "./agents.ts";

/** The most a limit may be set to: a typo such as 100 must not open a hundred sandboxes. */
export const MAX_CONCURRENT = 10;

/** `<AGENT>_MAX_CONCURRENT`, a whole number from 1 to 10. Claude defaults to 3, every other agent to 1. */
export function maxConcurrent(agent: AgentKey, env: Record<string, string | undefined>): number {
  const fallback = agent === "claude" ? 3 : 1;
  const raw = env[`${agent.toUpperCase()}_MAX_CONCURRENT`]?.trim() ?? "";
  if (!/^\d{1,2}$/.test(raw)) return fallback;
  const value = Number(raw);
  return value >= 1 && value <= MAX_CONCURRENT ? value : fallback;
}

export const slotToken = (agent: string, slot: number) => `${agent}:slot:${slot}`;
export const threadToken = (agent: string, thread: string) => `${agent}:thread:${slug(thread)}`;

/**
 * The sandbox a job runs in. An agent that runs one job at a time keeps its one shared sandbox, as before. An agent
 * that may run several gets one sandbox per thread: the thread lock means only one job is ever in it, so a job that
 * finishes stops only its own sandbox, and the firewall it sets (a granted job's write access, renewed tokens) can't
 * reach another thread's job. A thread's files stay with its sandbox, whichever slot the job takes.
 */
export function sandboxName(agent: Agent, thread: string, limit: number): string {
  if (limit <= 1) return agent.sandbox;
  const id = createHash("sha256").update(thread).digest("hex").slice(0, 8);
  return `${agent.sandbox}-${slug(thread).slice(0, 24)}-${id}`;
}

export type Gate = {
  agent: string;
  thread: string;
  limit: number;
  queueSeconds: number;
  pollSeconds: number;
  /** True if this run now holds the token; false if another run does. */
  lock(token: string): Promise<boolean>;
  /** Lets go of a token this run holds. */
  unlock(token: string): void;
  stopping(): Promise<boolean>;
  /** Tells the thread the job is queued. Called once. */
  note(): Promise<void>;
  wait(): Promise<void>;
};

export type Entry = { ok: true; slot: number; release(): void } | { ok: false; why: "timeout" | "stopped" };

/** Waits for the thread and for a free slot. Whatever it holds is let go on every way out except a successful entry. */
export async function enter(gate: Gate): Promise<Entry> {
  const thread = threadToken(gate.agent, gate.thread);
  const held: string[] = [];
  const release = () => {
    for (const token of held.splice(0)) gate.unlock(token);
  };
  try {
    for (let waited = 0; ; waited += gate.pollSeconds) {
      if (!held.includes(thread) && (await gate.lock(thread))) held.push(thread);
      if (held.includes(thread)) {
        for (let slot = 0; slot < gate.limit; slot++) {
          if (await gate.lock(slotToken(gate.agent, slot))) {
            held.push(slotToken(gate.agent, slot));
            return { ok: true, slot, release };
          }
        }
      }
      if (waited >= gate.queueSeconds) return release(), { ok: false, why: "timeout" };
      if (waited === 0) await gate.note();
      if (await gate.stopping()) return release(), { ok: false, why: "stopped" };
      await gate.wait();
    }
  } catch (error) {
    release();
    throw error;
  }
}
