import { connection } from "next/server";
import { team } from "@/lib/board";
import { mapLimit, SEEN_PARALLEL } from "@/lib/live";
import { countRunning, OFFICE_URL, readOffice, withRunning } from "@/lib/office";

/** Live jobs per agent key, from the newest messages of each channel: admitted status lines still labelled "working". Best effort: a job older than its channel's newest 30 messages is missed. */
async function running(): Promise<Record<string, number>> {
  try {
    const channels = await team.channels({ limit: 200 });
    const pages = await mapLimit(channels.channels, SEEN_PARALLEL, (channel) => team.channel(channel.path).messages({ limit: 30 }).catch(() => null));
    return countRunning(pages.flatMap((page) => page?.messages ?? []));
  } catch {
    return {};
  }
}

/** The office's live floor (who is working, waiting, done) read on the server, since the office sends no CORS headers. */
export async function GET() {
  await connection();
  try {
    const response = await fetch(`${OFFICE_URL}/api/state`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`The office answered ${response.status}`);
    return Response.json(withRunning(readOffice(await response.json()), await running()), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The office is unreachable";
    return Response.json({ error: message }, { status: 502, headers: { "cache-control": "no-store" } });
  }
}
