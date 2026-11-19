import { fail, team } from "@/lib/board";

export async function GET(request: Request) {
  const channel = new URL(request.url).searchParams.get("channel") ?? "general";
  try {
    const [channels, actors, page, me] = await Promise.all([
      team.channels({ limit: 200 }),
      team.actors(),
      team.channel(channel).messages({ limit: 200 }),
      team.me(),
    ]);
    return Response.json(
      { channels: channels.channels, actors, messages: page.messages, me: { actor: me.actor, name: me.name, handle: me.handle } },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return fail(error);
  }
}
