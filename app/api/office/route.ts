import { connection } from "next/server";
import { team } from "@/lib/board";
import { mapLimit, SEEN_PARALLEL } from "@/lib/live";
import { OFFICE_URL, readOffice, withRunning } from "@/lib/office";

/** Live jobs per agent key, from the newest messages of each channel: status lines still labelled "working". Best effort. */
async function running(): Promise<Record<string, number>> {
  const count: Record<string, number> = {};
  try {
    const channels = await team.channels({ limit: 200 });
    const pages = await mapLimit(channels.channels, SEEN_PARALLEL, (channel) => team.channel(channel.path).messages({ limit: 10 }).catch(() => null));
    for (const message of pages.flatMap((page) => page?.messages ?? [])) {
      if (message.deleted) continue;
      for (const [key, value] of Object.entries(message.labels ?? {})) if (value === "working") count[key] = (count[key] ?? 0) + 1;
    }
  } catch {}
  return count;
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
