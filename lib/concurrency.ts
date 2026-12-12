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

/** Places in the line for a slot. More waiting jobs than this just keep polling until a place frees. */
export const QUEUE_PLACES = 16;
export const placeToken = (agent: string, place: number) => `${agent}:place:${place}`;
/** The one lock every job took before slots existed. Jobs of a build that still has it must not overlap with these. */
export const legacyToken = (agent: string) => `${agent}:lock`;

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
  /** True if another run holds the token. Takes nothing. */
  probe(token: string): Promise<boolean>;
  stopping(): Promise<boolean>;
  /** Tells the thread the job is queued. Called once. */
  note(): Promise<void>;
  wait(): Promise<void>;
};

export type Entry = { ok: true; slot: number; release(): void } | { ok: false; why: "timeout" | "stopped" };

/**
 * Waits for the thread and for a free slot, in order of arrival.
 *
 * Order: a job that holds its thread lock takes a place in line (the highest taken place + 1, so never ahead of one who
 * is already waiting) and moves down as places below it free up. Only the job at place 0 may take a slot, so a newcomer
 * can't barge past an older job. A job that is still waiting for its thread lock has no place, so a thread blocked
 * behind its own running job never holds up other threads.
 *
 * Whatever is held is let go on every way out except a successful entry. The stop and the deadline are checked before a
 * slot is taken, so a job that was stopped, or whose hour ran out, never starts.
 *
 * With a limit of 1 the job also takes the pre-slot `${agent}:lock`; with more, it waits for it to be free, so a job of
 * an older build never overlaps a new one.
 */
export async function enter(gate: Gate): Promise<Entry> {
  const thread = threadToken(gate.agent, gate.thread);
  const held: string[] = [];
  let place: number | null = null;
  const drop = (token: string) => {
    const at = held.indexOf(token);
    if (at >= 0) held.splice(at, 1), gate.unlock(token);
  };
  const release = () => {
    for (const token of held.splice(0)) gate.unlock(token);
  };
  const take = async (token: string) => {
    if (!(await gate.lock(token))) return false;
    held.push(token);
    return true;
  };
  const join = async () => {
    let top = -1;
    for (let p = QUEUE_PLACES - 1; p >= 0 && top < 0; p--) if (await gate.probe(placeToken(gate.agent, p))) top = p;
    for (let p = top + 1; p < QUEUE_PLACES; p++) if (await take(placeToken(gate.agent, p))) return p;
    return null;
  };
  const closeUp = async (at: number) => {
    while (at > 0 && (await take(placeToken(gate.agent, at - 1)))) {
      drop(placeToken(gate.agent, at));
      at--;
    }
    return at;
  };
  try {
    for (let waited = 0; ; waited += gate.pollSeconds) {
      if (waited >= gate.queueSeconds) return release(), { ok: false, why: "timeout" };
      if (!held.includes(thread)) await take(thread);
      if (held.includes(thread)) {
        place ??= await join();
        if (place !== null) place = await closeUp(place);
        if (place === 0) {
          const entered = await grab(gate, take, drop);
          if (entered !== null) {
            // A job that waited is looked at once more: a stop that came while it did must not let it start.
            if (waited > 0 && (await gate.stopping())) return release(), { ok: false, why: "stopped" };
            drop(placeToken(gate.agent, 0));
            return { ok: true, slot: entered, release };
          }
        }
      }
      if (waited === 0) await gate.note();
      if (await gate.stopping()) return release(), { ok: false, why: "stopped" };
      await gate.wait();
    }
  } catch (error) {
    release();
    throw error;
  }
}

/** Takes the first free slot (and the pre-slot lock), or nothing. */
async function grab(gate: Gate, take: (token: string) => Promise<boolean>, drop: (token: string) => void): Promise<number | null> {
  const legacy = legacyToken(gate.agent);
  if (gate.limit > 1 ? await gate.probe(legacy) : !(await take(legacy))) return null;
  for (let slot = 0; slot < gate.limit; slot++) if (await take(slotToken(gate.agent, slot))) return slot;
  drop(legacy);
  return null;
}
