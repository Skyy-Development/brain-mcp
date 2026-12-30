/** Disposable, matched local HTTP benchmark. Run with built old/new dist/index.js.
 * No external network or actual vault data. Report wire bytes separately from model usage. */
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
const [beforePath, afterPath] = process.argv.slice(2);
if (!beforePath || !afterPath) throw new Error("Usage: node scripts/transport-profile.mjs old/dist/index.js new/dist/index.js");
const builds=await Promise.all([beforePath, afterPath].map(x=>import(pathToFileURL(path.resolve(x)).href)));
const samples=Number(process.env.VAULT_TRANSPORT_ROUNDS??40);
const noteCount=Number(process.env.VAULT_TRANSPORT_NOTES??250);
function stats(a) { const v=[...a].sort((a,b)=>a-b);return {p50:+v[Math.floor(v.length*.5)].toFixed(3),p95:+v[Math.min(v.length-1,Math.floor(v.length*.95))].toFixed(3)}; }
const roots=[],engines=[],servers=[];
try {
 for(const lib of builds) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"brain-wire-profile-"));roots.push(root);
  const engine=new lib.VaultEngine(root);engines.push(engine);engine.init();engine.config.autoRegenIndex=false;
  for(let i=0;i<noteCount;i++) engine.write({id:`con-wire-${i}`,type:"concept",title:`Synthetic constraint ${i}`,project:"wire",tldr:"Verified synthetic evidence.",body:"## Config\n"+"Synthetic source and constraints. ".repeat(24),force:true});
  for(let i=0;i<Math.min(25,noteCount);i++) lib.requestRefresh(engine.vdb,{targetType:"note",targetId:`con-wire-${i}`,reason:"Fixture refresh",evidencePath:`con-wire-${i}`});
  servers.push(await lib.startHttpMcpServer(engine,{host:"127.0.0.1",port:0,watch:false,auth:{apiKey:"fixture"} }));
 }
 async function call(i,kind) {
  const start=performance.now(), request=kind==="ping"?{method:"ping"}:{method:"tools/call",params:{name:"vault_read",arguments:{id:"con-wire-0",level:"full",format:"json",learn:false,max_tokens:1200}}};
  const res=await fetch(servers[i].url,{method:"POST",headers:{authorization:"Bearer fixture","content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,...request})});
  const raw=await res.text(),elapsed=performance.now()-start;
  assert.equal(res.status,200);const obj=JSON.parse(raw);assert.equal(obj.id,1);assert(!obj.error);
  if(kind==="read") assert.equal(obj.result.structuredContent.items[0].requestedId,"con-wire-0");
  return {elapsed,bytes:Buffer.byteLength(raw)};
 }
 const previousCompact=process.env.VAULT_JSON_WIRE_MODE;
 delete process.env.VAULT_JSON_WIRE_MODE;
 for(let i=0;i<10;i++) for(const index of [0,1]) for(const kind of ["ping","read"]) await call(index,kind);
 const result={notes:noteCount,rounds:samples,baseline:{},candidate:{}};
 for(const kind of ["ping","read"]) {
  const timings=[[],[]],bytes=[[],[]];
  for(let r=0;r<samples;r++) for(const i of (r%2?[1,0]:[0,1])) {const v=await call(i,kind);timings[i].push(v.elapsed);bytes[i].push(v.bytes);}
  for(const [i,name] of [[0,"baseline"],[1,"candidate"]])result[name][kind]={...stats(timings[i]),wireBytes:stats(bytes[i]).p50};
 }
 process.env.VAULT_JSON_WIRE_MODE="compact";
 const compact=await call(1,"read");result.candidate.compactReadWireBytes=compact.bytes;
 if(previousCompact===undefined)delete process.env.VAULT_JSON_WIRE_MODE;else process.env.VAULT_JSON_WIRE_MODE=previousCompact;
 console.log(JSON.stringify(result,null,2));
} finally {
 for(const s of servers)await s.close();
 for(const e of engines)e.close();
 for(const p of roots)fs.rmSync(p,{recursive:true,force:true});
}
