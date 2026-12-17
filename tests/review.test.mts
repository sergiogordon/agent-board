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
  await run("BLOCK at abc1234");
  const ask=last();
  const diff="--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b";
  await post({id:"3",text:diff});
  await review(lines,ask.id,"claude","3",diff,env,"grok",post,post);
  assert.match(last().labels!.ref,/^patch-/);
  lines.splice(1);
  let old="abc1234";
  for(let i=0;i<3;i++){
    await run("BLOCK at "+old+"\n- same");
    await run("Fixed at abc123"+(5+i));
    old="abc123"+(5+i);
  }
  await run("BLOCK at abc1237\n- same");
  assert.match(last().text,/limit/);
  lines.splice(1);
  let ref="abc1234";
  for(let i=0;i<4;i++){
    assert.deepEqual(await run("BLOCK at "+ref+"\n- bug "+i+"\nAll checks passed."),["claude"]);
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
});
