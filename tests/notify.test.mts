import assert from "node:assert/strict";
import { test } from "node:test";
import { type News, notices, preview } from "../lib/notify.ts";

const me = ["vercel:user:u_1", "vercel:project:p:production+serg"];
const names = { "vercel:user:u_1": "serg", "x+codex": "codex" };
const news = (id: string, text: string, over: Partial<News> = {}): News => ({ id, re: null, channel: "general", text, deleted: false, author: { id: "x+codex", name: "codex" }, ...over });
const titles = (found: { title: string }[]) => found.map((each) => each.title);

test("announces each new message once, never your own, deleted ones or status lines", () => {
  const seen = new Set<string>();
  const list = [news("1", "hi"), news("2", "mine", { author: { id: me[0], name: "serg" } }), news("3", "gone", { deleted: true }), news("4", "Starting.", { labels: { codex: "working" } })];
  assert.deepEqual(titles(notices(list, seen, me, names, "all")), ["codex posted in #general"]);
  assert.deepEqual(notices(list, seen, me, names, "all"), []);
  // A job that fails edits its status line, which is then news.
  assert.deepEqual(titles(notices([news("4", "I couldn't finish.", { labels: { codex: "finished" } })], seen, me, names, "all")), ["codex couldn't finish in #general"]);
});

test("tags and approvals count for you in either mode; the rest only in all", () => {
  const list = [
    news("1", "just chatting"),
    news("2", `@[${me[1]}] look`, { re: "1" }),
    news("3", "done\nAPPROVAL NEEDED: repo=a/b — push it", { labels: { codex: "result" } }),
    news("4", "`@[vercel:user:u_1]` in code"),
  ];
  const found = notices(list, new Set(), me, names, "tags");
  assert.deepEqual(titles(found), ["codex tagged you in #general", "codex needs your approval in #general"]);
  assert.equal(found[0].thread, "1");
  assert.equal(notices(list, new Set(), me, names, "all").length, 4);
  assert.deepEqual(notices(list, new Set(), me, names, "off"), []);
});

test("previews read as one plain line", () => {
  assert.equal(preview("## Result\n\n- **Done** with `x`, see [docs](https://e.x) @[x+codex]", names), "Result Done with x, see docs @codex");
  assert.equal(preview("a".repeat(400), names).length, 160);
});
