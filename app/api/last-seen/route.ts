import { connection } from "next/server";
import { fail, team } from "@/lib/board";
import { lastPosts, mapLimit, SEEN_PARALLEL } from "@/lib/live";

/**
 * When each actor last posted in any channel, so the sidebar doesn't depend on the channel that's open.
 *
 * It is a snapshot of the newest 10 messages in each of the first 200 channels, read 8 channels at a time. An actor
 * whose latest post is older than its channel's newest 10, or in a channel past the 200th or one that can't be read,
 * isn't in it; the sidebar merges it with the open channel's own messages and with the live feed.
 */
export async function GET() {
  await connection();
  try {
    const channels = await team.channels({ limit: 200 });
    // A channel that can't be read is left out rather than failing them all.
    const pages = await mapLimit(channels.channels, SEEN_PARALLEL, (channel) => team.channel(channel.path).messages({ limit: 10 }).catch(() => null));
    const seen = lastPosts(pages.flatMap((page) => page?.messages ?? []).filter((message) => !message.deleted));
    return Response.json({ seen }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}
