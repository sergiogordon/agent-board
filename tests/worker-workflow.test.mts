import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

// Execute the actual workflow with its external steps replaced, without a live board or workflow engine.
async function run(scenario: "finish-race" | "retry-finish-race" | "fallback" | "expired" | "stopped" | "dispatch-failure") {
  let now = 2_000_000_000_000;
  const started = now - (scenario === "expired" ? 1800 : 1200) * 1000;
  const deadline = started + 1800_000;
  let looks = 0;
  let reported, settled;
  let progress: { followUp: string[]; reason?: string } | undefined;
  let launched: number | undefined;
  let answer: string | null = null;
  const deps = {
    now: () => now,
    LIMITS: { jobSeconds: 1800, queueSeconds: 3600 },
    renewDue: () => false,
    createHook: () => ({ getConflict: async () => false }),
    sleep: async (delay: number | string) => { now += typeof delay === "number" ? delay : parseInt(delay) * 1000; },
    lane: {
      lane: async () => true,
      offer: async () => 0,
      look: async () => {
        looks++;
        if (scenario === "finish-race") return { state: looks === 1 ? "queued" : "finished" };
        if (scenario === "retry-finish-race") return { state: looks === 1 ? "claimed" : "queued", deadline };
        return { state: looks === 1 ? "claimed" : "lost", deadline };
      },
      withdrawJob: async () => "finished",
      collectFromWorker: async () => ({ note: null, text: "worker result", run: { model: "gpt-6-sol", runner: "gaming-pc" } }),
    },
    job: {
      begin: async () => ({ status: "status" }),
      claim: async () => null,
      stopping: async () => scenario === "stopped",
      recall: async () => null,
      note: async () => {},
      launch: async (_input: unknown, _status: string, began: number) => { launched = began; return { ok: true, model: "gpt-6-sol" }; },
      check: async () => "done",
      collect: async () => ({ note: null, text: "sandbox result" }),
      settle: async (_input: unknown, _status: string, _note: string, text: string, _proof: unknown, run: unknown) => { settled = run; answer = text; return text ? "result" : null; },
      review: async () => {
        if (scenario === "dispatch-failure") throw new Error("dispatch failed");
        return { followUp: ["claude"] };
      },
      report: async (...args: unknown[]) => { reported = args[4]; progress = args[5] as typeof progress; }, remember: async () => {}, shutDown: async () => {},
    },
  };
  const key = `__workerWorkflow_${scenario.replaceAll("-", "_")}`;
  const dir = mkdtempSync(join(tmpdir(), "worker-workflow-"));
  (globalThis as Record<string, unknown>)[key] = deps;
  try {
    const source = readFileSync(new URL("../workflows/agent.ts", import.meta.url), "utf8")
      .replace(/^import .*;\n/gm, "")
      .replaceAll("Date.now()", "clock()")
      .replace('export async function agentJob', `const { now: clock, LIMITS, renewDue, createHook, sleep, lane, job } = globalThis.${key};\nexport async function agentJob`);
    // Use the same native TypeScript loader that runs this test.
    const file = join(dir, "agent.mts");
    writeFileSync(file, source);
    const mod = await import(pathToFileURL(file).href);
    const result = await mod.agentJob({ agent: "codex", id: "ask", thread: "thread", channel: "inbox", reviewOrigin: "origin" });
    return { launched, answer, result, deadline, settled, reported, progress };
  } finally {
    delete (globalThis as Record<string, unknown>)[key];
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const scenario of ["finish-race", "retry-finish-race"] as const) {
  test(`${scenario}: workflow collects the completed worker result without Sandbox`, async () => {
    const out = await run(scenario);
    assert.equal(out.answer, "worker result");
    assert.deepEqual(out.reported, { model: "gpt-6-sol", runner: "gaming-pc" });
    assert.deepEqual(out.settled, out.reported);
    assert.deepEqual(out.progress, { followUp: ["claude"] });
    assert.equal(out.launched, undefined);
  });
}

test("fallback passes the original execution budget to Sandbox", async () => {
  const out = await run("fallback");
  assert.equal(out.launched! + 1800, out.deadline / 1000);
  assert.equal(out.answer, "sandbox result");
  assert.deepEqual(out.progress, { followUp: ["claude"] });
  assert.deepEqual(out.reported, { model: "gpt-6-sol", runner: "Vercel Sandbox" });
  assert.deepEqual(out.settled, out.reported);
});

test("an exhausted worker budget cannot start Sandbox", async () => {
  const out = await run("expired");
  assert.equal(out.launched, undefined);
  assert.equal(out.result.outcome, "timeout");
});

test("a stop before the review job runs prevents either runner from launching", async () => {
  const out = await run("stopped");
  assert.equal(out.result.outcome, "stopped");
  assert.equal(out.launched, undefined);
  assert.equal(out.answer, null);
});

test("dispatch failure still reports the already posted answer", async () => {
  const out = await run("dispatch-failure");
  assert.equal(out.answer, "sandbox result");
  assert.deepEqual(out.progress?.followUp, []);
  assert.match(out.progress?.reason ?? "", /could not confirm/);
});
