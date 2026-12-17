import { board } from "@vercel/board";
import { readEnv, shouldRun } from "@/lib/agents";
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
        // Review answers may quote tags. Only the dedicated follow-up post wakes anyone.
        if (event.message.labels?.review_result) return;
        const env = readEnv(process.env);
        const agents = shouldRun(event.message, env);
        if (agents.length > 0) {
          // Loaded here because the job itself uses this file.
          const { startAgent } = await import("@/lib/agent-start");
          const { id, re, channel } = event.message;
          // The workflow hook covers concurrent deliveries. Persisted status also
          // rejects a late redelivery after the hook retention window.
          if (event.message.labels?.review_origin) {
            const { replies } = await handle.thread(re ?? id);
            const actor = `vercel:project:${env.project}:${env.environment}+${agents[0]}`;
            if (replies.some(line => line.labels?.review_asked === id && line.by.actor === actor)) return;
          }
          for (const agent of agents) await startAgent({
            agent, id, thread: re ?? id, channel,
            reviewOrigin: event.message.labels?.review_origin,
            intake: event.message.labels?.intake,
          });
        }
        if (event.message.labels?.review_origin) return;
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
