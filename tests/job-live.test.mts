import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS, type Line } from "../lib/agents.ts";
import type { Ticket } from "../lib/broker.ts";
import { jobActive, type Probe } from "../lib/job-live.ts";

const agent = AGENTS.codex;
const owner = "vercel:user:u_1";
const env = { RUNNER_OWNER: owner, VERCEL_PROJECT_ID: "prj_1", BOARD_PROFILE: "serg" } as unknown as NodeJS.ProcessEnv;
const line = (id: string, actor: string, text = "hi", labels: Record<string, string> = {}): Line => ({ id, text, createdAt: "", by: { actor }, author: { handle: actor }, labels });
// The board assigns its own id to the status line; the key it was posted under (`codex-status-<job>`) is not that id.
const ticket: Ticket = { repo: "o/r", repoId: "1", agent: "codex", thread: "t", job: "ask", status: "msg_server_9", run: "wrun_1", exp: 9e9 };
const working = { [agent.key]: "working" };
const thread = (...more: Line[]): Line[] => [line("ask", owner, "go"), line("msg_server_9", `${agent.profile}`, "On it", working), ...more];
const probe = (lines: Line[] | Error, run: string | Error = "running"): Probe => ({
  thread: async () => { if (lines instanceof Error) throw lines; return lines; },
  run: async () => { if (run instanceof Error) throw run; return run; },
});

test("the status line is matched by the board's id for it, not by the key it was posted under", async () => {
  assert.equal(await jobActive(ticket, env, probe(thread())), true);
  // A line carrying only the posting key never counts: the board's id is what the ticket holds.
  const keyed = [line("ask", owner), line(`codex-status-ask`, agent.profile, "On it", working)];
  assert.equal(await jobActive(ticket, env, probe(keyed)), false);
  // A status line of another job doesn't count either.
  assert.equal(await jobActive({ ...ticket, status: "msg_other" }, env, probe(thread())), false);
});

test("a settled status line, an unknown agent, or a thread that can't be read ends the job", async () => {
  const settled = [line("ask", owner), line("msg_server_9", agent.profile, "Done", { [agent.key]: "finished" })];
  assert.equal(await jobActive(ticket, env, probe(settled)), false);
  assert.equal(await jobActive({ ...ticket, agent: "nobody" }, env, probe(thread())), false);
  assert.equal(await jobActive(ticket, env, probe(new Error("board down"))), false);
});

test("a run that isn't running ends the job, though the status still says working", async () => {
  for (const state of ["cancelled", "failed", "completed", "pending"]) assert.equal(await jobActive(ticket, env, probe(thread(), state)), false, state);
  assert.equal(await jobActive(ticket, env, probe(thread(), new Error("unreachable"))), false);
});

test("the owner's stop after the request ends the job; another's, or one before it, doesn't", async () => {
  assert.equal(await jobActive(ticket, env, probe(thread(line("s", owner, "stop")))), false);
  assert.equal(await jobActive(ticket, env, probe(thread(line("s", "vercel:user:u_2", "stop")))), true);
});

test("a live job loses its round ticket on a reviewer handback, including tagged verdicts", async () => {
  const scoped = { ...ticket, round: { asked: "ask", branch: "fix/a" } };
  assert.ok(await jobActive(scoped, env, probe(thread())));
  for (const verdict of ["BLOCK for PR #3", "@[site+codex] **BLOCK** — fix it", "Review verdict: BLOCK", "REQUEST_CHANGES", "PASS at abc1234"]) {
    assert.equal(await jobActive(scoped, env, probe(thread(line("review", "reviewer", verdict)))), false, verdict);
  }
  assert.equal(await jobActive({ ...scoped, round: { ...scoped.round, asked: "missing" } }, env, probe(thread())), false);
});
