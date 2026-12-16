import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.mts";

const ok = { board: "https://board.example.com/", token: "w_0123456789abcdef0123" };

test("a minimal config gets safe defaults", () => {
  const c = parseConfig(ok, { HOME: "/home/me" });
  assert.equal(c.board, "https://board.example.com");
  assert.deepEqual(c.agents, ["codex"]);
  assert.equal(c.maxJobs, 1);
  assert.equal(c.memory, "4g");
  assert.equal(c.workRoot, "/home/me/.agent-board-worker/jobs");
});

test("bad values are all reported together", () => {
  assert.throws(() => parseConfig({ board: "http://evil.example.com", token: "x", agents: ["antigravity"], maxJobs: 0, memory: "lots" }), (e: Error) => /https/.test(e.message) && /token/.test(e.message) && /agents/.test(e.message) && /maxJobs/.test(e.message) && /memory/.test(e.message));
});

test("plain http is allowed only for localhost", () => {
  assert.doesNotThrow(() => parseConfig({ ...ok, board: "http://localhost:3000" }));
  assert.throws(() => parseConfig({ ...ok, board: "http://board.example.com" }));
});
