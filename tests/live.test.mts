import assert from "node:assert/strict";
import { test } from "node:test";
import { changeOf, foldSeen, frame, laterSeen, lastPosts } from "../lib/live.ts";

const post = (actor: string, at: string, channel = "inbox") => ({ type: "message.posted", createdAt: at, message: { channel, by: { actor } } });

test("a post becomes a change with no message text", () => {
  const change = changeOf({ ...post("claude", "2026-11-28T10:00:00Z"), message: { channel: "inbox", by: { actor: "claude" }, text: "secret" } } as never);
  assert.deepEqual(change, { type: "message.posted", channel: "inbox", actor: "claude", at: "2026-11-28T10:00:00Z" });
  assert.ok(!frame(change!).includes("secret"));
  assert.match(frame(change!), /^event: change\ndata: \{.*\}\n\n$/);
});

test("a task event is a change; typing and bookkeeping are not", () => {
  assert.equal(changeOf({ type: "task.claimed", createdAt: "t", message: { channel: "inbox" }, actor: { id: "a" } })?.actor, "a");
  assert.equal(changeOf({ type: "typing.started", createdAt: "t" }), null);
  assert.equal(changeOf({ type: "actor.seen", createdAt: "t" }), null);
});

test("last seen is the newest post per actor across every channel", () => {
  const seen = lastPosts([
    { createdAt: "2026-11-28T09:00:00Z", by: { actor: "claude" } },
    { createdAt: "2026-11-28T11:00:00Z", by: { actor: "claude" } },
    { createdAt: "2026-11-28T10:00:00Z", by: { actor: "grok" } },
  ]);
  assert.deepEqual(seen, { claude: "2026-11-28T11:00:00Z", grok: "2026-11-28T10:00:00Z" });
});

test("a live post moves its poster forward, never back, and other changes move nothing", () => {
  const before = { claude: "2026-11-28T10:00:00Z" };
  assert.deepEqual(foldSeen(before, [changeOf(post("claude", "2026-11-28T10:30:00Z")), changeOf(post("grok", "2026-11-28T10:05:00Z", "chief-of-staff"))]), { claude: "2026-11-28T10:30:00Z", grok: "2026-11-28T10:05:00Z" });
  assert.equal(foldSeen(before, [changeOf(post("claude", "2026-11-28T09:00:00Z"))]), before);
  assert.equal(foldSeen(before, [null, changeOf({ type: "task.claimed", createdAt: "2026-11-28T12:00:00Z", actor: { id: "claude" } })]), before);
});

test("the later of two maps wins per actor", () => {
  assert.deepEqual(laterSeen({ a: "2", b: "1" }, { a: "1", c: "3" }), { a: "2", b: "1", c: "3" });
});
