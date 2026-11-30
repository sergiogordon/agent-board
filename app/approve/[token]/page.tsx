import { Suspense } from "react";
import { LinkApproval } from "@/components/link-approval";

/** Where a one-tap approval link opens: the request, and approving it with the owner's passkey. */
export default function ApproveLink() {
  return (
    <main className="mx-auto flex min-h-full max-w-md flex-col justify-center p-5 pt-[max(1.25rem,env(safe-area-inset-top))] pr-[max(1.25rem,env(safe-area-inset-right))] pb-[max(1.25rem,env(safe-area-inset-bottom))] pl-[max(1.25rem,env(safe-area-inset-left))]">
      <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
        <LinkApproval />
      </Suspense>
    </main>
  );
}
