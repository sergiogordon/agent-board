import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

// Execute the actual workflow with its external steps replaced, without a live board or workflow engine.
async function run(scenario: "finish-race" | "retry-finish-race" | "fallback" | "expired") {
  let now = 2_000_000_000_000;
  const started = now - (scenario === "expired" ? 1800 : 1200) * 1000;
  const deadline = started + 1800_000;
  let looks = 0;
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
      collectFromWorker: async () => ({ note: null, text: "worker result" }),
    },
    job: {
      begin: async () => ({ status: "status" }),
      claim: async () => null,
      stopping: async () => false,
      recall: async () => null,
      note: async () => {},
      launch: async (_input: unknown, _status: string, began: number) => { launched = began; return { ok: true }; },
      check: async () => "done",
      collect: async () => ({ note: null, text: "sandbox result" }),
      settle: async (_input: unknown, _status: string, _note: string, text: string) => { answer = text; },
      report: async () => {}, remember: async () => {}, shutDown: async () => {},
    },
  };
  const key = `__workerWorkflow_${scenario.replaceAll("-", "_")}`;
  (globalThis as Record<string, unknown>)[key] = deps;
  try {
    const source = readFileSync(new URL("../workflows/agent.ts", import.meta.url), "utf8")
      .replace(/^import .*;\n/gm, "")
      .replaceAll("Date.now()", "clock()")
      .replace('export async function agentJob', `const { now: clock, LIMITS, renewDue, createHook, sleep, lane, job } = globalThis.${key};\nexport async function agentJob`);
    const mod = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString("base64")}`);
    const result = await mod.agentJob({ agent: "codex", id: "ask", thread: "thread", channel: "inbox" });
    return { launched, answer, result, deadline };
  } finally { delete (globalThis as Record<string, unknown>)[key]; }
}

for (const scenario of ["finish-race", "retry-finish-race"] as const) {
  test(`${scenario}: workflow collects the completed worker result without Sandbox`, async () => {
    const out = await run(scenario);
    assert.equal(out.answer, "worker result");
    assert.equal(out.launched, undefined);
  });
}

test("fallback passes the original execution budget to Sandbox", async () => {
  const out = await run("fallback");
  assert.equal(out.launched! + 1800, out.deadline / 1000);
  assert.equal(out.answer, "sandbox result");
});

test("an exhausted worker budget cannot start Sandbox", async () => {
  const out = await run("expired");
  assert.equal(out.launched, undefined);
  assert.equal(out.result.outcome, "timeout");
});
