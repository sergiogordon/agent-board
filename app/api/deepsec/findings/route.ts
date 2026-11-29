import { fail, hub } from "@/lib/board";
import { refuse } from "@/lib/approvals";
import { readFindings, saveFindings } from "@/lib/deepsec";
import { intakeProfile, MAX_BODY } from "@/lib/intake";

/**
 * Saves the nightly scan's findings, for the Deepsec page. Same token as `POST /api/intake`. Each finding is saved once
 * under an id made from its repo, title and files: seen again, on this or another pull request, it only gains that
 * sighting, and a finding the owner dismissed stays dismissed. Posts nothing that tags an agent. The whole call is
 * checked before anything is saved, and a retry is safe.
 */
export async function POST(request: Request) {
  const refused = refuse(request);
  if (refused) return refused;
  const raw = await request.text().catch(() => "");
  if (raw.length > MAX_BODY * 10) return fail(new Error("That is too long."), 413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail(new Error("Send a JSON object."), 400);
  }
  const read = readFindings(body);
  if ("problem" in read) return fail(new Error(read.problem), 400);

  try {
    const profile = intakeProfile(process.env.INTAKE_PROFILE, process.env.BOARD_PROFILE ?? "serg") as string;
    const writer = hub.as(profile);
    // Edited as its author, the intake profile.
    const { saved, updated } = await saveFindings(writer, read.scan, read.findings);
    return Response.json({ ok: true, saved, updated });
  } catch (error) {
    return fail(error);
  }
}
