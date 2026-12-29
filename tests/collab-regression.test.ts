import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { indexRepository, searchCodeSymbols } from "../src/store/code-memory.js";
import {
  acceptHandoff,
  checkConflicts,
  claimWork,
  createHandoff,
  listActiveClaims,
  listHandoffs,
  releaseClaim,
  renewClaim,
} from "../src/store/collab.js";
import { VaultDatabase } from "../src/store/db.js";
import {
  deleteWorkbenchItem,
  getWorkbenchItem,
  grepRepoFiles,
  listRepoFiles,
  publishWorkbenchItem,
  readRepoFile,
} from "../src/store/workbench.js";

let vdb: VaultDatabase;
let root: string;

beforeEach(() => {
  vdb = new VaultDatabase(":memory:");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-collab-"));
});

afterEach(() => {
  vdb.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("work leases and handoffs", () => {
  it("detects aliases for a claimed path before granting any part of a lease", () => {
    claimWork(vdb, root, { agentId: "a", resources: ["src/main.ts"] });
    const request = { agentId: "b", resources: ["test.ts", "src\\sub\\..\\.\\main.ts"] };
    expect(checkConflicts(vdb.db, request).hasConflict).toBe(true);
    expect(claimWork(vdb, root, request).ok).toBe(false);
    expect(listActiveClaims(vdb.db, { agentId: "b" })).toEqual([]);
  });

  it("keeps a lease renewable by its owner when another agent tries to join it", () => {
    const { leaseId } = claimWork(vdb, root, { agentId: "a", resources: ["a.ts"] });
    expect(() => claimWork(vdb, root, {
      agentId: "b", resources: ["b.ts"], leaseId: leaseId!,
    })).toThrow(/lease.*owned/i);
    expect(renewClaim(vdb, { leaseId: leaseId!, agentId: "a" }).claims).toHaveLength(1);
  });

  it("only releases the requested resources, even when given a lease or agent filter", () => {
    const { leaseId } = claimWork(vdb, root, { agentId: "a", resources: ["a.ts", "b.ts", "c.ts"] });
    const res = releaseClaim(vdb, root, {
      agentId: "a", leaseId: leaseId!, resources: ["./a.ts", "b.ts"],
    });
    expect(res.releasedCount).toBe(2);
    expect(() => releaseClaim(vdb, root, { agentId: "a", resources: [] })).toThrow(/resource/i);
    expect(listActiveClaims(vdb.db).map((c) => c.resource)).toEqual(["c.ts"]);
  });

  it("releases only the sender's matching files in the requested project and repository", () => {
    const agentId = "a";
    const repoRoot = "/one";
    const project = "p";
    const first = claimWork(vdb, root, { agentId, repoRoot, project, resources: ["a.ts", "b.ts"] });
    claimWork(vdb, root, { agentId, project, repoRoot: "/two", resources: ["a.ts"] });
    claimWork(vdb, root, { agentId, project: "other", repoRoot, resources: ["a.ts"] });
    const result = createHandoff(vdb, root, {
      fromAgent: agentId, repoRoot, project, summary: "Done", files: ["./a.ts"], releaseClaims: true,
    });
    expect(result.releasedClaimIds).toEqual([first.claims[0]!.id]);
    expect(listActiveClaims(vdb.db)).toHaveLength(3);
  });

  it("can deliberately release an entire lease for an open handoff", () => {
    const lease = claimWork(vdb, root, { agentId: "a", resources: ["a.ts", "b.ts"] });
    claimWork(vdb, root, { agentId: "a", resources: ["c.ts"] });
    const result = createHandoff(vdb, root, {
      fromAgent: "a", summary: "Done", files: ["a.ts"], releaseClaims: true, leaseId: lease.leaseId!,
    });
    expect(result.releasedClaimIds).toHaveLength(2);
    expect(listActiveClaims(vdb.db).map((c) => c.resource)).toEqual(["c.ts"]);
    expect(acceptHandoff(vdb, root, { id: result.handoff.id, agentId: "b" }).ok).toBe(true);
  });

  it("leaves a directed handoff open and unclaimed for the specified recipient", () => {
    const { handoff } = createHandoff(vdb, root, {
      fromAgent: "a", toAgent: "b", summary: "Review", files: ["main.ts"],
    });
    const request = { id: handoff.id, claimFiles: true, expectedRev: 1 };
    expect(() => acceptHandoff(vdb, root, { ...request, agentId: "c" })).toThrow(/assigned/i);
    expect(listActiveClaims(vdb.db)).toEqual([]);
    expect(acceptHandoff(vdb, root, { ...request, agentId: "b" }).claims).toHaveLength(1);
  });

  it("applies the handoff limit after repo filtering", () => {
    const { handoff } = createHandoff(vdb, root, { fromAgent: "a", repoRoot: "/ONE/", summary: "First" });
    createHandoff(vdb, root, { fromAgent: "a", repoRoot: "/two", summary: "Second" });
    expect(listHandoffs(vdb.db, { repoRoot: "/one", limit: 1 })).toEqual([handoff]);
  });
});

describe("workbench", () => {
  it("does not mistake an on-demand file read for a completed code index", async () => {
    const file = "entry.ts";
    fs.writeFileSync(path.join(root, file), "export function readBeforeIndex() {}");
    await readRepoFile(vdb, { repoRoot: root, file });
    indexRepository(vdb, root);
    expect(searchCodeSymbols(vdb.db, { query: "readBeforeIndex" })).toHaveLength(1);
  });

  it("distinguishes an item name from another item's ID during lookup and archive", () => {
    const first = publishWorkbenchItem(vdb, root, { name: "test", content: "first" }).record;
    const second = publishWorkbenchItem(vdb, root, { name: first.id, content: "second" }).record;
    expect(getWorkbenchItem(vdb.db, { id: first.id }).record).toEqual(first);
    expect(getWorkbenchItem(vdb.db, { name: second.name }).record).toEqual(second);
    expect(deleteWorkbenchItem(vdb, root, { name: second.name }).id).toBe(second.id);
    expect(deleteWorkbenchItem(vdb, root, { name: second.name }).archived).toBe(false);
    expect(getWorkbenchItem(vdb.db, { id: first.id }).record).toEqual(first);
  });

  it("separates indexed working copies from pinned local Git file contents and listings", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const write = (file: string, value: string) => fs.writeFileSync(path.join(root, file), value);
    git("init", "-q");
    write("index.ts", "committed");
    write("clean.ts", "unchanged");
    git("add", "index.ts", "clean.ts");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base");
    const commitSha = git("rev-parse", "HEAD");
    write("index.ts", "dirty");
    write("untracked.ts", "dirty");
    indexRepository(vdb, root);

    const pin = { repoRoot: root, commitSha };
    const listing = await listRepoFiles(vdb, pin);
    expect(listing.files.map((file) => file.path)).toEqual(["clean.ts", "index.ts"]);
    expect((await listRepoFiles(vdb, { repoRoot: root })).commitSha).toBe("working-tree");
    expect((await readRepoFile(vdb, { ...pin, file: "index.ts" })).content).toContain("committed");
    await expect(readRepoFile(vdb, { ...pin, file: "untracked.ts" })).rejects.toThrow(/not found/);
    const cached = await readRepoFile(vdb, { repoRoot: root, file: "index.ts" });
    expect(cached.content).toContain("dirty");
    expect(cached.commitSha).toBe("working-tree");
    expect(grepRepoFiles(vdb.db, { query: "dirty" }).map((m) => m.commitSha)).toEqual([null, null]);
    expect((await readRepoFile(vdb, { repoRoot: root, file: "clean.ts" })).commitSha).toBe(commitSha);
    indexRepository(vdb, root);
    expect(vdb.db.prepare("SELECT content FROM code_file_revs WHERE content = 'dirty'").all()).toEqual([]);
    git("add", "index.ts", "untracked.ts");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "updated");
    indexRepository(vdb, root);
    const updated = git("rev-parse", "HEAD");
    expect((await readRepoFile(vdb, { repoRoot: root, file: "index.ts" })).commitSha).toBe(updated);
    expect((await readRepoFile(vdb, { ...pin, file: "index.ts" })).content).toContain("committed");
  });
});
