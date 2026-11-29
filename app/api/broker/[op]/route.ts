import { broker, liveGithub, readTicket } from "@/lib/broker";
import { githubToken } from "@/lib/github-auth";
import { jobActive } from "@/lib/job-live";

const MAX_BODY = 4_000;

/**
 * Branch writes for an approved `changes` job, which the sandbox firewall can't judge (see lib/broker.ts). The ticket
 * arrives in a header the firewall adds, never in the URL, and is signed here for one repository id, one job and an
 * expiry within the job's time limit; `BROKER_SECRET` is never in a sandbox. The GitHub token used is minted here, for
 * that one repository id, and never leaves.
 */
export async function POST(request: Request, { params }: { params: Promise<{ op: string }> }) {
  const secret = process.env.BROKER_SECRET?.trim() ?? "";
  const { op } = await params;
  const ticket = readTicket(request.headers.get("x-agent-board-ticket") ?? "", secret);
  if (!ticket) return Response.json({ error: "Not allowed." }, { status: 403 });
  const raw = await request.text().catch(() => "");
  if (raw.length > MAX_BODY) return Response.json({ error: "That is too long." }, { status: 413 });
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(raw);
  } catch {}
  try {
    const token = await githubToken({ repos: [ticket.repo], repoIds: [ticket.repoId], write: "changes" });
    if (!token) return Response.json({ error: "The site has no GitHub credential for agents." }, { status: 503 });
    const answer = await broker(op, ticket, body, liveGithub(token), jobActive);
    return Response.json(answer.body, { status: answer.status });
  } catch {
    return Response.json({ error: "The broker couldn't reach GitHub." }, { status: 502 });
  }
}
