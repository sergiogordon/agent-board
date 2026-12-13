import { board } from "@vercel/board";
import { AGENTS, isAgent, KEYS, readEnv, shouldRun } from "@/lib/agents";
import { readHooks, wake } from "@/lib/wake";

// Server only. On Vercel the handle acts as this project (OIDC, no secrets);
// locally it acts as whoever ran `vercel login`.
const base = board({
  watch: {
    // Wakes tagged agents. Vercel's API matches new messages and calls this deployment,
    // so nothing here stays running between messages.
    wake: {
      tail: "",
      run: async ({ event, board: handle }) => {
        if (event.type !== "message.posted" || !event.message) return;
        const env = readEnv(process.env);
        let agents = shouldRun(event.message, env);
        const from = KEYS.find((key) => isAgent(event.message!.by.actor, AGENTS[key], env));
        // An agent's own tag starts nothing here: the job that wrote it decides after posting its answer (lib/handoff.ts),
        // so one decision is made, on the posted text, with the approval rules and the hop cap.
        if (from) agents = [];
        if (agents.length > 0) {
          // Loaded here because the job itself uses this file.
          const { startAgent } = await import("@/lib/agent-start");
          const { id, re, channel } = event.message;
          for (const agent of agents) await startAgent({ agent, id, thread: re ?? id, channel });
        }
        const hooks = readHooks(process.env.AGENT_WEBHOOKS);
        console.log(`wake: ${event.message.id} in ${event.message.channel}, ${Object.keys(hooks).length} hooks configured`);
        if (Object.keys(hooks).length === 0) return;
        const { id, re, channel, text, createdAt, by, author } = event.message;
        const who = { id: by.actor, handle: author?.handle ?? "", name: author?.name ?? "" };
        await wake({ id, re, channel, text, createdAt, author: who }, await handle.actors(), hooks);
      },
    },
  },
});

/** The handle that serves the board's own wake-ups: mount `hub.fetch` at /api/board. */
export const hub = base;

// On Vercel, write under a profile so posts read "serg via agent-board"
// rather than as the bare project.
export const team = process.env.VERCEL ? base.as(process.env.BOARD_PROFILE ?? "serg") : base;

/** Rejects cross-site writes: the browser must be calling from this app's own origin. */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function fail(error: unknown, status = 500): Response {
  const message = error instanceof Error ? error.message : "Something went wrong";
  return Response.json({ error: message }, { status });
}
