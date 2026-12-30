import { z } from "zod";
import { buildHandoffBrief, buildPreflight } from "../../store/workflow.js";
import type { ToolPackContext, ToolTextResult } from "./shared.js";

/** One-call scoped workflow snapshots; deliberately no automatic claims/accepts. */
export function registerWorkflowToolPack(ctx: ToolPackContext): void {
  const { server, engine, readOnly, runLogged, authIdentity }=ctx;
  const budget=z.number().int().min(300).max(4000).default(1200);
  const project=z.string().trim().min(1).max(100);
  const agent=z.string().trim().min(1).max(80);
  const offset=z.number().int().min(0).max(100000).default(0);
  const sharedSections=["files","conflicts","facts","policies","refreshIssues","tasks"] as const;
  const result=(data:Record<string,unknown>):ToolTextResult=>({content:[],structuredContent:data});
  server.registerTool("vault_preflight",{
    description:"Read-only coding preflight: exact indexed commit/files, conflicting leases, project checkpoint, constraints, tasks and recorded warnings. No live HEAD check or claims. agent_id is a caller-supplied label. For omitted details, request detail_section and offset (review-only live snapshot page).",
    inputSchema:{ project, agent_id:agent, repo_root:z.string().trim().min(1).max(240),commit_sha:z.string().regex(/^[a-f0-9]{40}$/i),
      files:z.array(z.string().trim().min(1).max(240)).min(1).max(30),budget_tokens:budget,detail_section:z.enum(sharedSections).optional(),offset },annotations:readOnly,
  }, async args=>runLogged("vault_preflight",`files=${args.files.length}`,()=>result(buildPreflight(engine.vdb.db,{
    project:args.project,agentId:args.agent_id,repoRoot:args.repo_root,commitSha:args.commit_sha,files:args.files,
    authIdentity,budget:args.budget_tokens,detailSection:args.detail_section,offset:args.offset,
  })),{project:args.project,budget:args.budget_tokens,jsonOnly:true}));
  server.registerTool("vault_handoff_brief",{
    description:"Read-only handoff inbox or exact handoff readiness for project/agent. Shows revision, commit, file conflicts, blockers, next steps and optional accept template; never accepts or claims. agent_id is a caller-supplied label. Page omitted details from a selected handoff via detail_section and offset.",
    inputSchema:{project,agent_id:agent,handoff_id:z.string().trim().min(1).max(100).optional(),
      limit:z.number().int().min(1).max(10).default(4),budget_tokens:budget,detail_section:z.enum([...sharedSections,"blockers","nextActions"]).optional(),offset},annotations:readOnly,
  }, async args=>runLogged("vault_handoff_brief",args.handoff_id?"selected":"inbox",()=>result(buildHandoffBrief(engine.vdb.db,{
    project:args.project,agentId:args.agent_id,handoffId:args.handoff_id,authIdentity,budget:args.budget_tokens,limit:args.limit,detailSection:args.detail_section,offset:args.offset,
  })),{project:args.project,budget:args.budget_tokens,jsonOnly:true}));
}
