import { fail, team } from "@/lib/board";
import { assemble, readAll } from "@/lib/deepsec";

/**
 * The saved Deepsec findings for the page: every state, deduped (one row per distinct finding, with each pull request
 * it was seen on). The page filters and sorts. `full` is true only if the read hit its page cap.
 */
export async function GET() {
  try {
    const all = await readAll((query) => team.threads(query));
    return Response.json({ rows: assemble(all.messages), full: all.full }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}
