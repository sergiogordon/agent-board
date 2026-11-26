import { connection } from "next/server";
import { fail, team } from "@/lib/board";

/** The newest messages in every channel, for the browser's notifications. */
export async function GET() {
  // Read at request time, never while the site is built.
  await connection();
  try {
    const [channels, actors, me] = await Promise.all([team.channels({ limit: 50 }), team.actors(), team.me()]);
    // A channel that can't be read is left out rather than failing them all.
    const pages = await Promise.all(channels.channels.map((channel) => team.channel(channel.path).messages({ limit: 30 }).catch(() => null)));
    const messages = pages
      .flatMap((page) => page?.messages ?? [])
      .map(({ id, re, channel, text, deleted, labels, author, by }) => ({ id, re, channel, text, deleted, labels, author: { id: by.actor, name: author?.name ?? "Someone" } }));
    return Response.json(
      {
        messages,
        // The owner in person: typing here, or signed in as themself.
        me: [me.actor, process.env.RUNNER_OWNER].filter(Boolean),
        names: Object.fromEntries(actors.map((actor) => [actor.id, actor.name])),
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return fail(error);
  }
}
