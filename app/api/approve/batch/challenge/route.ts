import { passkeyRequest, passkeyRequired } from "@/lib/approvals";
import { loadCandidate } from "@/lib/batch-board";
import { batchPurpose, prepare, readItems } from "@/lib/batch";
import { fail, sameOrigin } from "@/lib/board";
import { passkeyMissing } from "@/lib/deepsec";

/**
 * What the passkey must sign for a ticked list: `{ items: [{ id, thread, hash, prod }] }`. The list is checked first, so
 * the owner is never asked for Face ID over something that would be refused.
 */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const body = (await request.json().catch(() => null)) as { items?: unknown } | null;
  const read = readItems(body?.items);
  if ("problem" in read) return fail(new Error(read.problem), 400);
  try {
    const missing = passkeyMissing(passkeyRequired());
    if (missing) return fail(new Error(missing), 503);
    const checked = await prepare(read.items, loadCandidate);
    if ("refused" in checked) return Response.json({ error: "Some of these can't be approved as ticked.", refused: checked.refused }, { status: 409 });
    const asking = passkeyRequest(batchPurpose(read.items));
    if (!asking) return fail(new Error("Approvals need your passkey, but it isn't fully set up here: set APPROVAL_LINK_SECRET and APPROVAL_PASSKEY."), 500);
    return Response.json({ passkey: asking }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}
