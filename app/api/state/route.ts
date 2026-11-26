import { fail, team } from "@/lib/board";
import { AGENTS, isAgent, pickable, readEnv, watchesItself } from "@/lib/agents";
import { readHooks } from "@/lib/wake";

/** Channels that a grant closes to everyone: `{ "name/": [] }` for the `everyone` principal. */
async function closedChannels(): Promise<string[]> {
  try {
    const grants = await team.grants();
    const closed = new Set<string>();
    for (const grant of grants) {
      const everyone = grant.principals.some((principal) => principal.kind === "everyone");
      if (!everyone) continue;
      for (const [pattern, can] of Object.entries(grant.can as Record<string, unknown>)) {
        if (Array.isArray(can) && can.length === 0) closed.add(pattern.replace(/\/$/, ""));
      }
    }
    return [...closed];
  } catch {
    return [];
  }
}

/** The agents a tag wakes: ones with a webhook, sandbox agents whose runner is on, and ones that watch for themselves. */
function wakeable(actors: { id: string; handle: string }[]): string[] {
  const hooks = readHooks(process.env.AGENT_WEBHOOKS);
  const env = readEnv(process.env);
  return actors
    .filter((actor) => hooks[actor.id] || hooks[actor.handle] || env.on.some((key) => isAgent(actor.id, AGENTS[key], env)) || watchesItself(actor.id, env, process.env.SELF_WAKING))
    .map((actor) => actor.id);
}

export async function GET(request: Request) {
  const channel = new URL(request.url).searchParams.get("channel") ?? "general";
  try {
    const [channels, actors, page, me, schedules, closed] = await Promise.all([
      team.channels({ limit: 200 }),
      team.actors(),
      team.channel(channel).messages({ limit: 200 }),
      team.me(),
      team.schedules({ channel }).catch(() => []),
      closedChannels(),
    ]);
    return Response.json(
      { channels: channels.channels, closed, actors, pickable: pickable(actors, readEnv(process.env)).map((actor) => actor.id), wakes: wakeable(actors), messages: page.messages, schedules, me: { actor: me.actor, name: me.name, handle: me.handle } },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return fail(error);
  }
}
