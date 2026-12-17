import { createHash } from "node:crypto";
import { AGENTS, KEYS, chooseModel, directives, isAgent, stopRequested, type Env, type AgentKey, type Line } from "./agents.ts";
import { approvalLine } from "./approval.ts";
import { fromIntake, untag } from "./intake.ts";

type Post = {id:string; text:string; labels:Record<string,string>; after?:string};
export function seen(lines: Pick<Line,"by"|"labels">[], id:string, actor:string) {
  return lines.some(l=>l.by.actor===actor && l.labels?.answered===id);
}

function prose(s:string) {
  return s.replace(/^(?:`{3}|~~~)[\s\S]*?^(?:`{3}|~~~).*$/gm,"").replace(/^>.*$/gm,"").replaceAll("**","").trim();
}
function verdict(s:string) {
  const line=s.split("\n")[0].replace(/`([a-f0-9]{7,40})`/g,"$1").trimEnd();
  const lead=line.match(/^(?:Verdict: )?(PASS|BLOCK)(?: for PR #\d+)?(?: at ([a-f0-9]{7,40}|patch-\w+))?/);
  if(!lead) return null;
  const tail=line.slice(lead[0].length);
  if(!tail || tail===".") return lead;
  return lead[2] && lead[0].includes(" for PR ") && /^\.\s+/.test(tail) ? lead : null;
}

function sameRef(a:string,b:string) {
  if(a.startsWith("patch-") || b.startsWith("patch-")) return a===b;
  return !!a && !!b && (a.startsWith(b) || b.startsWith(a));
}
function pause(s:string) {
  return approvalLine(s) || /^(?:NEEDS HUMAN|NEEDS DECISION|APPROVAL NEEDED)(?::.*)?$/m.test(prose(s));
}
export function managed(s:string) { return !!(verdict(prose(s)) || pause(s)); }
const hash=(s:string)=>createHash("sha256").update(s).digest("hex").slice(0,16);
const head=(s:string)=>/\bhead[: ]+([a-f0-9]{7,40})\b/i.exec(s)?.[1].toLowerCase();

// Consume every hunk by its declared counts, excluding surrounding commentary.
function patchRef(text:string) {
  const rows=text.replaceAll("\r\n","\n").split("\n");
  const patch:string[]=[];
  let changed=false;
  for(let i=0;i<rows.length;) {
    const line=rows[i++];
    if(!line.startsWith("--- ")) continue;
    if(!rows[i]?.startsWith("+++ ") || !rows[i+1]?.startsWith("@@ ")) return;
    patch.push(line,rows[i++]);
    while(rows[i]?.startsWith("@@ ")) {
      const m=/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(rows[i++]);
      if(!m) return;
      patch.push(m[0]);
      let a=Number(m[1]??1), b=Number(m[2]??1);
      const before=[], after=[];
      while(a || b) {
        const row=rows[i++];
        if(row===String.raw`\ No newline at end of file`){ patch.push(row); continue; }
        if(!row || !" +-".includes(row[0])) return;
        patch.push(row);
        if(row[0]!=="+"){ before.push(row.slice(1)); a--; }
        if(row[0]!=="-"){ after.push(row.slice(1)); b--; }
        if(a<0 || b<0) return;
      }
      if(rows[i]===String.raw`\ No newline at end of file`) patch.push(rows[i++]);
      if(JSON.stringify(before)!==JSON.stringify(after)) changed=true;
    }
  }
  return changed ? "patch-"+hash(patch.join("\n")) : undefined;
}

export async function review(lines:Line[], id:string, agent:AgentKey, result:string, answer:string,
  env:Env, profile:string|null, post:(p:Post)=>Promise<unknown>, note:(p:Post)=>Promise<unknown>) {
  const site="vercel:project:"+env.project+":"+env.environment+"+";
  const get=(key:string)=>lines.find(l=>l.id===key);
  const request=get(id)!;
  const ours=lines.filter(l=>l.by.actor===site+profile && l.labels?.origin);
  const state=ours.includes(request) ? request.labels : undefined;
  const origin=state?.origin || id;
  const history=ours.filter(l=>l.labels!.origin===origin).map(l=>l.labels!);
  const prior=history.find(l=>l.parent===result);
  if(prior) return [prior.target];
  async function end(text:string) {
    await note({id:"end-"+result,text,labels:{quiet:"1"}});
    return [];
  }
  if(pause(answer)) return end("Owner approval or decision required.");
  const body=prose(answer);
  const vote=verdict(body);
  if(!state && !vote) return [];
  if(stopRequested(lines,origin,env,process.env.BOARD_PROFILE)) return end("Review stopped.");
  const original=get(origin)!;
  const source=lines.slice(0,lines.indexOf(original)+1).reverse().find(l=>KEYS.some(k=>
    isAgent(l.by.actor,AGENTS[k],env) && (l===original || l.labels?.[k]==="result")));
  const named=/^Coder: (\w+)$/im.exec(original.text)?.[1].toLowerCase();
  const coder=KEYS.find(k=>named ? k===named : source && isAgent(source.by.actor,AGENTS[k],env));
  const fixing=state?.role==="fix";
  const target=fixing ? KEYS.find(k=>k===state.reviewer) : coder;
  let ref=state?.ref || head(original.text) || vote?.[2] || head(source?.text||"") || "";
  let findings="";
  if(fixing) {
    const sha=/^Fixed at ([a-f0-9]{7,40})$/m.exec(body)?.[1];
    const next= /^--- /m.test(answer) ? (get(result)?.text===answer ? patchRef(answer) : undefined) : sha;
    if(vote || !next || (!ref && !next.startsWith('patch-')) || history.some(h=>h.ref && sameRef(h.ref,next)))
      return end("Missing or stale fix.");
    ref=next;
  } else {
    if(!vote || ((state || vote[2]) && (!vote[2] || !sameRef(vote[2],ref)))) return end("Missing or stale verdict.");
    if(vote[2] && vote[2].length>ref.length) ref=vote[2];
    if(vote[1]==="PASS") return end("PASS. Owner merge approval required.");
    const rounds=history.filter(h=>h.role==="fix");
    const n=Number(process.env.REVIEW_MAX_ROUNDS);
    const max=Number.isSafeInteger(n) && n>0 ? n : 3;
    const rows=body.split("\n").slice(1).map(s=>s.trim()).filter(Boolean);
    const marked=rows.filter(s=>/^Finding: /i.test(s));
    // For unmarked replies, take the lead finding, skipping section titles.
    const section=rows.findIndex(s=>/^(?:#{1,6}\s+)?findings\s*:?$/i.test(s));
    const lead=rows.slice(section+1).find(s=>!/^#{1,6}\s|^[-=]+$/.test(s));
    const keys=(marked.length ? marked : lead ? [lead] : [])
      .map(s=>s.replace(/^(?:Finding:|[-*]|\d+[.)]) +/i,""))
      .filter(s=>!/^All checks passed\.?$/i.test(s))
      .map(s=>hash(s.toLowerCase().replace(/:\d+|\b[a-f0-9]{7,40}\b/g,"").replace(/[^\p{L}\p{N}]+/gu," ").trim())).slice(0,12);
    if(rounds.length>=10 || keys.some(k=>rounds.filter(h=>h.findings?.split(",").includes(k)).length>=max))
      return end("Review limit reached.");
    findings=keys.join(",");
  }
  if(!profile || !target || !env.on.includes(target)) return end("Review agent unavailable.");
  const selections=(line:Line, plain:boolean)=>directives(line.text).filter(d=>d.who===target || (!d.who && plain));
  const job=source?.labels?.answered && get(source.labels.answered);
  const own=selections(original,fixing || coder===agent);
  const inherited=!fixing && job && source && coder && isAgent(source.by.actor,AGENTS[coder],env) ? selections(job,true) : [];
  const merged=own.concat(inherited.filter(d=>!own.some(o=>o.kind===d.kind)));
  const options=merged.map(d=>target+" "+d.kind+": "+d.value);
  if(merged.some(d=>d.malformed) || chooseModel(AGENTS[target],options.join("\n"),process.env).problem)
    return end("Invalid review model or lane.");
  const caller=fromIntake(lines[0],request);
  const text=["@["+site+target+"] "+(fixing ? "Review "+ref+". Lead with PASS at "+ref+" or BLOCK at "+ref+" then prefix each finding with Finding: on its own line. Verify head or patch first."
    : "Fix on same branch at "+ref+". Post Fixed at <new SHA> on its own line or unified diff."),
    ...options,/^Repository: [\w.-]+\/[\w.-]+$/m.exec(original.text+"\n"+(source?.text||""))?.[0],
    ...[source?.text.slice(0,350)||"",original.text,answer].map(s=>untag(s).replace(/^/gm,"> ").slice(0,3700))].join("\n");
  await post({id:"review-"+result,text,after:lines.at(-1)!.id,labels:{
    origin,parent:result,target,role:fixing?"review":"fix",reviewer:state?.reviewer||agent,
    ...(ref?{ref}:{}),...(findings?{findings}:{}),...(caller?{intake:caller}:{})
  }});
  return [target];
}
