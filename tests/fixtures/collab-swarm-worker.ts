import { parentPort, workerData } from "node:worker_threads";
import { VaultDatabase } from "../../src/store/db.js";
import { acceptHandoff, claimWork } from "../../src/store/collab.js";

const { dbPath, root, handoffId, index, mode } = workerData as {
  dbPath: string; root: string; handoffId: string; index: number; mode?: "crash";
};
const db = new VaultDatabase(dbPath);
if (mode === "crash") {
  db.db.exec("BEGIN IMMEDIATE");
  db.db.exec("UPDATE work_claims SET status = 'released' WHERE status = 'active'");
  // Simulate process loss before the transaction commits. The parent must
  // recover the original rows, not a half-published lease transition.
  process.exit(0);
}
parentPort!.postMessage({ ready: true });
parentPort!.once("message", () => {
  try {
    const agentId = `agent-${index}`;
    const authIdentity = `oauth:test-${index}`;
    const claim = claimWork(db, root, {
      agentId, authIdentity, project: "swarm",
      repoRoot: "https://github.com/example/swarm",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      resources: ["src/shared.ts", `src/unique-${index}.ts`],
    });
    let accepted = false;
    try {
      accepted = acceptHandoff(db, root, {
        id: handoffId, agentId, authIdentity, claimFiles: true,
        expectedRev: 1, expectedCommitSha: "0123456789abcdef0123456789abcdef01234567",
      }).ok;
    } catch (error) {
      if (!String(error).includes("HANDOFF_ALREADY_ACCEPTED")) throw error;
    }
    parentPort!.postMessage({ ready: false, accepted, claim, agentId });
  } catch (error) {
    parentPort!.postMessage({ error: String(error) });
  } finally {
    db.close();
  }
});
