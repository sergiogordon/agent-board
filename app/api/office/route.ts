import { OFFICE_URL, readOffice } from "@/lib/office";

/** The office's live floor (who is working, waiting, done) read on the server, since the office sends no CORS headers. */
export async function GET() {
  try {
    const response = await fetch(`${OFFICE_URL}/api/state`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`The office answered ${response.status}`);
    return Response.json(readOffice(await response.json()), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The office is unreachable";
    return Response.json({ error: message }, { status: 502, headers: { "cache-control": "no-store" } });
  }
}
