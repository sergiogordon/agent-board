"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { KeyRound, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { makePasskey, type PasskeyAsk, signWithPasskey } from "@/lib/passkey-client";

type Shown = { agent: string; channel: string; plan: string; target: string; level: "changes" | "production"; limited: { branch: string; op: string } | null; standing: { branch: string; days: number } | null; expiresAt: string; state: string; passkey: PasskeyAsk | null };

async function post(body: unknown) {
  const response = await fetch("/api/approve/link", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? "That didn't work. Try again.");
  return data as { state?: string };
}

/** One request from an approval link: approve it with the passkey, or reject it. */
export function LinkApproval() {
  const { token } = useParams<{ token: string }>();
  const [shown, setShown] = useState<Shown | null>(null);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState(false);
  const [done, setDone] = useState("");

  useEffect(() => {
    fetch(`/api/approve/link?${new URLSearchParams({ token })}`)
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error ?? "Couldn't load this request.");
        setShown(data);
      })
      .catch((failure) => setProblem(failure instanceof Error ? failure.message : "Couldn't load this request."));
  }, [token]);

  async function choose(decision: "approve" | "reject") {
    if (!shown || busy) return;
    setBusy(true);
    setProblem("");
    try {
      const passkey = decision === "approve" ? (shown.passkey ? await signWithPasskey(shown.passkey) : undefined) : undefined;
      const result = await post({ token, decision, passkey, ...(shown.level === "production" ? { confirm: "prod" } : {}) });
      setDone(result.state === "rejected" ? "Rejected. No access was given." : "Approved. The agent starts one job with this access.");
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : "That didn't work. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!shown) return <p className="text-sm text-muted-foreground">{problem || "Loading…"}</p>;
  const production = shown.level === "production";
  const open = shown.state === "pending" && !done;
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm dark:border-amber-900 dark:bg-amber-950/40">
      <p className="flex items-center gap-1.5 font-medium">
        <ShieldCheck className="size-4" /> {shown.agent} asks for your approval
      </p>
      <p className="mt-2 break-words text-foreground/90">{shown.plan}</p>
      <p className="mt-2 text-xs text-muted-foreground">
        {production ? "Production" : "Changes"} access, for one job, on {shown.target}. In #{shown.channel}.
      </p>
      {shown.limited && !production && (
        <p className="mt-2 text-xs text-muted-foreground">
          Limited to {shown.limited.op === "fast-forward" ? "fast-forwarding" : shown.limited.op === "create" ? "creating and pushing to" : "replacing"} <code>{shown.limited.branch}</code>: no other branch, pull request, issue or merge.
        </p>
      )}
      {shown.standing && !production && (
        <p className="mt-2 text-xs text-muted-foreground">
          This approval also covers later fast-forward pushes to <code>{shown.standing.branch}</code> by {shown.agent} in this thread, until the branch is merged or closed, or {shown.standing.days} days. Main, new branches, force pushes, merges and deploys still need a fresh approval.
        </p>
      )}
      {production && <p className="mt-2 text-xs font-medium text-destructive">This can change your live site.</p>}
      {open ? (
        <>
          {production && (
            <label className="mt-3 flex gap-2 text-xs">
              <input type="checkbox" checked={live} onChange={(event) => setLive(event.target.checked)} />
              <span>I&apos;m approving production access.</span>
            </label>
          )}
          <div className="mt-3 flex gap-2">
            <Button size="sm" variant={production ? "destructive" : "default"} disabled={busy || (production && !live)} onClick={() => choose("approve")}>
              {busy ? "Working…" : "Approve with passkey"}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => choose("reject")}>
              Reject
            </Button>
          </div>
        </>
      ) : (
        <p className="mt-3 font-medium">{done || `This request is ${shown.state}.`}</p>
      )}
      {problem && <p className="mt-2 text-destructive">{problem}</p>}
    </div>
  );
}

/** Makes a passkey on this device and shows the value to save as `APPROVAL_PASSKEY`. */
export function PasskeySetup() {
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState("");
  return (
    <div className="space-y-3 text-sm">
      <p className="flex items-center gap-1.5 font-medium">
        <KeyRound className="size-4" /> Your approval passkey
      </p>
      <p className="text-muted-foreground">
        Make it on the phone you approve from. Then add the value below to the Vercel project as APPROVAL_PASSKEY (separate several with commas) and redeploy. It&apos;s a
        public key, not a secret.
      </p>
      <Button
        size="sm"
        onClick={() => {
          setProblem("");
          makePasskey("Agent board approvals")
            .then(setValue)
            .catch((failure) => setProblem(failure instanceof Error ? failure.message : "Couldn't make a passkey."));
        }}
      >
        Make passkey
      </Button>
      {value && <textarea readOnly value={value} className="h-28 w-full rounded-lg border bg-background p-2 font-mono text-xs" onFocus={(event) => event.target.select()} />}
      {problem && <p className="text-destructive">{problem}</p>}
    </div>
  );
}
