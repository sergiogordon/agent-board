/**
 * How each supported CLI is run inside the container. The table is keyed by the capability name a worker advertises
 * (`agents` in worker.json), so a new CLI is one more entry and no other code changes.
 */
import { native, gateway } from "./models.ts";
export type Adapter = {
  /** Command and arguments run in the container, reading the prompt on stdin and writing the answer to /out/answer.md. */
  command: (model?: string) => string[] | null;
  /** A short human line for one line of the CLI's stdout, or null for none. Best effort: never throws. */
  progress: (line: string) => string | { problem: string } | null;
  /** The login file on the host, relative to the home folder, that is mounted read-only into the container. */
  login: string;
};

const codexProgress: Adapter["progress"] = (line) => {
  try {
    const event = JSON.parse(line) as { error?: { message?: unknown }; message?: unknown; item?: { type?: string; command?: unknown }; type?: string };
    const problem = event.type === "turn.failed" ? event.error?.message : event.type === "error" ? event.message : null;
    if (typeof problem === "string") return { problem: problem.slice(0, 500) };
    if (event.item?.type === "command_execution" && typeof event.item.command === "string") return `Running: ${event.item.command.slice(0, 120)}`;
    if (event.type === "turn.started") return "Thinking.";
  } catch {}
  return null;
};

export const ADAPTERS: Record<string, Adapter> = {
  antigravity: {
    command: model => model && native.gemini.includes(model) ? ["agy","-p","Follow the supplied request","--dangerously-skip-permissions","--model",model] : null,
    progress: () => null, login: ".gemini/antigravity-cli/antigravity-oauth-token",
  },
  claude: {
    command: model => model && gateway.includes(model) ? ["claude","-p","--permission-mode","bypassPermissions","--model",model] : null,
    progress: () => null, login: "",
  },
  codex: {
    command(model) {
      if (model !== undefined && !native.codex.includes(model)) return null;
      return ["codex", "exec", "--ephemeral", "--skip-git-repo-check", "--json", ...(model ? ["-m", model] : []), "-C", "/work", "-o", "/out/answer.md", "-"];
    },
    progress: codexProgress,
    login: ".codex/auth.json",
  },
};

export const KNOWN = Object.keys(ADAPTERS);
