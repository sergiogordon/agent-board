"use client";

import { useCallback, useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { keepBound } from "@/lib/batch";
import { signWithPasskey } from "@/lib/passkey-client";
import { cn } from "@/lib/utils";

type Row = { id: string; thread: string; channel: string; agent: string; plan: string; repo: string; project: string; level: "changes" | "production"; target: string; askedAt: string; expiresAt: string; hash: string; liveOps: string | null };
type Result = { id: string; ok: boolean; state?: string; already?: boolean; error?: string };

async function call(url: string, init?: RequestInit) {
  const response = await fetch(url, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const refused = Array.isArray(data.refused) ? ` ${data.refused.map((each: { error: string }) => each.error).join(" ")}` : "";
    throw new Error(`${data.error ?? "That didn't work. Try again."}${refused}`);
  }
  return data;
}

const post = (url: string, body: unknown) => call(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Every request waiting for you. Tick the ones you want, approve them all with one passkey tap. Nothing starts ticked. */
export function BatchApprovals({ onOpen }: { onOpen: (channel: string, thread: string) => void }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [passkey, setPasskey] = useState(true);
  // Each tick and acknowledgement is bound to the request id and the content hash the owner reviewed (id -> hash).
  const [ticked, setTicked] = useState<Map<string, string>>(new Map());
  const [prod, setProd] = useState<Map<string, string>>(new Map());
  const [incomplete, setIncomplete] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [results, setResults] = useState<Result[]>([]);

  const load = useCallback(() => {
    call("/api/approve/batch", { cache: "no-store" })
      .then((data) => {
        setRows(data.approvals);
        setPasskey(data.passkey);
        setIncomplete(Array.isArray(data.incomplete) ? data.incomplete : []);
        // Drop ticks for requests that are gone or whose content changed, so a stale tick or acknowledgement never rides along.
        const keep = (current: Map<string, string>) => keepBound(current, data.approvals as Row[]);
        setTicked(keep);
        setProd(keep);
      })
      .catch((failure) => setProblem(failure instanceof Error ? failure.message : "Couldn't load the requests."));
  }, []);
  useEffect(load, [load]);

  const flip = (set: (update: (current: Map<string, string>) => Map<string, string>) => void, row: Row) =>
    set((current) => {
      const next = new Map(current);
      if (!next.delete(row.id)) next.set(row.id, row.hash);
      return next;
    });
  const tick = (row: Row) => {
    flip(setTicked, row);
    // Unticking also withdraws the production acknowledgement.
    setProd((current) => {
      const next = new Map(current);
      next.delete(row.id);
      return next;
    });
  };
  const ticks = (row: Row) => ticked.get(row.id) === row.hash;
  const acknowledged = (row: Row) => prod.get(row.id) === row.hash;

  const chosen = (rows ?? []).filter(ticks);
  const ready = chosen.length > 0 && chosen.every((each) => each.level === "changes" || acknowledged(each));
  const production = chosen.filter((each) => each.level === "production").length;

  async function approve() {
    if (!ready || busy) return;
    setBusy(true);
    setProblem("");
    setResults([]);
    try {
      const items = chosen.map((each) => ({ id: each.id, thread: each.thread, hash: each.hash, prod: each.level === "production" && acknowledged(each) }));
      const ask = await post("/api/approve/batch/challenge", { items });
      const signed = ask.passkey ? await signWithPasskey(ask.passkey) : undefined;
      const done = await post("/api/approve/batch", { items, passkey: signed });
      setResults(done.results);
      setTicked(new Map());
      setProd(new Map());
      load();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : "Couldn't approve. Try again.");
      load();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-5">
      <div className="mx-auto max-w-3xl space-y-3">
        <p className="text-sm text-muted-foreground">
          Requests agents are waiting on, newest first. Tick the ones you want and approve them together with one passkey tap. Each runs as if you approved it on its own; anything you
          don&apos;t tick stays pending.
        </p>
        {!passkey && <p className="text-sm font-medium text-destructive">Approving here needs your passkey, and none is set up: set APPROVAL_LINK_SECRET and APPROVAL_PASSKEY first.</p>}
        {incomplete.length > 0 && (
          <p className="text-sm font-medium text-destructive" role="alert">
            This list may be missing requests: {incomplete.join(" ")} Reload to try again.
          </p>
        )}
        {rows === null ? (
          <p className="text-sm text-muted-foreground">{problem || "Loading…"}</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing is waiting for approval.</p>
        ) : (
          <ul className="space-y-2">
            {rows.map((row) => {
              const live = row.level === "production";
              const on = ticks(row);
              return (
                <li key={row.id} className={cn("rounded-xl border p-3 text-sm", live ? "border-red-400 bg-red-50 dark:border-red-900 dark:bg-red-950/40" : "border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40")}>
                  <label className="flex gap-3">
                    <input type="checkbox" className="mt-1" checked={on} disabled={busy} onChange={() => tick(row)} aria-label={`Select the request from ${row.agent}`} />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{row.agent}</span>
                        <span className={cn("rounded px-1.5 py-0.5 text-xs font-medium", live ? "bg-red-600 text-white" : "bg-muted text-foreground")}>{live ? "PRODUCTION" : "Changes"}</span>
                        <span className="text-xs text-muted-foreground">on {row.target}</span>
                      </span>
                      <span className="mt-1 block break-words text-foreground/90">{row.plan}</span>
                      <span className="mt-1 block text-xs text-muted-foreground">
                        #{row.channel} · asked {new Date(row.askedAt).toLocaleString()} · expires {new Date(row.expiresAt).toLocaleString()}
                      </span>
                    </span>
                  </label>
                  {live && <p className="mt-2 pl-7 text-xs font-medium text-destructive">This can change your live site: push to main, merge, or change the Vercel project.</p>}
                  {row.liveOps && <p className={cn("mt-2 pl-7 text-xs font-medium", live ? "text-destructive" : "text-amber-800 dark:text-amber-300")}>{row.liveOps}</p>}
                  {live && on && (
                    <label className="mt-2 flex gap-2 pl-7 text-xs">
                      <input type="checkbox" checked={acknowledged(row)} disabled={busy} onChange={() => flip(setProd, row)} />
                      <span>I&apos;m approving production access for this one.</span>
                    </label>
                  )}
                  <p className="mt-2 pl-7 text-xs">
                    <button type="button" className="underline" onClick={() => onOpen(row.channel, row.thread)}>
                      Open thread
                    </button>
                  </p>
                </li>
              );
            })}
          </ul>
        )}
        {rows && rows.length > 0 && (
          <div className="sticky bottom-0 flex items-center gap-3 bg-background/90 py-3 backdrop-blur">
            <Button variant={production ? "destructive" : "default"} disabled={!ready || busy || !passkey} onClick={approve}>
              <ShieldCheck className="size-4" /> {busy ? "Approving…" : `Approve ${chosen.length || ""} selected with passkey`.replace("  ", " ")}
            </Button>
            <span className="text-xs text-muted-foreground">{production ? `${production} production — acknowledge each one.` : "Nothing is selected for you."}</span>
          </div>
        )}
        {problem && rows !== null && <p className="text-sm text-destructive">{problem}</p>}
        {results.length > 0 && (
          <ul className="space-y-1 text-sm">
            {results.map((each) => (
              <li key={each.id} className={each.ok ? "" : "text-destructive"}>
                {each.id}: {each.ok ? (each.already ? "already approved" : "approved") : (each.error ?? "failed")}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
