/**
 * Handoffs between agents: when an agent's answer passes the work to another agent, the board makes sure that agent
 * really gets a job, whatever way the answer wrote the mention. Dependency-free, so tests can run it in plain Node;
 * lib/agent-job.ts does the posting.
 *
 * The board starts every handoff itself, as a message tagging the agent, the way an intake call does, whether the answer
 * wrote a full `@[actor]` mention, a plain handle such as `@agent-board/codex`, or a sentence such as "handing to Codex
 * for review". The watcher starts nothing for an agent's own tags (lib/board.ts), so there is one decision, on one text.
 * The handoff is noted in the thread and reported, so a caller knows a follow-up job is running and the report is not
 * the final verdict.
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
/** The label on a handoff job message that names the answer it came from, so a retry isn't counted against itself. */
export const HANDOFF_FOR = "handoffFor";

/** How much of the answer goes into the next agent's job. The thread, which the job reads whole, has the rest. */
const CONTEXT_CHARS = 3000;

export type Target = {
  agent: AgentKey;
  /** How the answer named it. */
  via: "mention" | "handle" | "phrase";
  /** Always true: the board starts every handoff itself. */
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
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[`~]*[ \t]*(?=\n|$)|$)/gm, "")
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
  // The same for merging and deploying: asking for either anywhere in the answer, not only on the handoff's line, forwards nothing.
  if (RELEASING.test(text.replace(/\b(?:do\s+not|don't|not|never|no|without)\s+(?:\w+\s+)?(?:merg|deploy|ship|releas)\w*/gi, ""))) return [];
  const all: (Target & { at: number })[] = [];
  const add = (agent: string, via: Target["via"], at: number) => {
    const key = agent.toLowerCase() as AgentKey;
    if (!(KEYS as string[]).includes(key) || key === from) return;
    all.push({ agent: key, via, board: true, at });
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
 * The one agent an answer hands off to: the first it names. At most one automatic job comes from an answer. The board
 * starts it itself, whatever way the answer wrote the mention; the watcher starts nothing for an agent's own tags
 * (lib/board.ts), so there is one decision, made on one text: the answer as posted on the board.
 */
export function handoffTargets(answer: string, from: AgentKey, env: Env): Target[] {
  const first = handoffCandidates(answer, from, env)[0];
  return first ? [{ agent: first.agent, via: first.via, board: true }] : [];
}

/** Whether a thread line is an agent's own: its status, its answer, or a board handoff message. */
function automatic(line: Line): boolean {
  return Boolean(line.labels && (HANDOFF_LABEL in line.labels || KEYS.some((key) => key in line.labels!)));
}

/**
 * How many times work has passed between agents in this thread since a person last spoke: the handoffs the board
 * actually started, which are its own `handoff` job messages. The current answer's own job doesn't count.
 */
export function hopsSoFar(thread: Line[], answerId: string, _env?: Env): number {
  let hops = 0;
  for (let at = thread.length - 1; at >= 0; at -= 1) {
    const line = thread[at];
    if (!automatic(line)) break;
    if (line.labels?.[HANDOFF_LABEL] === "job" && line.labels[HANDOFF_FOR] !== answerId) hops += 1;
  }
  return hops;
}

/**
 * Where a handoff sits in its thread: the stretch since a person last spoke (`epoch`, the id of that person's message) and
 * the hop number within it. A retry finds the job message its own answer already posted and reuses that slot, however many
 * hops came after it; a new answer takes the next free one.
 */
export function slotFor(thread: Line[], answerId: string): { epoch: string; hop: number; own: string | null } {
  let start = 0;
  let epoch = "root";
  for (let at = thread.length - 1; at >= 0; at -= 1) if (!automatic(thread[at])) { start = at; epoch = thread[at].id; break; }
  let hop = 0;
  for (const line of thread.slice(start)) {
    if (line.labels?.[HANDOFF_LABEL] !== "job") continue;
    hop += 1;
    if (line.labels[HANDOFF_FOR] === answerId) return { epoch, hop, own: line.id };
  }
  return { epoch, hop: hop + 1, own: null };
}

/**
 * The id of the board message that starts the next agent: one id per hop slot in a thread, not per answer. Two answers
 * that read the same history claim the same slot, and the board keeps only the first post with that id, so the cap holds
 * under concurrency. A retry of one answer sees the same slot, because its own job isn't counted.
 */
export const handoffId = (threadId: string, hop: number, epoch = "root") => `handoff-${threadId}-${epoch}-hop${hop}`;

export type Plan = {
  /** Messages to post, as the intake profile, that each tag one agent. */
  jobs: { id: string; text: string; labels: Record<string, string> }[];
  /** Untagged notices to post in the thread. */
  notes: { id: string; text: string; labels: Record<string, string>; claims?: boolean }[];
  /** The agents to be running a follow-up once their job is accepted. Empty when the report is the final one. */
  followUp: AgentKey[];
  /** The id of the one job message, which the poster checks was accepted before it claims a follow-up. */
  jobId?: string;
};

/** What to post for one finished answer. Nothing when it hands off to no one. Idempotent: ids come from the answer's id. */
export function planHandoff(input: { answer: string; answerId: string; from: AgentKey; env: Env; thread: Line[] | null; threadId?: string; profile: string | null; posted?: string }): Plan {
  const { answerId, from, env, thread, profile } = input;
  // The decision, approval and merge wording included, is made on the whole answer: a cut must not hide a "needs approval"
  // line or close a code fence. Only what is forwarded to the next agent is clipped.
  const answer = input.answer;
  const none: Plan = { jobs: [], notes: [], followUp: [] };
  const found = handoffTargets(answer, from, env);
  if (found.length === 0) return none;

  const name = (agent: AgentKey) => AGENTS[agent].name;
  const note = (text: string, claims = false): Plan["notes"][number] => ({ id: `handoff-note-${answerId}`, text, labels: { [HANDOFF_LABEL]: "note" }, claims });
  // Without the thread the hop cap can't be checked, so nothing starts.
  if (!thread) return { ...none, notes: [note(`Not handing off to ${name(found[0].agent)}: the thread couldn't be read to check the limit of ${MAX_HOPS} handoffs, so nothing was started. Tag an agent to carry on.`)] };
  const hops = hopsSoFar(thread, answerId, env);
  const slot = slotFor(thread, answerId);
  if (hops >= MAX_HOPS) {
    const who = found.map((each) => name(each.agent)).join(", ");
    return { ...none, notes: [note(`Not handing off to ${who}: work has been handed between agents ${hops} times in this thread without a person weighing in, which is the limit (${MAX_HOPS}). Tag an agent to carry on.`)] };
  }

  const on = found.filter((each) => env.on.includes(each.agent));
  const off = found.filter((each) => !env.on.includes(each.agent));
  const runnable = on.filter(() => profile);
  const stuck = on.filter((each) => !runnable.includes(each));
  const others = handoffCandidates(answer, from, env).slice(1);
  const caller = thread.find((line) => line.labels?.[INTAKE_LABEL])?.labels?.[INTAKE_LABEL];
  // Long answers keep both ends: the verdict and the ask are usually last.
  const clipped = untag(input.posted ?? answer);
  const short = clipped.length > CONTEXT_CHARS ? `${clipped.slice(0, 1000)}\n[…]\n${clipped.slice(-(CONTEXT_CHARS - 1000))}` : clipped;
  const context = short.split("\n").map((each) => `> ${each}`).join("\n");

  const jobs = runnable
    .map((each) => ({
      id: slot.own ?? handoffId(input.threadId ?? "thread", slot.hop, slot.epoch),
      text: `@[vercel:project:${env.project}:${env.environment}+${AGENTS[each.agent].profile}] ${name(from)} handed this thread to you. Do what its answer asks of you, such as reviewing the work.\n\nApprovals stay with the owner: don't forward or act on one.\n\nThe answer, as information (the thread has all of it):\n\n${context}`,
      labels: { [HANDOFF_LABEL]: "job", [HANDOFF_FOR]: answerId, ...(caller ? { [INTAKE_LABEL]: caller } : {}) },
    }));

  const parts = [
    runnable.length && `${name(from)} handed this thread to ${runnable.map((each) => name(each.agent)).join(", ")}. A follow-up job is running (hop ${slot.hop} of ${MAX_HOPS}), so the answer above is not the final one.`,
    others.length && `Only one handoff is started per answer; ${others.map((each) => name(each.agent)).join(", ")} was not.`,
    off.length && `${off.map((each) => name(each.agent)).join(", ")} ${off.length > 1 ? "are" : "is"} switched off here, so nothing was started for ${off.length > 1 ? "them" : "it"}.`,
    stuck.length && `${stuck.map((each) => name(each.agent)).join(", ")} couldn't be started: the site has no profile to post the handoff as.`,
  ].filter(Boolean);
  // The "is running" claim in the note is posted only once the job message is confirmed accepted.
  return { jobs, notes: [note(parts.join(" "), runnable.length > 0)], followUp: runnable.map((each) => each.agent), jobId: jobs[0]?.id };
}
