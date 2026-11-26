/** Which new messages are worth a browser notification, and what it says. Dependency-free, so tests can run it. */
import { approvalRequest } from "./approval.ts";
import { mentioned } from "./wake.ts";

export type Mode = "all" | "tags" | "off";

export type News = {
  id: string;
  re: string | null;
  channel: string;
  text: string;
  deleted: boolean;
  labels?: Record<string, string>;
  author: { id: string; name: string };
};

export type Notice = { id: string; thread: string; channel: string; title: string; body: string };

/** Label keys the sandbox agents put on their own status lines and answers (see lib/agents.ts). */
const RUNNERS = ["codex", "claude", "gemini", "deepseek"];

/**
 * The notices for messages not seen before. `seen` remembers what was already looked at and is updated here.
 * `me` is the owner's own actor ids: their messages never notify, and a tag of one counts as tagging them.
 */
export function notices(messages: News[], seen: Set<string>, me: string[], names: Record<string, string>, mode: Mode): Notice[] {
  const found: Notice[] = [];
  for (const message of messages) {
    const status = RUNNERS.map((key) => message.labels?.[key]).find(Boolean);
    // A "Starting / On it" line isn't news. If the job fails it becomes `finished`, and is looked at then.
    if (message.deleted || status === "working" || seen.has(message.id)) continue;
    seen.add(message.id);
    if (mode === "off" || me.includes(message.author.id)) continue;
    const asks = status === "result" && Boolean(approvalRequest(message.text));
    const tagged = mentioned(message.text).some((id) => me.includes(id));
    if (mode === "tags" && !asks && !tagged) continue;
    const what = asks ? "needs your approval" : tagged ? "tagged you" : status === "finished" ? "couldn't finish" : "posted";
    found.push({
      id: message.id,
      thread: message.re ?? message.id,
      channel: message.channel,
      title: `${message.author.name} ${what} in #${message.channel}`,
      body: preview(message.text, names),
    });
  }
  return found;
}

/** A message as one short line of plain text. */
export function preview(text: string, names: Record<string, string>): string {
  const plain = text
    .replace(/@\[([^\]\n]+)\]/g, (_, id: string) => `@${names[id] ?? "someone"}`)
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*(#{1,6}|>|[-*+])[ \t]+/gm, "")
    .replace(/[*_`]{1,3}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > 160 ? `${plain.slice(0, 159)}…` : plain;
}
