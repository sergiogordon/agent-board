import { workerDeps } from "@/lib/worker-live";
import { handleWorker } from "@/lib/worker-api";

/** A claim may wait up to 25 seconds for a job, so the function stays open a little longer. */
export const maxDuration = 40;

/** Calls from a worker daemon that aren't about one job: `register`, `heartbeat` and `claim`. See docs/worker-queue.md. */
export async function POST(request: Request, { params }: { params: Promise<{ op: string }> }) {
  const { op } = await params;
  const deps = workerDeps();
  if (!deps || !["register", "heartbeat", "claim"].includes(op)) return Response.json({ error: "Not found." }, { status: 404 });
  const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
  const raw = await request.text().catch(() => "");
  if (raw.length > 100_000) return Response.json({ error: "Too long." }, { status: 413 });
  let body: unknown = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return Response.json({ error: "Send JSON." }, { status: 400 });
  }
  try {
    const { status, body: out } = await handleWorker(deps, { op, token, body });
    return Response.json(out, { status, headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.error("worker call failed:", error instanceof Error ? error.message : "unknown error");
    return Response.json({ error: "The board couldn't answer. Try again." }, { status: 503 });
  }
}
