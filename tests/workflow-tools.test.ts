import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultEngine } from "../src/store/engine.js";
import { createVaultMcpServer } from "../src/mcp/server.js";
import { estimateTokens } from "../src/core/tokens.js";
import { indexRepository, ingestRemoteFiles } from "../src/store/code-memory.js";
import { claimWork, createHandoff } from "../src/store/collab.js";
import { upsertAtomicFact } from "../src/store/facts.js";
import { addTask } from "../src/store/workspace.js";
import { readIndexedRepoProvenance } from "../src/store/workflow.js";

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});vi.restoreAllMocks();});
function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"brain-workflow-"));roots.push(root);
  const vault=path.join(root,"vault"),repo=path.join(root,"repo");fs.mkdirSync(repo);
  const git=(...args:string[])=>execFileSync("git",args,{cwd:repo,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  git("init");git("config","user.name","Workflow Test");git("config","user.email","workflow@example.invalid");
  fs.writeFileSync(path.join(repo,"a.ts"),"export const a = 1;\n");fs.writeFileSync(path.join(repo,"b.ts"),"export const b = 2;\n");
  git("add",".");git("commit","-m","fixture");const sha=git("rev-parse","HEAD");
  const engine=new VaultEngine(vault);engine.init();indexRepository(engine.vdb,repo);
  engine.write({id:"chk-alpha",type:"checkpoint",title:"Alpha release checkpoint",project:"alpha",tldr:"Source pushed; deployment unverified.",body:`# Current checkpoint\nlast_reviewed_main: ${sha}\nSmoke 127/127. Live deployment unverified.`});
  engine.write({id:"prj-alpha",type:"project",title:"Alpha repository",project:"alpha",tldr:"Preserve line timings.",body:"# Workflow\nAlways retain timing and tests."});
  engine.write({id:"chk-other",type:"checkpoint",title:"Foreign checkpoint",project:"other",tldr:"FOREIGN_NOTE_MARKER",body:"# Checkpoint\nFOREIGN_NOTE_MARKER"});
  const fact=(project:string|null,entity:string,fact:string,commitSha?:string)=>upsertAtomicFact(engine.vdb,vault,{project,entity,fact,commitSha});
  fact("alpha","constraint","Preserve source text.");fact("alpha","release","Worker image published; live deployment unverified.",sha);
  fact("alpha","old","OLD_SHA_MARKER","0".repeat(40));fact("other","foreign","FOREIGN_FACT_MARKER");fact(null,"global","GLOBAL_FACT_MARKER");
  addTask(engine.vdb,vault,{project:"alpha",id:"tsk-alpha",title:"Run integration regression",notes:"Focus playback parity."});
  addTask(engine.vdb,vault,{project:"other",id:"tsk-other",title:"FOREIGN_TASK_MARKER"});
  return {root,vault,repo,sha,engine};
}
async function connect(engine:VaultEngine,authIdentity:string|null="workflow:test") {
  const server=createVaultMcpServer(engine,{authIdentity});const client=new Client({name:"workflow-test",version:"1.0"});
  const [ct,st]=InMemoryTransport.createLinkedPair();await Promise.all([server.connect(st),client.connect(ct)]);
  async function call(name:string,args:Record<string,unknown>) {
    const result=await client.callTool({name,arguments:args});
    const r=result as unknown as {isError?:boolean;content:Array<{type:string;text?:string}>;structuredContent:Record<string,any>};
    const text=r.content.filter(b=>b.type==="text").map(b=>b.text??"").join("\n");
    return {result:r,data:r.structuredContent,text};
  }
  return {call,close:async()=>{await client.close();await server.close();}};
}
function snapshot(engine:VaultEngine) {
  return ["notes","facts","tasks","work_claims","handoffs","memory_state","synapses","code_files","verifications","verification_resolutions","telemetry"].map(table=>
    [table,engine.vdb.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]);
}

describe("compact read-only coding and handoff workflow tools",()=>{
  it("combines exact commit provenance, constraints, claims, checkpoint and tasks in a single scoped call without mutation",async()=>{
    const {engine,vault,repo,sha}=fixture();const api=await connect(engine);
    try {
      const args={project:" ALPHA ",agent_id:"me",repo_root:repo,commit_sha:sha,files:["a.ts","b.ts"],budget_tokens:1600};
      const before=snapshot(engine);
      const res=await api.call("vault_preflight",args);
      expect(res.result.isError).not.toBe(true);
      expect(res.data).toMatchObject({status:"ok",project:"alpha",repoRoot:repo,commitSha:sha,indexedHead:sha,indexState:"matching_index",readiness:"clear_at_index_snapshot",advisoryOnly:true,liveChecked:false,
        checkpoint:{id:"chk-alpha",sha,shaSource:"recorded:last_reviewed_main"},counts:{files:2,unresolvedFiles:0,conflicts:0,activeFacts:2,otherCommitFacts:1,openTasks:1}});
      expect(res.data.files).toEqual(expect.arrayContaining([expect.objectContaining({file:"a.ts",state:"indexed_at_commit",contentHash:expect.stringMatching(/^[a-f0-9]{64}$/)})]));
      expect(res.data.facts).toEqual(expect.arrayContaining([expect.objectContaining({fact:"Preserve source text."}),expect.objectContaining({stage:"published",commitSha:sha})]));
      expect(res.data.tasks[0].id).toBe("tsk-alpha");
      expect(res.text).not.toMatch(/FOREIGN_|GLOBAL_FACT_|OLD_SHA_MARKER/);
      expect(estimateTokens(res.text)).toBeLessThanOrEqual(args.budget_tokens);
      expect(snapshot(engine)).toEqual(before);
      // Equivalent existing tools need five round trips. Compare actual
      // serialized fallback text (not billing and not an identical schema).
      const calls=[
        ["vault_brief",{project:"alpha",budget_tokens:750,learn:false,format:"json"}],
        ["vault_code",{action:"stats",repo_root:repo}],
        ["vault_collab",{action:"check_conflict",project:"alpha",repo_root:repo,agent_id:"me",resources:["a.ts","b.ts"],format:"json"}],
        ["vault_task",{action:"list",project:"alpha"}],
        ["vault_verify",{action:"report",project:"alpha"}],
      ] as const;
      let oldChars=0,oldTokens=0;
      for(const [name,input] of calls) {const r=await api.call(name,input);expect(r.result.isError).not.toBe(true);oldChars+=r.text.length;oldTokens+=estimateTokens(r.text);}
      console.log(`WORKFLOW_PREFLIGHT calls 5→1, old text ${oldChars} chars / ${oldTokens}t, new ${res.text.length} chars / ${estimateTokens(res.text)}t`);
      // Call consolidation is deterministic. Payload sizes are observed, not
      // exact equivalence or a billed-token claim.
      expect(oldChars).toBeGreaterThan(0);
      // Conflict check reports global blockers without leaking their owners or scopes.
      // Reusing the logical agent label under a different principal must not
      // suppress the original principal-bound lease.
      const clash=claimWork(engine.vdb,vault,{project:"alpha",repoRoot:repo,commitSha:sha,agentId:"me",authIdentity:"workflow:other-principal",resources:["a.ts"]});expect(clash.ok).toBe(true);
      const own=claimWork(engine.vdb,vault,{project:"alpha",repoRoot:repo,commitSha:sha,agentId:"me",authIdentity:"workflow:test",resources:["b.ts"]});expect(own.ok).toBe(true);
      const foreign=claimWork(engine.vdb,vault,{project:"other",repoRoot:repo,commitSha:sha,agentId:"FOREIGN_CLAIM_MARKER",resources:["b.ts"]});expect(foreign.ok).toBe(true);
      const global=claimWork(engine.vdb,vault,{agentId:"GLOBAL_CLAIM_MARKER",repoRoot:repo,commitSha:sha,resources:["z.ts"]});expect(global.ok).toBe(true);
      const conflict=await api.call("vault_preflight",{...args,files:["a.ts","b.ts","z.ts"]});
      expect(conflict.data.readiness).toBe("conflict");expect(conflict.data.counts).toMatchObject({conflicts:2,otherScopeConflicts:1,unresolvedFiles:1});
      expect(conflict.data.conflicts).toEqual([expect.objectContaining({file:"a.ts",agentId:"me",claimId:clash.claims[0]!.id})]);
      expect(conflict.text).not.toContain("workflow:other-principal");
      expect(conflict.text).not.toMatch(/FOREIGN_CLAIM_MARKER|GLOBAL_CLAIM_MARKER/);
      const bad=await api.call("vault_preflight",{...args,project:"no-such-project"});expect(bad.data.status).toBe("no_match");expect(bad.text).not.toContain(sha);
    }finally{await api.close();engine.close();}
  });

  it("fails closed on mismatched, uploaded, unindexed and stale local snapshot evidence, and bounds tiny budgets",async()=>{
    const {engine,repo,sha}=fixture();const api=await connect(engine);
    try {
      const args={project:"alpha",agent_id:"me",repo_root:repo,commit_sha:sha,files:["a.ts"],budget_tokens:1600};
      const mismatch=await api.call("vault_preflight",{...args,commit_sha:"f".repeat(40)});
      expect(mismatch.data).toMatchObject({readiness:"review_required",indexState:"different_head",indexedHead:sha});
      expect(mismatch.data.files).toEqual([expect.objectContaining({state:"different_or_unpinned_commit"})]);
      const noRepo=await api.call("vault_preflight",{...args,repo_root:"owner/no-index"});expect(noRepo.data.indexState).toBe("missing_index");expect(noRepo.data.indexedHead).toBeNull();
      engine.vdb.db.prepare("UPDATE code_files SET indexed_at=? WHERE repo_root=?").run("2020-01-01T00:00:00.000Z",repo);
      const stale=await api.call("vault_preflight",args);expect(stale.data.reasons).toContain("index_age_unverified");
      const text="export const uploaded = 1;\n";
      ingestRemoteFiles(engine.vdb,{repoRoot:"owner/upload",commitSha:sha,authIdentity:"secret-owner-label",replaceIndex:true,files:[{path:"x.ts",content:text,sha256:createHash("sha256").update(text).digest("hex")}]});
      const uploaded=await api.call("vault_preflight",{...args,repo_root:"owner/upload",files:["x.ts"]});
      expect(uploaded.data).toMatchObject({readiness:"review_required",indexState:"uploaded_index",indexedHead:sha});expect(uploaded.text).not.toContain("secret-owner-label");
      engine.vdb.db.prepare("UPDATE code_files SET commit_sha=NULL WHERE repo_root=? AND rel_path='a.ts'").run(repo);
      expect(readIndexedRepoProvenance(engine.vdb.db,repo,sha)).toMatchObject({state:"mixed_index",matchingFiles:1,differentOrUnpinnedFiles:1});
      // Deliberately long inputs and low budgets can omit optional data, but
      // must keep machine-readable status without invalid JSON or overrun.
      for(const budget_tokens of [300,350,400,500,700,1100]) {
        const tiny=await api.call("vault_preflight",{...args,budget_tokens,files:Array.from({length:30},(_,i)=>`component/${"x".repeat(200)}/${i}.ts`)});
        expect(estimateTokens(tiny.text)).toBeLessThanOrEqual(budget_tokens);
        expect(JSON.parse(tiny.text)).toEqual(tiny.data);
        expect(tiny.data.readiness).toBe("review_required");
        expect(tiny.data.truncated).toBe(true);
      }
      const longRoot=path.join(os.tmpdir(),"x".repeat(220));
      const tinyCore=await api.call("vault_preflight",{...args,repo_root:longRoot,budget_tokens:300});
      expect(tinyCore.data.readiness).toBe("review_required");expect(estimateTokens(tinyCore.text)).toBeLessThanOrEqual(300);
      const malformed=await api.call("vault_preflight",{...args,files:["../.env"]});expect(malformed.result.isError).toBe(true);
      const short=await api.call("vault_preflight",{...args,commit_sha:sha.slice(0,7)});expect(short.result.isError).toBe(true);
    }finally{await api.close();engine.close();}
  });

  it("scopes the handoff inbox and exact readiness, preserves revision and never accepts or claims",async()=>{
    const {engine,vault,repo,sha}=fixture();const api=await connect(engine);
    try {
      const make=(toAgent:string,project="alpha",blockers:string[]=[])=>(createHandoff(engine.vdb,vault,{fromAgent:"sender",toAgent,project,repoRoot:repo,commitSha:sha,
        summary:toAgent==="different"?"FOREIGN_AGENT_HANDOFF":"Complete parity review",files:["a.ts","b.ts"],nextActions:["Review fixture"],blockers}).handoff);
      const h=make("me"), blocked=make("me","alpha",["Await explicit approval"]), any=make("any"), other=make("different"), wrongProject=make("me","other");
      const before=snapshot(engine);
      const inbox=await api.call("vault_handoff_brief",{project:"alpha",agent_id:"me",budget_tokens:1200});
      expect(inbox.data).toMatchObject({openCount:3,readiness:"select_handoff"});
      expect(inbox.data.handoffs.map((r:{id:string})=>r.id).sort()).toEqual([h.id,blocked.id,any.id].sort());
      expect(inbox.text).not.toMatch(/FOREIGN_AGENT_HANDOFF/);
      for(const wrong of [other,wrongProject]) {
        const res=await api.call("vault_handoff_brief",{project:"alpha",agent_id:"me",handoff_id:wrong.id,budget_tokens:900});expect(res.data.status).toBe("not_found");expect(res.text).not.toContain(sha);
      }
      const selected=await api.call("vault_handoff_brief",{project:"alpha",agent_id:"me",handoff_id:h.id,budget_tokens:1800});
      expect(selected.data).toMatchObject({handoffId:h.id,rev:h.rev,commitSha:sha,readiness:"ready_at_index_snapshot",advisoryOnly:true,
        checkpoint:{id:"chk-alpha",sha},acceptanceTemplate:{tool:"vault_collab",action:"accept_handoff",id:h.id,agent_id:"me",expected_rev:h.rev,commit_sha:sha,claim_files:true}});
      expect(selected.data.nextActions).toEqual(["Review fixture"]);
      expect(snapshot(engine)).toEqual(before);
      let handoffOldChars=0,handoffOldTokens=0;
      for (const [name,args] of [
        ["vault_collab",{action:"handoffs",project:"alpha",to_agent:"me",status:"open",format:"json"}],
        ["vault_collab",{action:"check_conflict",project:"alpha",repo_root:repo,agent_id:"me",resources:["a.ts","b.ts"],format:"json"}],
        ["vault_code",{action:"stats",repo_root:repo}],
        ["vault_brief",{project:"alpha",budget_tokens:750,learn:false,format:"json"}],
        ["vault_task",{action:"list",project:"alpha"}],
        ["vault_verify",{action:"report",project:"alpha"}],
      ] as const) {
        const old=await api.call(name,args);expect(old.result.isError).not.toBe(true);handoffOldChars+=old.text.length;handoffOldTokens+=estimateTokens(old.text);
      }
      console.log(`WORKFLOW_HANDOFF calls 6→1, old text ${handoffOldChars} chars / ${handoffOldTokens}t, selected ${selected.text.length} chars / ${estimateTokens(selected.text)}t`);
      const b=await api.call("vault_handoff_brief",{project:"alpha",agent_id:"me",handoff_id:blocked.id,budget_tokens:1300});
      expect(b.data.readiness).toBe("blocked");expect(b.data.blockers).toEqual(["Await explicit approval"]);expect(b.data.acceptanceTemplate).toBeUndefined();
      const low=await api.call("vault_handoff_brief",{project:"alpha",agent_id:"me",handoff_id:h.id,budget_tokens:300});
      expect(estimateTokens(low.text)).toBeLessThanOrEqual(300);expect(low.data.acceptanceTemplate).toBeUndefined();expect(low.data.truncated).toBe(true);
      const c=claimWork(engine.vdb,vault,{agentId:"third",project:"alpha",repoRoot:repo,commitSha:sha,resources:["a.ts"]});expect(c.ok).toBe(true);
      const conflict=await api.call("vault_handoff_brief",{project:"alpha",agent_id:"me",handoff_id:h.id,budget_tokens:1300});
      expect(conflict.data.readiness).toBe("conflict");expect(conflict.data.acceptanceTemplate).toBeUndefined();
      expect(engine.vdb.db.prepare("SELECT status,rev FROM handoffs WHERE id=?").get(h.id)).toMatchObject({status:"open",rev:h.rev});
    }finally{await api.close();engine.close();}
  });

  it("redacts externally indexed fact text and scopes recorded verification issues",async()=>{
    const {engine,vault,repo,sha}=fixture();const api=await connect(engine);
    try {
      const secret="ghp_"+"a".repeat(36);
      upsertAtomicFact(engine.vdb,vault,{project:"alpha",entity:"safety",fact:`External text ${secret}`});
      const insert=engine.vdb.db.prepare("INSERT INTO verifications(target_type,target_id,status,issue_kind,detail,checked_at) VALUES ('note',?,'drifted','fixture_issue',?,?)");
      insert.run("chk-alpha",`not exposed detail ${secret}`,new Date().toISOString());insert.run("chk-other","FOREIGN_ISSUE_MARKER",new Date().toISOString());
      const res=await api.call("vault_preflight",{project:"alpha",agent_id:"me",repo_root:repo,commit_sha:sha,files:["a.ts"],budget_tokens:1700});
      expect(res.text).not.toContain(secret);expect(res.text).not.toMatch(/not exposed detail|FOREIGN_ISSUE_MARKER|chk-other/);
      expect(res.data.refreshIssues).toEqual([expect.objectContaining({targetId:"chk-alpha",status:"drifted"})]);
      expect(res.data.facts).toEqual(expect.arrayContaining([expect.objectContaining({fact:expect.stringContaining("[REDACTED:GITHUB_TOKEN]")})]));
    }finally{await api.close();engine.close();}
  });

  it("keeps exact-commit facts ahead of general facts while reserving warnings, constraints, and unresolved file evidence under tight budgets",async()=>{
    const {engine,vault,repo,sha}=fixture();const api=await connect(engine);
    try {
      for(let i=0;i<25;i++) upsertAtomicFact(engine.vdb,vault,{project:"alpha",entity:`general-${i}`,fact:`GENERAL_${i} ${"ordinary text ".repeat(12)}`});
      for(let i=0;i<14;i++) upsertAtomicFact(engine.vdb,vault,{project:"alpha",entity:`commit-${i}`,fact:`EXACT_${i}`,commitSha:sha});
      upsertAtomicFact(engine.vdb,vault,{project:"alpha",entity:"security-policy",fact:"Never log credentials."});
      engine.vdb.db.prepare("INSERT INTO verifications(target_type,target_id,status,issue_kind,checked_at) VALUES ('note','chk-alpha','drifted','review-required',?)").run(new Date().toISOString());
      const args={project:"alpha",agent_id:"me",repo_root:repo,commit_sha:sha,files:["a.ts","b.ts","missing.ts"]};
      const before=snapshot(engine);
      const small=await api.call("vault_preflight",{...args,budget_tokens:950});
      expect(small.data.readiness).toBe("review_required");
      expect(small.data.files[0]).toMatchObject({file:"missing.ts",state:"not_indexed"});
      expect(small.data.refreshIssues[0]).toMatchObject({targetId:"chk-alpha",status:"drifted"});
      expect(small.data.facts).toEqual(expect.arrayContaining([expect.objectContaining({fact:"Never log credentials."}),expect.objectContaining({fact:expect.stringMatching(/^EXACT_/),commitSha:sha})]));
      expect(small.data.truncated).toBe(true);
      expect(small.data.evidenceIncomplete).toBe(true);
      expect(estimateTokens(small.text)).toBeLessThanOrEqual(950);
      // A focused page is a bounded advisory snapshot, never a new ready state.
      let offset=0;const observed:any[]=[];
      do {
        const page=await api.call("vault_preflight",{...args,detail_section:"facts",offset,budget_tokens:700});
        expect(page.result.isError).not.toBe(true);expect(estimateTokens(page.text)).toBeLessThanOrEqual(700);
        expect(page.data).toMatchObject({offset,total:42,detailSection:"facts",readiness:"review_required",agentIdentity:"caller_supplied"});
        expect(JSON.parse(page.text)).toEqual(page.data);
        observed.push(...page.data.facts);const next=page.data.nextOffset;
        if(next===null) break;
        expect(next).toBeGreaterThan(offset);offset=next;
      }while(offset<100);
      expect(observed.length).toBe(42);expect(new Set(observed.map(f=>f.id)).size).toBe(42);
      expect(observed.slice(0,15).every(f=>f.commitSha===sha)).toBe(true);
      expect(observed.slice(15).every(f=>f.commitSha===null)).toBe(true);
      expect(snapshot(engine)).toEqual(before);
      const tiny=await api.call("vault_preflight",{...args,files:["a.ts"],budget_tokens:300,detail_section:"facts"});
      expect(estimateTokens(tiny.text)).toBeLessThanOrEqual(300);expect(tiny.data.readiness).toBe("review_required");
      const malformed=await api.call("vault_preflight",{...args,offset:1});expect(malformed.result.isError).toBe(true);
    }finally{await api.close();engine.close();}
  });

  it("omits archived, superseded, foreign, draft, expired and malformed-expiry source facts instead of treating them as current",async()=>{
    const {engine,vault,repo,sha}=fixture();const api=await connect(engine);
    try {
      const source=(id:string)=>engine.write({id,type:"note",title:`Source ${id}`,project:"alpha",tldr:"Source note",body:"# Source note"});
      for(const id of ["archived-source","superseded-source","draft-source","expired-source","malformed-source","valid-source"]) source(id);
      engine.vdb.db.prepare("UPDATE notes SET is_archived=1,status='archived' WHERE id='archived-source'").run();
      engine.vdb.db.prepare("UPDATE notes SET superseded_by='valid-source' WHERE id='superseded-source'").run();
      engine.vdb.db.prepare("UPDATE notes SET status='draft' WHERE id='draft-source'").run();
      engine.vdb.db.prepare("UPDATE notes SET expires_at='2020-01-01' WHERE id='expired-source'").run();
      engine.vdb.db.prepare("UPDATE notes SET expires_at='not-a-date' WHERE id='malformed-source'").run();
      for(const id of ["archived-source","superseded-source","draft-source","expired-source","malformed-source","chk-other"]) {
        upsertAtomicFact(engine.vdb,vault,{project:"alpha",entity:id,fact:`OBSOLETE_SOURCE_${id}`,sourceNote:id,commitSha:sha});
      }
      upsertAtomicFact(engine.vdb,vault,{project:"alpha",entity:"active-link",fact:"VALID_SCOPED_FACT",sourceNote:"valid-source",commitSha:sha});
      const past=upsertAtomicFact(engine.vdb,vault,{project:"alpha",entity:"superseded-fact",fact:"OBSOLETE_FACT_MARKER",commitSha:sha}).record.id;
      engine.vdb.db.prepare("UPDATE facts SET superseded_by='replacement' WHERE id=?").run(past);
      const before=snapshot(engine);
      const args={project:"alpha",agent_id:"me",repo_root:repo,commit_sha:sha,files:["a.ts"],budget_tokens:2000};
      const res=await api.call("vault_preflight",args);
      expect(res.data).toMatchObject({readiness:"review_required",counts:{activeFacts:3,staleSourceFacts:7}});
      expect(res.data.reasons).toContain("stale_fact_sources_omitted");
      expect(res.data.facts).toEqual(expect.arrayContaining([expect.objectContaining({fact:"VALID_SCOPED_FACT",sourceNote:"valid-source"})]));
      expect(res.text).not.toMatch(/OBSOLETE_|chk-other|archived-source|superseded-source|draft-source|expired-source|malformed-source/);
      const focused=await api.call("vault_preflight",{...args,detail_section:"facts"});
      expect(focused.data.total).toBe(3);expect(focused.text).not.toMatch(/OBSOLETE_|chk-other/);
      expect(snapshot(engine)).toEqual(before);
    }finally{await api.close();engine.close();}
  });

  it("requires valid cached digest evidence and recognizes claim-only and completed-task-only projects",async()=>{
    const {engine,vault,repo,sha}=fixture();const api=await connect(engine);
    try {
      engine.vdb.db.prepare("UPDATE code_files SET content_hash='garbage' WHERE repo_root=? AND rel_path='a.ts'").run(repo);
      engine.vdb.db.prepare("UPDATE code_files SET content='corrupted bytes' WHERE repo_root=? AND rel_path='b.ts'").run(repo);
      const args={project:"alpha",agent_id:"me",repo_root:repo,commit_sha:sha,files:["a.ts","b.ts"],budget_tokens:1500};
      const bad=await api.call("vault_preflight",args);
      expect(bad.data).toMatchObject({readiness:"review_required",indexState:"mixed_index",counts:{unresolvedFiles:2},index:{invalidContentHashFiles:1}});
      expect(bad.data.files).toEqual([expect.objectContaining({file:"a.ts",state:"invalid_content_hash",contentHash:null}),expect.objectContaining({file:"b.ts",state:"content_hash_mismatch",contentHash:null})]);
      expect(bad.text).not.toContain("corrupted bytes");expect(bad.text).not.toContain("garbage");
      // Older imported SQLite snapshots may lack the current NOT NULL
      // constraint. The real MCP path must fail closed even for a NULL digest.
      engine.vdb.db.exec("ALTER TABLE code_files DROP COLUMN content_hash; ALTER TABLE code_files ADD COLUMN content_hash TEXT");
      const nul=await api.call("vault_preflight",args);
      expect(nul.data).toMatchObject({readiness:"review_required",indexState:"mixed_index",counts:{unresolvedFiles:2},index:{invalidContentHashFiles:2}});
      expect(nul.data.files.every((f:any)=>f.state==="invalid_content_hash"&&f.contentHash===null)).toBe(true);
      const c=claimWork(engine.vdb,vault,{project:"claims-only",repoRoot:repo,commitSha:sha,agentId:"other-agent",authIdentity:"workflow:test",resources:["a.ts"]});expect(c.ok).toBe(true);
      addTask(engine.vdb,vault,{project:"done-only",id:"completed-task",title:"Completed task"});
      engine.vdb.db.prepare("UPDATE tasks SET status='done' WHERE id='completed-task'").run();
      const claims=await api.call("vault_preflight",{...args,project:"claims-only"});expect(claims.data.readiness).toBe("conflict");expect(claims.data.counts.conflicts).toBeGreaterThan(0);
      const completed=await api.call("vault_preflight",{...args,project:"done-only"});expect(completed.data.status).toBe("ok");expect(completed.data.counts.openTasks).toBe(0);
      const handoff=await api.call("vault_handoff_brief",{project:"done-only",agent_id:"me"});expect(handoff.data.readiness).toBe("no_open_handoffs");expect(handoff.data.reason).toBeUndefined();
      const own=claimWork(engine.vdb,vault,{project:"alpha",repoRoot:repo,commitSha:sha,agentId:"me",authIdentity:"workflow:test",resources:["remote.ts"]});expect(own.ok).toBe(true);
      const untrusted=await connect(engine,null);
      try {
        const unauth=await untrusted.call("vault_preflight",{...args,files:["remote.ts"]});expect(unauth.data.readiness).toBe("conflict");
        expect(unauth.data.agentIdentity).toBe("caller_supplied");expect(unauth.data.reasons).toContain("agent_principal_unverified");
      }finally{await untrusted.close();}
    }finally{await api.close();engine.close();}
  });

  it("pages handoff blockers and never emits an acceptance template for an incomplete required bundle",async()=>{
    const {engine,vault,repo,sha}=fixture();const api=await connect(engine);
    try {
      const h=createHandoff(engine.vdb,vault,{fromAgent:"sender",toAgent:"me",project:"alpha",repoRoot:repo,commitSha:sha,summary:"Review at next checkpoint",files:["a.ts"],nextActions:["Review fixture"],blockers:Array.from({length:24},(_,i)=>`Blocker ${i} check policy before editing`)}).handoff;
      const args={project:"alpha",agent_id:"me",handoff_id:h.id,budget_tokens:550};
      const before=snapshot(engine);const brief=await api.call("vault_handoff_brief",args);
      expect(brief.data.readiness).toBe("blocked");expect(brief.data.acceptanceTemplate).toBeUndefined();expect(brief.data.evidenceIncomplete).toBe(true);
      const blockers:string[]=[];let offset=0;
      do{
        const page=await api.call("vault_handoff_brief",{...args,detail_section:"blockers",offset});
        expect(page.data.readiness).toBe("blocked");expect(page.data.acceptanceTemplate).toBeUndefined();expect(estimateTokens(page.text)).toBeLessThanOrEqual(550);
        blockers.push(...page.data.blockers);const next=page.data.nextOffset;if(next===null)break;expect(next).toBeGreaterThan(offset);offset=next;
      }while(offset<24);
      expect(blockers).toHaveLength(24);expect(new Set(blockers).size).toBe(24);expect(snapshot(engine)).toEqual(before);
      const ready=createHandoff(engine.vdb,vault,{fromAgent:"sender",toAgent:"me",project:"alpha",repoRoot:repo,commitSha:sha,summary:"Ready but many next actions",files:["b.ts"],nextActions:[...Array(20).keys()].map(i=>`Review item ${i}`)}).handoff;
      const partial=await api.call("vault_handoff_brief",{...args,handoff_id:ready.id,budget_tokens:1200});
      expect(partial.data.evidenceIncomplete).toBe(true);expect(partial.data.readiness).toBe("review_required");expect(partial.data.acceptanceTemplate).toBeUndefined();
    }finally{await api.close();engine.close();}
  });

});
