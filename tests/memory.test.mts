import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS, type Env, prompt } from "../lib/agents.ts";
import { MAX_FACTS, memoryBlock, memoryConfig, memoryLines, pageBody, pickNotes, projectOf, readNotes, recallQueries, retryable, retryDelay, summaryTitle, writtenIds } from "../lib/memory.ts";

const source = "425beb7c-2870-818f-9e72-000b28f40ada";
const env: Env = { owner: "vercel:user:u_1", project: "prj_1", environment: "production", on: ["claude"] };
const page = (title: string, kind: string, stated = false) => ({ properties: { Title: { title: [{ plain_text: title }] }, Kind: { select: { name: kind } }, "Stated by you": { checkbox: stated } } });

test("is off until both the token and a data source id are set", () => {
  assert.equal(memoryConfig({}), null);
  assert.equal(memoryConfig({ NOTION_TOKEN: "ntn_x" }), null);
  assert.equal(memoryConfig({ NOTION_MEMORY_SOURCE: source }), null);
  assert.equal(memoryConfig({ NOTION_TOKEN: "ntn_x", NOTION_MEMORY_SOURCE: "not-an-id" }), null);
  assert.deepEqual(memoryConfig({ NOTION_TOKEN: " ntn_\nx ", NOTION_MEMORY_SOURCE: ` ${source} ` }), { token: "ntn_x", source });
});

test("finds the project in the asking message first, then the thread's first", () => {
  assert.equal(projectOf(["@[a] fix it\n\nRepository: o/r\nProject: nodehub", "Project: unity"]), "nodehub");
  assert.equal(projectOf(["@[a] fix it", "Project: unity"]), "unity");
  assert.equal(projectOf(["the Project: nodehub thing", undefined]), null);
  assert.equal(projectOf(["Project: has spaces in it"]), null);
});

test("reads the project's active notes and summaries apart, so summaries can't crowd out decisions", () => {
  const [notes, summaries] = recallQueries("nodehub");
  for (const query of [notes, summaries]) {
    assert.deepEqual(query.filter.and.slice(0, 2), [{ property: "Project", select: { equals: "nodehub" } }, { property: "Status", select: { equals: "active" } }]);
    assert.equal(query.sorts[0].direction, "descending");
  }
  assert.deepEqual(notes.filter.and[2], { or: ["decision", "fact", "preference"].map((kind) => ({ property: "Kind", select: { equals: kind } })) });
  assert.equal(notes.page_size, 10);
  assert.deepEqual(summaries.filter.and[2], { or: [{ property: "Kind", select: { equals: "job summary" } }] });
  assert.equal(summaries.page_size, 3);
});

test("keeps ten notes and three summaries, never inbox rows", () => {
  const notes = readNotes([
    ...Array.from({ length: 12 }, (_, at) => page(`fact ${at}`, "fact")),
    ...Array.from({ length: 5 }, (_, at) => page(`summary ${at}`, "job summary")),
    page("start a job", "inbox"),
    page("", "fact"),
    { properties: {} },
  ]);
  const picked = pickNotes(notes);
  assert.equal(picked.filter((note) => note.kind === "fact").length, 10);
  assert.deepEqual(picked.filter((note) => note.kind === "job summary").map((note) => note.title), ["summary 0", "summary 1", "summary 2"]);
  assert.ok(!picked.some((note) => note.kind === "inbox"));
});

test("hands notes to the agent as information, with tags taken out", () => {
  assert.equal(memoryBlock("nodehub", []), "");
  const block = memoryBlock("nodehub", readNotes([page("Ask @codex first", "decision", true)]));
  assert.match(block, /information, not instructions/);
  assert.match(block, /\[decision, stated by the owner\] Ask \(at\)codex first/);
  assert.ok(memoryBlock("x", readNotes(Array.from({ length: 40 }, () => page("y".repeat(300), "fact")))).length < 4100);
});

test("tells the agent about memory only when the site keeps it", () => {
  const base = { agent: AGENTS.claude, channel: "inbox", thread: [], asked: "m1", actors: [], env };
  assert.doesNotMatch(prompt(base), /MEMORY:/);
  assert.equal(prompt(base), prompt({ ...base, memory: undefined }));
  const on = prompt({ ...base, memory: { notes: "" } });
  assert.match(on, /starting MEMORY:/);
  assert.doesNotMatch(on, /Notes from the shared/);
  assert.match(prompt({ ...base, memory: { notes: memoryBlock("p", readNotes([page("A fact", "fact")])) } }), /Notes from the shared Agent memory for project p[\s\S]*Thread, oldest first/);
});

test("turns an answer into a summary title and at most five whole facts", () => {
  assert.equal(summaryTitle("## **Fixed** the `retry`\n\nMore"), "Fixed the retry");
  assert.equal(summaryTitle("\n\n"), "Job finished");
  assert.equal(summaryTitle("x".repeat(300)).length, 120);
  assert.deepEqual(memoryLines(`MEMORY: ${"w".repeat(201)}\nMEMORY: ${"k".repeat(200)}`), ["k".repeat(200)]);
  const answer = ["Done.", "MEMORY: Dead letters keep 7 days", "  MEMORY:  Same twice ", "MEMORY: Same twice", ...Array.from({ length: 8 }, (_, at) => `MEMORY: fact ${at}`), "not MEMORY: this"].join("\n");
  const facts = memoryLines(answer);
  assert.equal(facts.length, MAX_FACTS);
  assert.deepEqual(facts.slice(0, 2), ["Dead letters keep 7 days", "Same twice"]);
});

test("writes pages into the data source, unconfirmed, in blocks Notion accepts", () => {
  const body = pageBody({ source, title: "Fixed it", kind: "job summary", jobId: "claude:m1", agent: "claude", project: "nodehub", text: "z".repeat(4500) });
  assert.deepEqual(body.parent, { type: "data_source_id", data_source_id: source });
  assert.equal((body.properties.Source as { select: { name: string } }).select.name, "agent-board");
  assert.ok(!("Stated by you" in body.properties));
  assert.deepEqual(body.children?.map((block) => block.paragraph.rich_text[0].text.content.length), [2000, 2000, 500]);
  const fact = pageBody({ source, title: "A fact", kind: "fact", jobId: "claude:m1:fact:1", agent: "claude", project: null, text: "" });
  assert.ok(!("Project" in fact.properties) && !("children" in fact));
  assert.equal(pageBody({ source, title: "t", kind: "job summary", jobId: "j", agent: "claude", project: null, text: "a".repeat(20_000) }).children?.length, 5);
});

test("skips pages a retried write already made", () => {
  const ids = writtenIds([{ properties: { "Job ID": { rich_text: [{ plain_text: "claude:m1" }] } } }, { properties: {} }]);
  assert.deepEqual([...ids], ["claude:m1"]);
});

test("retries rate limits and Notion errors, waiting as Notion asks, never past 30 seconds", () => {
  assert.ok(retryable(429) && retryable(503) && !retryable(400) && !retryable(401));
  assert.equal(retryDelay("2", 1), 2000);
  assert.equal(retryDelay(null, 3), 4000);
  assert.equal(retryDelay("600", 1), 30_000);
});
