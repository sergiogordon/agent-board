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

/** Places in the line for a slot. A job that finds them all taken is turned away ("full") rather than left to race. */
export const QUEUE_PLACES = 64;
export const placeToken = (agent: string, place: number) => `${agent}:place:${place}`;
/** Held for an instant by a job taking its place, so places are handed out one at a time, in order of arrival. */
export const joinToken = (agent: string) => `${agent}:join`;
/** The one lock every job took before slots existed. Jobs of a build that still has it must not overlap with these. */
export const legacyToken = (agent: string) => `${agent}:lock`;
/** Tries at the join lock within one poll; each is a short `spin` apart. */
const JOIN_TRIES = 40;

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
  /** Sleeps one poll. */
  wait(): Promise<void>;
  /** A very short pause between tries at the join lock. */
  spin(): Promise<void>;
  /** The workflow's clock in milliseconds. The queue deadline is measured on it, not by counting sleeps. */
  now(): number;
};

export type Entry = { ok: true; slot: number; release(): void } | { ok: false; why: "timeout" | "stopped" | "full" };

/**
 * Waits for the thread and for a free slot, in order of arrival.
 *
 * Order: a job that holds its thread lock takes a place in line while holding the join lock, so places are handed out
 * one job at a time, each after the highest one taken, and a job never lands ahead of one that registered before it.
 * It moves down as places below it free up (taking the lower place before it lets go of its own, so the line never
 * has a hole a newcomer could fall into). Only the job at place 0 may take a slot. A job that is still waiting for its
 * thread lock has no place, so a thread blocked behind its own running job never holds up other threads. If every place
 * is taken the job is turned away ("full") instead of waiting out of order.
 *
 * Time: the deadline is `queueSeconds` on the workflow's clock from entry, checked before every attempt and again right
 * before a job is admitted, so time spent in hooks and steps counts and a late resume never starts a job.
 *
 * Whatever is held is let go on every way out except a successful entry. The stop and the deadline are checked before a
 * job starts, so a job that was stopped, or whose hour ran out, never starts.
 *
 * With a limit of 1 the job also takes the pre-slot `${agent}:lock`; with more, it waits for it to be free and looks
 * again after taking its slot. That narrows, but cannot close, the overlap with a job of an older build, which can take
 * the old lock at any moment: switch lock schemes only when nothing is running or queued (see the README).
 */
export async function enter(gate: Gate): Promise<Entry> {
  const thread = threadToken(gate.agent, gate.thread);
  const deadline = gate.now() + gate.queueSeconds * 1000;
  const held: string[] = [];
  let place: number | null = null;
  let noted = false;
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
  const join = async (): Promise<number | null | "full"> => {
    const mutex = joinToken(gate.agent);
    let got = false;
    for (let i = 0; i < JOIN_TRIES && !(got = await take(mutex)); i++) await gate.spin();
    if (!got) return null;
    try {
      let top = -1;
      for (let p = QUEUE_PLACES - 1; p >= 0 && top < 0; p--) if (await gate.probe(placeToken(gate.agent, p))) top = p;
      for (let p = top + 1; p < QUEUE_PLACES; p++) if (await take(placeToken(gate.agent, p))) return p;
      return "full";
    } finally {
      drop(mutex);
    }
  };
  const closeUp = async (at: number) => {
    while (at > 0 && (await take(placeToken(gate.agent, at - 1)))) {
      drop(placeToken(gate.agent, at));
      at--;
    }
    return at;
  };
  const late = () => gate.now() >= deadline;
  try {
    for (;;) {
      if (late()) return release(), { ok: false, why: "timeout" };
      if (!held.includes(thread)) await take(thread);
      if (held.includes(thread)) {
        if (place === null) {
          const joined = await join();
          if (joined === "full") return release(), { ok: false, why: "full" };
          place = joined;
        }
        if (place !== null) place = await closeUp(place);
        if (place === 0) {
          const entered = await grab(gate, take, drop);
          if (entered !== null) {
            // Looked at once more, after everything that took time: a stop or the deadline must not let it start.
            if (late()) return release(), { ok: false, why: "timeout" };
            if (noted && (await gate.stopping())) return release(), { ok: false, why: "stopped" };
            if (gate.limit > 1 && (await gate.probe(legacyToken(gate.agent)))) drop(slotToken(gate.agent, entered));
            else {
              drop(placeToken(gate.agent, 0));
              return { ok: true, slot: entered, release };
            }
          }
        }
      }
      if (!noted) (noted = true), await gate.note();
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
