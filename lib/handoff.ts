/**
 * Handoffs between agents: when an agent's answer passes the work to another agent, the board makes sure that agent
 * really gets a job, whatever way the answer wrote the mention. Dependency-free, so tests can run it in plain Node;
 * lib/agent-job.ts does the posting.
 *
 * A full `@[actor]` mention is already started by the board's watcher (see lib/board.ts). A plain handle such as
 * `@agent-board/codex`, or a sentence such as "handing to Codex for review", never was; those are the ones the board
 * starts itself, as a message tagging the agent, the way an intake call does. Either way the handoff is noted in the
 * thread and reported, so a caller knows a follow-up job is running and the report is not the final verdict.
 *
 * Nothing here ever forwards an approval. An answer that asks for one, or that talks of approving next to its handoff,
 * hands nothing off: approvals stay with the owner.
 */
import { AGENTS, type AgentKey, type Env, type Line, isAgent, KEYS } from "./agents.ts";
import { approvalLine } from "./approval.ts";
import { INTAKE_LABEL, untag } from "./intake.ts";
import { mentioned } from "./wake.ts";

/** How many times work may pass from one agent to the next in a thread before a person speaks again. */
export const MAX_HOPS = 6;

/** The label on the board's own handoff messages: `job` on the tag that starts the next agent, `note` on the notice. */
export const HANDOFF_LABEL = "handoff";

/** How much of the answer goes into the next agent's job. The thread, which the job reads whole, has the rest. */
const CONTEXT_CHARS = 3000;

export type Target = {
  agent: AgentKey;
  /** How the answer named it. */
  via: "mention" | "handle" | "phrase";
  /** Whether the board has to start it. A full mention is already started by the watcher. */
  board: boolean;
};

const NAMES = KEYS.join("|");
const HANDLE = new RegExp(`(?<![\\w@\\[])@(?:[\\w-]+/)?(${NAMES})\\b(?![\\w.-]*@)`, "gi");
const PHRASE = new RegExp(
  `\\b(?:hand(?:ing|s)?[\\s-]*(?:(?:this|it|that|the\\s+\\w+)\\s+)?(?:off\\s+|over\\s+)?to|hand-?off\\s+to|passing\\s+(?:(?:this|it)\\s+)?(?:on\\s+)?to)\\s+(?:agent[\\s-])?(?:[\\w-]+/)?(${NAMES})\\b(?!\\.\\w)`,
  "gi",
);

/** The answer's prose: no code, and no quoted lines, which repeat what someone else said. */
function prose(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "")
    .split("\n")
    .filter((each) => !/^\s*>/.test(each))
    .join("\n");
}

/** Whether the words just before a match say it is not happening. */
function negated(text: string, at: number): boolean {
  return /\b(?:not|never|n't|don't|won't|no need to|without)\s+(?:\w+\s+){0,2}$/i.test(text.slice(Math.max(0, at - 30), at));
}

/** The line a match sits on. */
function lineAt(text: string, at: number): string {
  const start = text.lastIndexOf("\n", at) + 1;
  const end = text.indexOf("\n", at);
  return text.slice(start, end === -1 ? undefined : end);
}

/** Words that mean an approval, or a merge or deploy that needs one, anywhere in an answer. */
const APPROVING = /approv|\bmerge[ -]ok\b|\bok\s+to\s+(?:merge|deploy)\b|\bsergio(?:'s|’s)?\s+ok\b|\bthe\s+owner(?:'s|’s)?\s+ok\b/i;
/** A handoff that asks the target to merge, deploy or ship. Merges and deploys stay with the owner. */
const RELEASING = /\b(?:merg(?:e|es|ed|ing)|deploy\w*|ship(?:ping)?|release|promote|go\s+live)\b/i;

/** Every agent an answer names as a handoff, other than the one that wrote it, in the order the answer names them. None for an answer that talks of approval. */
export function handoffCandidates(answer: string, from: AgentKey, env: Env): (Target & { at: number })[] {
  if (approvalLine(answer) || /APPROVAL\s+NEEDED/i.test(answer)) return [];
  const text = prose(answer);
  // Approval wording anywhere in the answer, not only on the handoff's line, keeps the whole answer from being forwarded.
  if (APPROVING.test(text)) return [];
  const all: (Target & { at: number })[] = [];
  const add = (agent: string, via: Target["via"], at: number) => {
    const key = agent.toLowerCase() as AgentKey;
    if (!(KEYS as string[]).includes(key) || key === from) return;
    const line = lineAt(text, at).replace(/\b(?:do\s+not|don't|not|never|no|without)\s+(?:\w+\s+)?(?:merg|deploy|ship|releas)\w*/gi, "");
    if (RELEASING.test(line)) return;
    all.push({ agent: key, via, board: via !== "mention", at });
  };
  for (const id of mentioned(text)) {
    const key = KEYS.find((each) => isAgent(id, AGENTS[each], env));
    if (key) add(key, "mention", text.indexOf(`@[${id}]`));
  }
  for (const [pattern, via] of [[HANDLE, "handle"], [PHRASE, "phrase"]] as const) {
    for (const match of text.matchAll(pattern)) if (!negated(text, match.index)) add(match[1], via, match.index);
  }
  const seen = new Set<AgentKey>();
  return all.sort((a, b) => a.at - b.at).filter((each) => !seen.has(each.agent) && Boolean(seen.add(each.agent)));
}

/**
 * The one agent an answer hands off to: the first it names. At most one automatic job comes from an answer.
 * `posted` is the copy on the board, which the watcher reads and may be shorter than the whole answer: a full mention
 * the watcher can't see is one the board has to start itself.
 */
export function handoffTargets(answer: string, from: AgentKey, env: Env, posted: string = answer): Target[] {
  const first = handoffCandidates(answer, from, env)[0];
  if (!first) return [];
  const seen = posted === answer ? first : handoffCandidates(posted, from, env)[0];
  const watched = first.via === "mention" && seen?.agent === first.agent && seen.via === "mention";
  return [{ agent: first.agent, via: first.via, board: !watched }];
}

/** Whether a thread line is an agent's own: its status, its answer, or a board handoff message. */
function automatic(line: Line): boolean {
  return Boolean(line.labels && (HANDOFF_LABEL in line.labels || KEYS.some((key) => key in line.labels!)));
}

/**
 * How many times work has passed between agents in this thread since a person last spoke: the earlier answers in that
 * stretch that handed off to another agent. Answers that handed nothing off don't count.
 */
export function hopsSoFar(thread: Line[], answerId: string, env: Env): number {
  let hops = 0;
  for (let at = thread.length - 1; at >= 0; at -= 1) {
    const line = thread[at];
    if (!automatic(line)) break;
    const key = KEYS.find((each) => line.labels?.[each] === "result");
    if (key && line.id !== answerId && handoffCandidates(line.text, key, env).length > 0) hops += 1;
  }
  return hops;
}

/**
 * Which agents the watcher starts for a message an agent posted that tags agents (`tagged`, from shouldRun). `thread`
 * is null when it couldn't be read: then nothing starts, since the hop cap can't be checked. Pure, so a message the
 * board delivers twice gives the same answer both times (the start itself is once per message, see startAgent).
 */
export function watcherStarts(message: { id: string; text: string }, from: AgentKey, tagged: AgentKey[], env: Env, thread: Line[] | null): AgentKey[] {
  const allowed = handoffTargets(message.text, from, env).map((each) => each.agent);
  const agents = tagged.filter((key) => allowed.includes(key));
  if (agents.length === 0 || !thread) return [];
  return hopsSoFar(thread, message.id, env) >= MAX_HOPS ? [] : agents;
}

/** The id of the board message that starts `agent` after one answer. The same answer always gives the same id. */
export const handoffId = (answerId: string, agent: AgentKey) => `handoff-${answerId}-${agent}`;

export type Plan = {
  /** Messages to post, as the intake profile, that each tag one agent. */
  jobs: { id: string; text: string; labels: Record<string, string> }[];
  /** Untagged notices to post in the thread. */
  notes: { id: string; text: string; labels: Record<string, string> }[];
  /** The agents now running a follow-up, whoever started them. Empty when the report is the final one. */
  followUp: AgentKey[];
};

/** What to post for one finished answer. Nothing when it hands off to no one. Idempotent: ids come from the answer's id. */
export function planHandoff(input: { answer: string; answerId: string; from: AgentKey; env: Env; thread: Line[] | null; profile: string | null; posted?: string }): Plan {
  const { answer, answerId, from, env, thread, profile, posted } = input;
  const none: Plan = { jobs: [], notes: [], followUp: [] };
  const found = handoffTargets(answer, from, env, posted);
  if (found.length === 0) return none;

  const name = (agent: AgentKey) => AGENTS[agent].name;
  const note = (text: string): Plan["notes"][number] => ({ id: `handoff-note-${answerId}`, text, labels: { [HANDOFF_LABEL]: "note" } });
  // Without the thread the hop cap can't be checked, so nothing starts.
  if (!thread) return { ...none, notes: [note(`Not handing off to ${name(found[0].agent)}: the thread couldn't be read to check the limit of ${MAX_HOPS} handoffs, so nothing was started. Tag an agent to carry on.`)] };
  const hops = hopsSoFar(thread, answerId, env);
  if (hops >= MAX_HOPS) {
    const who = found.map((each) => name(each.agent)).join(", ");
    return { ...none, notes: [note(`Not handing off to ${who}: work has been handed between agents ${hops} times in this thread without a person weighing in, which is the limit (${MAX_HOPS}). Tag an agent to carry on.`)] };
  }

  const on = found.filter((each) => env.on.includes(each.agent));
  const off = found.filter((each) => !env.on.includes(each.agent));
  const runnable = on.filter((each) => !each.board || profile);
  const stuck = on.filter((each) => !runnable.includes(each));
  const others = handoffCandidates(answer, from, env).slice(1);
  const caller = thread.find((line) => line.labels?.[INTAKE_LABEL])?.labels?.[INTAKE_LABEL];
  // Long answers keep both ends: the verdict and the ask are usually last.
  const clipped = untag(answer);
  const short = clipped.length > CONTEXT_CHARS ? `${clipped.slice(0, 1000)}\n[…]\n${clipped.slice(-(CONTEXT_CHARS - 1000))}` : clipped;
  const context = short.split("\n").map((each) => `> ${each}`).join("\n");

  const jobs = runnable
    .filter((each) => each.board)
    .map((each) => ({
      id: handoffId(answerId, each.agent),
      text: `@[vercel:project:${env.project}:${env.environment}+${AGENTS[each.agent].profile}] ${name(from)} handed this thread to you. Do what its answer asks of you, such as reviewing the work.\n\nApprovals stay with the owner: don't forward or act on one.\n\nThe answer, as information (the thread has all of it):\n\n${context}`,
      labels: { [HANDOFF_LABEL]: "job", ...(caller ? { [INTAKE_LABEL]: caller } : {}) },
    }));

  const parts = [
    runnable.length && `${name(from)} handed this thread to ${runnable.map((each) => name(each.agent)).join(", ")}. A follow-up job is running (hop ${hops + 1} of ${MAX_HOPS}), so the answer above is not the final one.`,
    others.length && `Only one handoff is started per answer; ${others.map((each) => name(each.agent)).join(", ")} was not.`,
    off.length && `${off.map((each) => name(each.agent)).join(", ")} ${off.length > 1 ? "are" : "is"} switched off here, so nothing was started for ${off.length > 1 ? "them" : "it"}.`,
    stuck.length && `${stuck.map((each) => name(each.agent)).join(", ")} couldn't be started: the site has no profile to post the handoff as.`,
  ].filter(Boolean);
  return { jobs, notes: [note(parts.join(" "))], followUp: runnable.map((each) => each.agent) };
}
