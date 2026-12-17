import test from "node:test";
import assert from "node:assert/strict";
import {managed,review,seen} from "../lib/review.ts";
import type {Line,Env} from "../lib/agents.ts";

test("review",async()=>{
  const env:Env={owner:"o",project:"p",environment:"production",on:["codex","claude"]};
  const actor="vercel:project:p:production+grok";
  const lines:Line[]=[];
  function post(p:Pick<Line,"id"|"text"|"labels">) {
    lines.push({...p,by:{actor},createdAt:"",author:null});
    return Promise.resolve();
  }
  await post({id:"a",text:"Coder: claude\nHead: abc1234\nModel: gpt-6-sol\nClaude lane: gateway"});
  const last=()=>lines.at(-1)!;
  function run(answer:string) {
    return review(lines,last().id,last().labels?.role==="fix"?"claude":"codex",String(lines.length),answer,env,"grok",post,post);
  }
  for(const s of ["Pass the file to Claude for testing.","BLOCK - please verify that this never needs human intervention."])
    assert.ok(!managed(s));
  assert.ok(seen([{by:{actor},labels:{answered:"a"}}],"a",actor));
  const verdict="BLOCK for PR #25 at abc1234";
  assert.ok(managed(verdict));
  assert.deepEqual(await run(verdict),["claude"]);
  const ask=last();
  const diff="--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b";
  async function patch(text:string) {
    const id=last().id;
    const result=String(lines.length);
    await post({id:result,text});
    return review(lines,id,"claude",result,text,env,"grok",post,post);
  }
  assert.deepEqual(await patch(diff.replace("+b","+a")),[]);
  lines.splice(2);
  const two=diff+"\n@@ -8 +8 @@\n-c\n+d";
  await patch(two);
  const first=last().labels!.ref;
  await run("PASS");
  assert.match(last().text,/stale/);
  lines.pop();
  await run("PASS at "+first.slice(0,-1));
  assert.match(last().text,/stale/);
  lines.pop();
  await run("BLOCK at "+first);
  assert.deepEqual(await patch(two.replace("+d","+e")),["codex"]);
  assert.notEqual(last().labels!.ref,first);
  lines.splice(2);
  await post({id:"3",text:diff});
  await review(lines,ask.id,"claude","3",diff,env,"grok",post,post);
  assert.match(last().labels!.ref,/^patch-/);
  lines.splice(1);
  for(const finding of ["same","- same","Finding: same\n- different"]) {
  let old="abc1234";
  for(let i=0;i<3;i++){
    await run("BLOCK at "+old+"\n"+finding);
    await run("Fixed at abc123"+(5+i));
    old="abc123"+(5+i);
  }
  await run("BLOCK at abc1237\n"+finding);
  assert.match(last().text,/limit/);
  lines.splice(1);
  }
  let ref="abc1234";
  for(let i=0;i<4;i++){
    assert.deepEqual(await run("BLOCK at "+ref+"\n- bug "+i+"\n- All checks passed."),["claude"]);
    assert.match(last().text,/^claude lane: gateway/m);
    for(const s of ["Fixed at "+ref,"NEEDS HUMAN","APPROVAL NEEDED: push","No changes"]){
      assert.deepEqual(await run(s),[]);
      lines.pop();
    }
    ref="def567"+i;
    assert.deepEqual(await run("Fixed at "+ref),["codex"]);
    assert.match(last().text,/^codex model: gpt-6-sol/m);
  }
  await run("PASS at abc1234");
  assert.match(last().text,/stale/);
  lines.pop();
  await run("PASS at "+ref);
  assert.match(last().text,/merge/);

  lines.splice(1);
  lines.unshift({...lines[0],id:"job",text:"Lane: max\nModel: opus"},
    {...lines[0],id:"code",by:{actor:actor.replace("grok","claude")},labels:{claude:"result",answered:"job"}});
  const start=last();
  start.text="Claude model: sonnet";
  await run("BLOCK");
  assert.match(last().text,/claude lane: max/);
  lines.pop();
  start.text="Claude lane: max";
  await run("BLOCK");
  assert.match(last().text,/claude model: opus/);
  lines.pop();
  start.text="Claude lane: gateway";
  assert.deepEqual(await run("BLOCK"),[]);
});

function loop(ref:string) {
  const env:Env={owner:"o",project:"p",environment:"production",on:["codex","claude"]};
  const by={actor:"vercel:project:p:production+grok"};
  const lines:Line[]=[{id:"a",text:"Coder: claude\nHead: "+ref,by,createdAt:"",author:null}];
  async function post(p:Pick<Line,"id"|"text"|"labels">) {
    lines.push({...p,by,createdAt:"",author:null});
  }
  return async (answer:string)=>{
    const ask=lines.at(-1)!;
    await review(lines,ask.id,ask.labels?.role==="fix"?"claude":"codex",
      String(lines.length),answer,env,"grok",post,post);
    return lines.at(-1)!;
  };
}

test("PR verdict with explanation starts a fix",async()=>{
  const answer="BLOCK for PR #25 at `23aaf75`. Four behavioral issues remain despite all 278 tests passing.";
  assert.ok(managed(answer));
  assert.equal((await loop("23aaf75")(answer)).labels?.role,"fix");
  assert.ok(!managed("BLOCK. Ordinary prose."));
});

test("commit prefixes match in either direction without accepting stale heads",async()=>{
  const full="575fc823841b93d05740865c5a2017fdec89bfb1";
  const block="BLOCK for PR #25 at ";
  assert.equal((await loop(full)(block+"575fc82")).labels?.ref,full);
  assert.equal((await loop("575fc82")(block+full)).labels?.ref,full);
  assert.match((await loop(full)(block+"575fc83")).text,/stale/);
  assert.match((await loop(full)("PASS at 575fc829")).text,/stale/);
});

test("findings headings do not count as recurring findings",async()=>{
  const run=loop("abc1234");
  for(let i=0;i<4;i++){
    const ask=await run("BLOCK at abc123"+(4+i)+"\nFindings\n- bug "+i);
    assert.equal(ask.labels?.role,"fix");
    assert.ok(ask.labels?.findings);
    await run("Fixed at abc123"+(5+i));
  }
  const repeat=await run("BLOCK at abc1238\n## Findings:\n- bug 3");
  assert.equal(repeat.labels?.findings,(await loop("abc1238")("BLOCK\n- bug 3")).labels?.findings);
});
