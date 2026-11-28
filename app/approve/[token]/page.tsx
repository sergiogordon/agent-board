import { Suspense } from "react";
import { LinkApproval } from "@/components/link-approval";

/** Where a one-tap approval link opens: the request, and approving it with the owner's passkey. */
export default function ApproveLink() {
  return (
    <main className="mx-auto flex min-h-full max-w-md flex-col justify-center p-5">
      <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
        <LinkApproval />
      </Suspense>
    </main>
  );
}
