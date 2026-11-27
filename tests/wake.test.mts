import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { send } from "../lib/wake.ts";

const secret = "k".repeat(32);

function recorder(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response("", { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

test("signs the exact body with the timestamp, so a receiver can check it", async () => {
  const { calls, fetcher } = recorder();
  await send({ url: "https://grok.example/hook", secret, headers: {} }, "m_2:claude:finished", { event: "job.finished" }, "grok", fetcher);
  const [{ url, init }] = calls;
  const headers = init.headers as Record<string, string>;
  assert.equal(url, "https://grok.example/hook");
  assert.equal(init.redirect, "error");
  assert.equal(headers["x-board-delivery"], "m_2:claude:finished");
  const expected = `sha256=${createHmac("sha256", secret).update(`${headers["x-board-timestamp"]}.${init.body}`).digest("hex")}`;
  assert.equal(headers["x-board-signature"], expected);
  assert.equal(headers.authorization, undefined);
});

test("writes the versioned form, with the same timestamp and HMAC, when a hook asks for it", async () => {
  const { calls, fetcher } = recorder();
  await send({ url: "https://grok.example/hook", secret, headers: {}, signature: "versioned" }, "d", { event: "job.finished" }, "grok", fetcher);
  const [{ init }] = calls;
  const headers = init.headers as Record<string, string>;
  const timestamp = headers["x-board-timestamp"];
  assert.match(timestamp, /^\d+$/);
  const hex = createHmac("sha256", secret).update(`${timestamp}.${init.body}`).digest("hex");
  assert.equal(headers["x-board-signature"], `t=${timestamp},v1=${hex}`);
});

test("counts only a good answer as delivered", async () => {
  const { fetcher } = recorder(500);
  await assert.rejects(send({ url: "https://grok.example/hook", secret, headers: {} }, "d", {}, "grok", fetcher), /grok answered 500/);
});
