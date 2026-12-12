/** The Bot Office: a live picture of the agents at their desks, run as a Cloudflare Worker. */
export const OFFICE_URL = (process.env.NEXT_PUBLIC_OFFICE_URL ?? "https://bot-office.nodehub-uno.workers.dev").replace(/\/$/, "");

export type OfficeState = "working" | "waiting" | "error" | "done" | "idle";

export type OfficeAgent = {
  id: string;
  name: string;
  short: string;
  department: string;
  color: string;
  lead: boolean;
  state: OfficeState;
  line: string;
  at: number | null;
  stale: boolean;
  waitingLong: boolean;
};

export type Office = {
  now: number;
  agents: OfficeAgent[];
  wins: { agent: string; line: string; at: number }[];
  usage: { percentLeft: number; resetsAt: string } | null;
  heartbeatAt: number | null;
};

const STATES = new Set<OfficeState>(["working", "waiting", "error", "done", "idle"]);
// Busiest first, so the people you need are at the top.
const ORDER: Record<OfficeState, number> = { waiting: 0, error: 1, working: 2, done: 3, idle: 4 };

const text = (value: unknown, max = 140) => (typeof value === "string" ? value.slice(0, max) : "");
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** Keeps only what the board shows, and nothing the office might add later. */
export function readOffice(raw: unknown): Office {
  const data = (raw ?? {}) as Record<string, unknown>;
  const statuses = (data.statuses ?? {}) as Record<string, Record<string, unknown>>;
  const roster = Array.isArray(data.roster) ? (data.roster as Record<string, unknown>[]) : [];
  const agents: OfficeAgent[] = roster
    .filter((entry) => typeof entry.id === "string")
    .map((entry) => {
      const status = statuses[entry.id as string] ?? {};
      const state = STATES.has(status.state as OfficeState) ? (status.state as OfficeState) : "idle";
      return {
        id: entry.id as string,
        name: text(entry.name, 60),
        short: text(entry.short, 30) || text(entry.name, 30),
        department: text(entry.department, 40),
        color: text(entry.color, 20),
        lead: entry.lead === true,
        state,
        line: text(status.line),
        at: num(status.at),
        stale: status.stale === true,
        waitingLong: status.waiting_long === true,
      };
    })
    .sort((a, b) => ORDER[a.state] - ORDER[b.state] || (b.at ?? 0) - (a.at ?? 0));
  const winsRaw = ((data.wins ?? {}) as { items?: unknown }).items;
  const wins = (Array.isArray(winsRaw) ? (winsRaw as Record<string, unknown>[]) : [])
    .filter((item) => typeof item.agent === "string" && num(item.at) !== null)
    .slice(0, 12)
    .map((item) => ({ agent: item.agent as string, line: text(item.line), at: item.at as number }));
  const usageRaw = (data.usage ?? null) as Record<string, unknown> | null;
  const percentLeft = num(usageRaw?.percent_left);
  return {
    now: num(data.now) ?? Date.now(),
    agents,
    wins,
    usage: percentLeft === null ? null : { percentLeft, resetsAt: text(usageRaw?.resets_at, 40) },
    heartbeatAt: num(data.heartbeat_at),
  };
}

/**
 * The office reports one status per agent, from its own worker, so it can say an agent is idle while one of its jobs
 * ends and a sibling job (a second thread, since an agent may run several at once) is still running. The board knows
 * which jobs are running, so an agent it counts as working is shown working whatever the office says, with the count.
 * `running` is the number of live jobs per agent key, matched to the roster by id.
 */
export function withRunning(office: Office, running: Record<string, number>): Office {
  const agents = office.agents
    .map((agent) => {
      const count = running[agent.id.toLowerCase()] ?? 0;
      if (count === 0 || agent.state === "working" || agent.state === "waiting" || agent.state === "error") return agent;
      return { ...agent, state: "working" as const, line: count > 1 ? `${count} jobs running` : agent.line || "1 job running" };
    })
    .sort((a, b) => ORDER[a.state] - ORDER[b.state] || (b.at ?? 0) - (a.at ?? 0));
  return { ...office, agents };
}

/** The status line a job posts once it is admitted and running; before that it says "Starting." or "Queued behind another job.". */
export const RUNNING_NOTE = "On it";

/** Counts one agent's running jobs from status messages, keyed by job: labelled "working" and past the queue, so a queued job is not counted. */
export function countRunning(messages: { id: string; deleted?: boolean; text?: string; labels?: Record<string, string> }[]): Record<string, number> {
  const jobs = new Map<string, string>();
  for (const message of messages) {
    const key = /^([a-z]+)-status-.+/.exec(message.id)?.[1];
    if (!key || message.deleted || message.labels?.[key] !== "working" || !(message.text ?? "").startsWith(RUNNING_NOTE)) continue;
    jobs.set(message.id, key);
  }
  const count: Record<string, number> = {};
  for (const key of jobs.values()) count[key] = (count[key] ?? 0) + 1;
  return count;
}
