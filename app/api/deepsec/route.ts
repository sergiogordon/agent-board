import { fail, team } from "@/lib/board";
import { DEEPSEC_CHANNEL, rowOf } from "@/lib/deepsec";

const LIMIT = 200;

/**
 * The saved Deepsec findings for the page: every state, deduped (one row per distinct finding, with each pull request
 * it was seen on). The page filters and sorts. `full` is true when the channel may hold more than was read.
 */
export async function GET() {
  try {
    const page = await team.channel(DEEPSEC_CHANNEL).messages({ limit: LIMIT });
    const rows = page.messages.filter((message) => !message.re).map(rowOf).filter((row) => row !== null);
    return Response.json({ rows, full: page.messages.length >= LIMIT }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}
