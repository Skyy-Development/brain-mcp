import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { build } from "tsup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createVaultMcpServer } from "../src/mcp/server.js";
import {
  checkConflicts, claimWork, createHandoff, listActiveClaims, listHandoffs,
  releaseClaim, renewClaim, type ClaimWorkResult,
} from "../src/store/collab.js";
import { VaultDatabase } from "../src/store/db.js";
import { VaultEngine } from "../src/store/engine.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA = "1111111111111111111111111111111111111111";

describe("lease fencing and authorization", () => {
  let db: VaultDatabase;
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-fence-"));
    db = new VaultDatabase(":memory:");
  });
  afterEach(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("never revives a released/expired lease or lets a caller mint its ID", () => {
    const old = claimWork(db, root, { agentId: "a", resources: ["a.ts"] });
    releaseClaim(db, root, { leaseId: old.leaseId! });
    for (const agentId of ["a", "b"]) {
      expect(() => claimWork(db, root, { agentId, leaseId: old.leaseId!, resources: ["b.ts"] }))
        .toThrow(/active|owned/i);
    }
    expect(() => claimWork(db, root, { agentId: "a", leaseId: "made-up", resources: ["a.ts"] })).toThrow(/not found/);
    expect(() => claimWork(db, root, { agentId: "a", expectedRev: 1, resources: ["a.ts"] })).toThrow(/REV_CONFLICT/);
    const fresh = claimWork(db, root, { agentId: "a", resources: ["a.ts"] });
    expect(fresh.leaseId).not.toBe(old.leaseId);
    expect(releaseClaim(db, root, { leaseId: old.leaseId! }).releasedCount).toBe(0);
    expect(listActiveClaims(db.db)).toEqual(fresh.claims);
  });

  it("extends one existing lease without reparenting, and validates mixed revisions atomically", () => {
    const first = claimWork(db, root, { agentId: "a", resources: ["a.ts", "b.ts"], project: "p", repoRoot: "/one", commitSha: SHA });
    const extended = claimWork(db, root, {
      agentId: "a", leaseId: first.leaseId!, resources: ["a.ts", "c.ts"], expectedRev: 1,
    });
    expect(extended.leaseId).toBe(first.leaseId);
    expect(extended.claims.map((c) => c.resource).sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(extended.claims.every((c) => c.project === "p" && c.repoRoot === "/one" && c.commitSha === SHA)).toBe(true);
    expect(new Set(extended.claims.map((c) => c.expiresAt)).size).toBe(1);
    expect(new Set(extended.claims.map((c) => c.rev))).toEqual(new Set([1, 2]));
    const other = claimWork(db, root, { agentId: "a", resources: ["other.ts"], project: "p", repoRoot: "/one", commitSha: SHA });
    expect(() => claimWork(db, root, {
      agentId: "a", leaseId: extended.leaseId!, resources: ["other.ts"],
    })).toThrow(/LEASE_CONFLICT/);
    expect(() => claimWork(db, root, {
      agentId: "a", leaseId: extended.leaseId!, resources: ["new.ts"], commitSha: OTHER_SHA,
    })).toThrow(/LEASE_SCOPE_MISMATCH/);
    expect(() => renewClaim(db, { leaseId: extended.leaseId!, expectedRev: 2 })).toThrow(/REV_CONFLICT/);
    expect(() => releaseClaim(db, root, {
      leaseId: extended.leaseId!, expectedRevs: [{ id: extended.claims[0]!.id, rev: extended.claims[0]!.rev }],
    })).toThrow(/REV_CONFLICT/);
    const currentRevs = extended.claims.map(({ id, rev }) => ({ id, rev }));
    const renewed = renewClaim(db, { leaseId: extended.leaseId!, expectedRevs: currentRevs });
    expect(renewed.claims).toHaveLength(3);
    expect(() => releaseClaim(db, root, { leaseId: extended.leaseId!, expectedRevs: currentRevs })).toThrow(/REV_CONFLICT/);
    expect(releaseClaim(db, root, {
      leaseId: extended.leaseId!, expectedRevs: renewed.claims.map(({ id, rev }) => ({ id, rev })),
    }).releasedCount).toBe(3);
    expect(listActiveClaims(db.db)).toEqual(other.claims);
  });

  it("preempts the whole conflicting atomic lease and hides expired siblings before pruning", () => {
    const first = claimWork(db, root, { agentId: "a", resources: ["a.ts", "b.ts"] });
    const forced = claimWork(db, root, { agentId: "b", resources: ["a.ts"], force: true });
    expect(forced.ok).toBe(true);
    expect(listActiveClaims(db.db).map((c) => c.agentId)).toEqual(["b"]);
    expect(() => renewClaim(db, { leaseId: first.leaseId! })).toThrow(/active/);
    const expired = claimWork(db, root, { agentId: "c", resources: ["c.ts", "d.ts"] });
    db.db.prepare("UPDATE work_claims SET expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", expired.claims[0]!.id);
    expect(listActiveClaims(db.db, { leaseId: expired.leaseId! })).toEqual([]);
    expect(checkConflicts(db.db, { agentId: "d", resources: ["d.ts"] }).hasConflict).toBe(false);
    expect(claimWork(db, root, { agentId: "d", resources: ["d.ts"] }).ok).toBe(true);
    expect(() => claimWork(db, root, { agentId: "c", leaseId: expired.leaseId!, resources: ["c.ts"] })).toThrow(/active/);
    expect(db.db.prepare("SELECT DISTINCT status, rev FROM work_claims WHERE lease_id = ?").all(expired.leaseId!))
      .toEqual([expect.objectContaining({ status: "expired", rev: 2 })]);
  });

  it("resolves GitHub aliases and local absolute/relative file aliases", () => {
    claimWork(db, root, { agentId: "a", repoRoot: "git@github.com:example/repo.git", resources: ["src/a.ts"] });
    expect(claimWork(db, root, {
      agentId: "b", repoRoot: "https://github.com/Example/Repo/tree/main", resources: ["./src/a.ts"],
    }).ok).toBe(false);
    const own = claimWork(db, root, { agentId: "a", repoRoot: "/fake/project", resources: ["/fake/project/src/a.ts"] });
    expect(own.claims[0]!.resource).toBe("src/a.ts");
    expect(checkConflicts(db.db, { agentId: "b", repoRoot: "/fake/project", resources: ["src/a.ts"] }).hasConflict).toBe(true);
    expect(releaseClaim(db, root, { leaseId: own.leaseId!, resource: "/fake/project/src/a.ts" }).releasedCount).toBe(1);
  });

  it("inherits repo, commit and files when handing off a lease without repeating its scope", () => {
    const claim = claimWork(db, root, { agentId: "a", project: "p", repoRoot: "/one", commitSha: SHA, resources: ["a.ts", "b.ts"] });
    const result = createHandoff(db, root, { fromAgent: "a", summary: "Done", releaseClaims: true, leaseId: claim.leaseId! });
    expect(result.handoff).toMatchObject({ repoRoot: "/one", project: "p", commitSha: SHA, files: ["a.ts", "b.ts"] });
    expect(result.releasedClaimIds).toHaveLength(2);
  });

  it("rolls back a handoff and all release changes when a revision is stale", () => {
    const claim = claimWork(db, root, { agentId: "a", resources: ["a.ts", "b.ts"] });
    const handoffOpts = { fromAgent: "a", summary: "Done", releaseClaims: true, leaseId: claim.leaseId! };
    expect(() => createHandoff(db, root, { ...handoffOpts, expectedRev: 2 })).toThrow(/REV_CONFLICT/);
    expect(listHandoffs(db.db, { status: "all" })).toEqual([]);
    expect(listActiveClaims(db.db)).toHaveLength(2);
    expect(createHandoff(db, root, { ...handoffOpts, expectedRev: 1 }).releasedClaimIds).toHaveLength(2);
  });
});

describe("MCP authenticated principal boundaries", () => {
  it("rejects renew/release/handoff and spoofed claims by a different principal but permits shared-principal labels", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-owner-"));
    const engine = new VaultEngine(root);
    engine.init();
    const setup = async (principal: string) => {
      const server = createVaultMcpServer(engine, { authIdentity: principal });
      const client = new Client({ name: principal, version: "1" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(ct), server.connect(st)]);
      return { server, client, call: (args: Record<string, unknown>) => client.callTool({ name: "vault_collab", arguments: args }) };
    };
    const a = await setup("oauth:a");
    const b = await setup("oauth:b");
    const na = await setup("oauth:a");
    try {
      const claim = await a.call({ action: "claim", agent_id: "worker", resources: ["a.ts"], format: "json" });
      expect(claim.isError).not.toBe(true);
      const data = (claim.structuredContent as { data: { lease_id: string } }).data;
      const lease_id = data.lease_id;
      const spoof = await b.call({ action: "claim", agent_id: "worker", resources: ["a.ts"], format: "json" });
      expect(spoof.structuredContent).toMatchObject({ status: "conflict" });
      for (const input of [
        { action: "renew", lease_id },
        { action: "release", lease_id },
        { action: "claim", lease_id, agent_id: "worker", resources: ["b.ts"] },
        { action: "handoff", agent_id: "worker", summary: "Done", release_claims: true, lease_id },
      ]) {
        expect((await b.call(input)).isError).toBe(true);
      }
      expect(listActiveClaims(engine.vdb.db)).toHaveLength(1);
      expect(listHandoffs(engine.vdb.db)).toEqual([]);
      expect((await na.call({ action: "renew", lease_id, expected_rev: 1 })).isError).not.toBe(true);
      expect((await na.call({ action: "release", lease_id, expected_rev: 2 })).structuredContent)
        .toMatchObject({ data: { released_count: 1 } });
    } finally {
      for (const c of [a, b, na]) {
        await c.client.close();
        await c.server.close();
      }
      engine.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("cross-connection 20-agent stress and interrupted transaction recovery", () => {
  it("only grants one competing multifile lease and one auto-claim handoff, even across independent SQLite connections", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-thread-swarm-"));
    const dbPath = path.join(root, "swarm.sqlite");
    const dir = path.join(root, "worker");
    const workers: Worker[] = [];
    let db: VaultDatabase | undefined = new VaultDatabase(dbPath);
    try {
      const { handoff } = createHandoff(db, root, {
        fromAgent: "coordinator", summary: "Transfer two files", project: "swarm",
        repoRoot: "https://github.com/example/swarm", commitSha: SHA, files: ["handoff-a.ts", "handoff-b.ts"],
      });
      // Compile the actual store implementation, not a mock. Every worker
      // below opens its own SQLite connection in a separate JS isolate.
      await build({
        config: false, entry: [fileURLToPath(new URL("./fixtures/collab-swarm-worker.ts", import.meta.url))],
        outDir: dir, format: ["cjs"], platform: "node", target: "node22",
        dts: false, silent: true, removeNodeProtocol: false, noExternal: ["yaml"], outExtension: () => ({ js: ".cjs" }),
      });
      const workerPath = path.join(dir, "collab-swarm-worker.cjs");
      type Result = { ready: false; accepted: boolean; agentId: string; claim: ClaimWorkResult };
      const pending = Array.from({ length: 20 }, (_, index) => {
        const worker = new Worker(workerPath, { workerData: { root, dbPath, handoffId: handoff.id, index } });
        workers.push(worker);
        let ready!: () => void;
        let done!: (value: Result) => void;
        let rejectReady!: (error: Error) => void;
        let rejectDone!: (error: Error) => void;
        const readiness = new Promise<void>((resolve, reject) => { ready = resolve; rejectReady = reject; });
        const result = new Promise<Result>((resolve, reject) => { done = resolve; rejectDone = reject; });
        // Both promises are awaited below; attach rejection handlers immediately.
        void readiness.catch(() => {});
        void result.catch(() => {});
        const fail = (error: Error) => { rejectReady(error); rejectDone(error); };
        worker.on("error", fail);
        worker.on("exit", (code) => { if (code !== 0) fail(new Error(`Worker exited ${code}`)); });
        worker.on("message", (m) => {
          if (m.error) fail(new Error(m.error));
          else if (m.ready) ready();
          else done(m as Result);
        });
        return { worker, readiness, result };
      });
      await Promise.all(pending.map((p) => p.readiness));
      for (const p of pending) p.worker.postMessage("go");
      const results = await Promise.all(pending.map((p) => p.result));
      const leaseWinners = results.filter((r) => r.claim.ok);
      expect(leaseWinners).toHaveLength(1);
      expect(leaseWinners[0]!.claim.claims).toHaveLength(2);
      expect(results.filter((r) => r.accepted)).toHaveLength(1);
      expect(listActiveClaims(db.db, { project: "swarm" })).toHaveLength(4);
      expect(listHandoffs(db.db, { status: "accepted" })).toMatchObject([{ id: handoff.id, rev: 2 }]);
      const mirror = fs.readFileSync(path.join(root, "00_INDEX", "COLLAB.md"), "utf8");
      expect(mirror).toContain("Active Claims: 4 | Open Handoffs: 0");
      for (const row of listActiveClaims(db.db)) expect(mirror).toContain(row.id);
      for (const worker of workers) await worker.terminate();
      workers.length = 0;
      db.close();
      db = undefined;
      const crash = new Worker(workerPath, { workerData: { root, dbPath, handoffId: handoff.id, index: 21, mode: "crash" } });
      workers.push(crash);
      await new Promise<void>((resolve, reject) => {
        crash.once("error", reject);
        crash.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Crash worker exited ${code}`)));
      });
      db = new VaultDatabase(dbPath);
      expect(listActiveClaims(db.db)).toHaveLength(4);
      const winner = leaseWinners[0]!;
      expect(() => renewClaim(db!, { leaseId: winner.claim.leaseId!, authIdentity: "oauth:other" })).toThrow(/principal/);
      expect(listHandoffs(db.db, { status: "accepted" })).toHaveLength(1);
    } finally {
      for (const worker of workers) await worker.terminate();
      db?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
});
