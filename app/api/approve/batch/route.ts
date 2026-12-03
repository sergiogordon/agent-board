import { readEnv } from "@/lib/agents";
import { readAssertion } from "@/lib/approval-link";
import { defaultLevel, expiresAt, targetOf } from "@/lib/approval";
import { checkPasskey, pendingAll, passkeyRequired } from "@/lib/approvals";
import { approveOne, loadCandidate } from "@/lib/batch-board";
import { contentHash, liveOps, planFacts } from "@/lib/batch";
import { approveBatch } from "@/lib/batch-handler";
import { AGENTS } from "@/lib/agents";
import { fail, sameOrigin } from "@/lib/board";
import { passkeyMissing } from "@/lib/deepsec";

const noStore = { "cache-control": "no-store" };

/**
 * Every request waiting for the owner, across all channels: pending only (decided and expired ones aren't listed), each
 * with its content `hash` and its level, so the page can show production plainly and the passkey can sign over it.
 */
export async function GET() {
  try {
    const env = readEnv(process.env);
    const { found, incomplete } = await pendingAll();
    const approvals = found.map(({ message, request, agent }) => ({
      id: message.id,
      thread: message.re ?? message.id,
      channel: message.channel,
      agent: AGENTS[agent].name,
      plan: request.plan,
      repo: request.repo,
      project: request.project,
      level: defaultLevel(request),
      target: targetOf(request),
      askedAt: message.createdAt,
      expiresAt: expiresAt(message.createdAt),
      hash: contentHash(AGENTS[agent].name, request),
      liveOps: liveOps(request),
      ...planFacts(request),
    }));
    return Response.json({ approvals, incomplete, passkey: passkeyRequired(), on: env.on.length }, { headers: noStore });
  } catch (error) {
    return fail(error);
  }
}

/**
 * The owner approving the ticked requests with one passkey. Body: `{ items: [{ id, thread, hash, prod }], passkey }`.
 * Every item is checked against the request as it stands (all or nothing), the passkey must have signed exactly that
 * list, and only then is each approved through the same path a single approval takes. Unticked requests aren't touched.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { items?: unknown; passkey?: unknown } | null;
  try {
    const reply = await approveBatch(
      {
        sameOrigin: sameOrigin(request),
        setupProblem: () => passkeyMissing(passkeyRequired()),
        checkPasskey: (purpose) => checkPasskey(readAssertion(body?.passkey), purpose),
        load: loadCandidate,
        approve: approveOne,
      },
      body,
    );
    return Response.json(reply.body, { status: reply.status });
  } catch (error) {
    return fail(error);
  }
}
