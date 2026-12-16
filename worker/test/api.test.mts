import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { ApiError, makeClient } from "../src/api.mts";

const TOKEN = "w_0123456789abcdef0123";

async function board(handler: (path: string, body: Record<string, unknown>, headers: Record<string, string | string[] | undefined>) => [number, unknown]) {
  const seen: { path: string; body: Record<string, unknown>; headers: Record<string, string | string[] | undefined> }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ path: req.url ?? "", body, headers: req.headers });
      const [status, data] = handler(req.url ?? "", body, req.headers);
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, close: () => server.close() };
}

test("register, heartbeat, claim, progress and finish use the protocol's paths and bearer token", async () => {
  const b = await board((path) => {
    if (path === "/api/worker/register") return [200, { worker: "w1", claimSeconds: 60, leaseSeconds: 90, heartbeatSeconds: 15 }];
    if (path === "/api/worker/heartbeat") return [200, { disabled: false, stop: ["j9"] }];
    if (path === "/api/worker/claim") return [200, { job: { id: "j1", claim: "c1", agent: "codex", prompt: "hi", seconds: 1800, leaseSeconds: 90 } }];
    return [200, { ok: true }];
  });
  const client = makeClient({ board: b.url, token: TOKEN, bypass: "byp" });
  assert.equal((await client.register({ name: "pc", version: "1", agents: ["codex"], maxJobs: 1 })).worker, "w1");
  assert.deepEqual(await client.heartbeat([{ job: "j1", claim: "c1" }]), { disabled: false, stop: ["j9"] });
  assert.equal((await client.claim(25)).job?.id, "j1");
  await client.progress("j1", "c1", "working");
  await client.finish("j1", "c1", { outcome: "ok", answer: "done" });
  assert.deepEqual(b.seen.map((s) => s.path), ["/api/worker/register", "/api/worker/heartbeat", "/api/worker/claim", "/api/worker/jobs/j1/progress", "/api/worker/jobs/j1/finish"]);
  assert.equal(b.seen[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(b.seen[0].headers["x-vercel-protection-bypass"], "byp");
  assert.deepEqual(b.seen[1].body, { running: [{ job: "j1", claim: "c1" }] });
  assert.deepEqual(b.seen[2].body, { wait: 25, supportsModel: true });
  assert.deepEqual(b.seen[4].body, { claim: "c1", outcome: "ok", answer: "done" });
  b.close();
});

test("401 and 403 are denials and are not retried", async () => {
  const b = await board(() => [401, { error: "no" }]);
  const client = makeClient({ board: b.url, token: TOKEN }, { sleep: async () => {} });
  await assert.rejects(client.register({ name: "pc", version: "1", agents: ["codex"], maxJobs: 1 }), (e: ApiError) => e.denied && e.status === 401);
  assert.equal(b.seen.length, 1);
  b.close();
});

test("409 is a lost claim and is not retried", async () => {
  const b = await board(() => [409, { error: "claim_lost" }]);
  const client = makeClient({ board: b.url, token: TOKEN }, { sleep: async () => {} });
  await assert.rejects(client.finish("j", "c", { outcome: "ok", answer: "x" }), (e: ApiError) => e.lost);
  assert.equal(b.seen.length, 1);
  b.close();
});

test("a 503 is retried with backoff and then succeeds; the token is never in the error", async () => {
  let n = 0;
  const b = await board(() => (++n < 3 ? [503, {}] : [200, { ok: true }]));
  const waits: number[] = [];
  const client = makeClient({ board: b.url, token: TOKEN }, { sleep: async (ms) => void waits.push(ms) });
  await client.finish("j", "c", { outcome: "failed", problem: "p" });
  assert.equal(n, 3);
  assert.equal(waits.length, 2);
  b.close();
  const down = makeClient({ board: "http://127.0.0.1:1", token: TOKEN }, { sleep: async () => {}, tries: 2 });
  await assert.rejects(down.finish("j", "c", { outcome: "ok" }), (e: Error) => !e.message.includes(TOKEN));
});
