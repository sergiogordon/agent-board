import { connection } from "next/server";
import { fail, team } from "@/lib/board";
import { lastPosts } from "@/lib/live";

/** When each actor last posted in any channel, so the sidebar doesn't depend on the channel that's open. */
export async function GET() {
  await connection();
  try {
    const channels = await team.channels({ limit: 200 });
    // A channel that can't be read is left out rather than failing them all.
    const pages = await Promise.all(channels.channels.map((channel) => team.channel(channel.path).messages({ limit: 10 }).catch(() => null)));
    const seen = lastPosts(pages.flatMap((page) => page?.messages ?? []).filter((message) => !message.deleted));
    return Response.json({ seen }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}
