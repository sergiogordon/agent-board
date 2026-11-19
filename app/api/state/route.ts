import { fail, team } from "@/lib/board";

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
      { channels: channels.channels, closed, actors, messages: page.messages, schedules, me: { actor: me.actor, name: me.name, handle: me.handle } },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return fail(error);
  }
}
