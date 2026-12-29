import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadVaultConfig } from "../core/config.js";
import { atomicWriteFileSync, toPosixRelPath } from "../core/fs-atomic.js";
import { parseMarkdownNote } from "../core/parser.js";
import { walkVaultMarkdownFiles } from "./indexer.js";

const SIDECAR_SUFFIXES = ["", "-wal", "-shm", "-journal"];
const DB_REL = ".vault/index.db";
const MANIFEST = "manifest.json";
export const RESTORE_INCOMPLETE_MARKER = ".brain-restore-incomplete";

function restoreReservationPath(vaultRoot: string): string {
  return `${path.resolve(vaultRoot)}${RESTORE_INCOMPLETE_MARKER}`;
}

/** Guard both the initial mkdir window and the already-reserved incomplete vault. */
export function hasIncompleteVaultRestore(vaultRoot: string): boolean {
  return !!fs.lstatSync(restoreReservationPath(vaultRoot), { throwIfNoEntry: false }) ||
    !!fs.lstatSync(path.join(vaultRoot, RESTORE_INCOMPLETE_MARKER), { throwIfNoEntry: false });
}
const GENERATED_NOTES = new Map([
  ["00_INDEX/README.md", "idx-master"],
  ["00_INDEX/FACTS.md", "idx-facts"],
  ["00_INDEX/TASKS.md", "idx-tasks"],
  ["00_INDEX/COLLAB.md", "idx-collab"],
]);

function assertNewDbPath(target: string): void {
  for (const suffix of SIDECAR_SUFFIXES) {
    if (fs.lstatSync(target + suffix, { throwIfNoEntry: false })) {
      throw new Error(`Backup destination or sidecar already exists: ${target + suffix}`);
    }
  }
}

function syncFile(file: string): void {
  const fd = fs.openSync(file, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function syncDirectory(dir: string): void {
  // Windows does not support POSIX directory fsync. File data is still synced.
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function checkSqlite(db: DatabaseSync, full = false): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'notes'").get()) {
    throw new Error("Uninitialized vault database (missing notes table).");
  }
  const rows = db.prepare(full ? "PRAGMA integrity_check" : "PRAGMA quick_check").all();
  if (rows.length !== 1 || Object.values(rows[0] ?? {})[0] !== "ok") {
    throw new Error("SQLite backup failed integrity check.");
  }
  if (full && db.prepare("PRAGMA foreign_key_check").all().length > 0) {
    throw new Error("SQLite backup failed foreign key check.");
  }
}

/** Snapshot committed SQLite state (including WAL), not the matching vault files. */
export async function backupVaultDatabase(
  vaultRoot: string,
  destination: string,
): Promise<{ path: string; sizeBytes: number }> {
  const { dbPath } = loadVaultConfig(vaultRoot);
  if (!fs.statSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Vault database not found: ${dbPath}`);
  }
  if (!destination.trim() || /[-](wal|shm|journal)$/i.test(destination)) {
    throw new Error("Provide a new backup file path, avoiding SQLite sidecar names.");
  }
  const target = path.resolve(destination);
  assertNewDbPath(target);
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(parent, ".vault-backup-"));
  const snapshot = path.join(staging, "index.db");
  try {
    // Opening via VaultEngine would bootstrap a mistyped root and modify the source.
    const source = new DatabaseSync(dbPath, { readOnly: true });
    try {
      if (!source.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'notes'").get()) {
        throw new Error(`Uninitialized vault database: ${dbPath}`);
      }
      const { backup } = await import("node:sqlite");
      if (typeof backup === "function") {
        await backup(source, snapshot);
      } else {
        // Node 22.13–22.15 supports SQLite snapshots through VACUUM INTO.
        source.prepare("VACUUM INTO ?").run(snapshot);
      }
    } finally {
      source.close();
    }

    fs.chmodSync(snapshot, 0o600);
    const copy = new DatabaseSync(snapshot);
    try {
      // Make the copy self-contained: it never depends on mutable WAL sidecars.
      const mode = copy.prepare("PRAGMA journal_mode=DELETE").get();
      if (mode?.journal_mode !== "delete") throw new Error("Could not finalize standalone SQLite backup.");
      checkSqlite(copy);
    } finally {
      copy.close();
    }
    for (const suffix of SIDECAR_SUFFIXES.slice(1)) {
      if (fs.existsSync(snapshot + suffix)) throw new Error(`Unexpected SQLite backup sidecar: ${suffix}`);
    }
    syncFile(snapshot);
    const sizeBytes = fs.statSync(snapshot).size;
    // A hard link publishes only a verified file and atomically refuses overwrite.
    assertNewDbPath(target);
    fs.linkSync(snapshot, target);
    syncDirectory(parent);
    return { path: target, sizeBytes };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

interface BundleFile {
  path: string;
  sizeBytes: number;
  sha256: string;
  mtimeMs: number;
}
interface BundleManifest {
  format: "ai-brain-vault-bundle";
  version: 1;
  createdAt: string;
  directories: string[];
  files: BundleFile[];
}

function validRelativePath(rel: unknown): rel is string {
  // Use portable paths and reject Windows device/normalization aliases as well
  // as traversal. Otherwise a forged manifest could become a different path on restore.
  return typeof rel === "string" && !!rel && !/[\\:<>"|?*\u0000-\u001f]/.test(rel) &&
    !rel.split("/").some((part) => !part || /[. ]$/.test(part) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part));
}

function safePath(root: string, rel: string): string {
  if (!validRelativePath(rel)) throw new Error("Invalid vault bundle path.");
  return path.join(root, ...rel.split("/"));
}

/** Real path of an absent destination, resolving only its nearest existing ancestor. */
function futureRealPath(target: string): string {
  let cursor = path.resolve(target);
  const tail: string[] = [];
  while (!fs.lstatSync(cursor, { throwIfNoEntry: false })) {
    tail.unshift(path.basename(cursor));
    cursor = path.dirname(cursor);
  }
  return path.join(fs.realpathSync(cursor), ...tail);
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return !rel || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

function reserveDestination(source: string, destination: string, restoring = false): string {
  if (!destination.trim()) throw new Error("Provide a fresh destination directory.");
  const target = path.resolve(destination);
  if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error(`Destination already exists: ${target}`);
  const resolved = futureRealPath(target);
  if (isInside(source, resolved) || isInside(resolved, source)) {
    throw new Error("Source and destination directories must not overlap.");
  }
  const reservation = restoreReservationPath(target);
  if (fs.lstatSync(reservation, { throwIfNoEntry: false })) throw new Error(`Destination has an incomplete restore reservation: ${target}`);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  if (restoring) {
    // Publish a sibling reservation before mkdir, so even a crash immediately
    // after mkdir cannot expose a supposedly ready but empty vault to init.
    atomicWriteFileSync(reservation, "Restore incomplete. Do not initialize.\n", { exclusive: true, mode: 0o600 });
    syncDirectory(path.dirname(target));
  }
  try {
    // Exclusive mkdir; never overwrite a previously existing directory.
    fs.mkdirSync(target, { mode: 0o700 });
  } catch (error) {
    if (restoring) fs.unlinkSync(reservation);
    throw error;
  }
  return target;
}

function walkTree(root: string, excludeDb = false): { directories: string[]; files: string[] } {
  const directories: string[] = [];
  const files: string[] = [];
  const visit = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = toPosixRelPath(root, abs);
      if (!validRelativePath(rel)) throw new Error(`Unsupported vault bundle path: ${rel}`);
      const st = fs.lstatSync(abs);
      // Do not dereference links or devices, whose contents may live outside the vault.
      if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
        throw new Error(`Unsupported symlink or special file in vault bundle: ${rel}`);
      }
      if (excludeDb && SIDECAR_SUFFIXES.some((suffix) => rel === DB_REL + suffix)) continue;
      if (rel === RESTORE_INCOMPLETE_MARKER) throw new Error("Source is an incomplete restore.");
      if (st.isDirectory()) {
        directories.push(rel);
        visit(abs);
      } else files.push(rel);
    }
  };
  visit(root);
  return { directories, files };
}

function streamFile(file: string, rel: string, copyTo?: string): BundleFile {
  const inputFd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let outputFd: number | undefined;
  try {
    const before = fs.fstatSync(inputFd);
    if (!before.isFile()) throw new Error(`Not a regular vault file: ${rel}`);
    if (copyTo !== undefined) outputFd = fs.openSync(copyTo, "wx", 0o600);
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(256 * 1024);
    let sizeBytes = 0;
    for (;;) {
      const n = fs.readSync(inputFd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
      sizeBytes += n;
      if (outputFd !== undefined) {
        let written = 0;
        while (written < n) written += fs.writeSync(outputFd, buf, written, n - written);
      }
    }
    const after = fs.fstatSync(inputFd);
    if (before.size !== after.size || sizeBytes !== before.size ||
      before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error(`File changed while copying: ${rel}. Stop all writers and editors.`);
    }
    if (outputFd !== undefined) {
      fs.futimesSync(outputFd, before.atime, before.mtime);
      fs.fsyncSync(outputFd);
    }
    return { path: rel, sizeBytes, sha256: hash.digest("hex"), mtimeMs: before.mtimeMs };
  } finally {
    if (outputFd !== undefined) fs.closeSync(outputFd);
    fs.closeSync(inputFd);
  }
}

function verifySnapshot(root: string, files: BundleFile[]): void {
  const byPath = new Map(files.map((file) => [file.path, file]));
  if (!byPath.has(DB_REL)) throw new Error("Missing bundled SQLite database.");
  for (const suffix of SIDECAR_SUFFIXES.slice(1)) {
    if (byPath.has(DB_REL + suffix)) throw new Error("SQLite sidecars are not allowed in a bundle.");
  }
  const db = new DatabaseSync(safePath(root, DB_REL), { readOnly: true });
  try {
    checkSqlite(db, true);
    const rows = db.prepare("SELECT id, path, content_hash FROM notes").all() as Array<{
      id: string; path: string; content_hash: string;
    }>;
    const byId = new Map(rows.map((row) => [row.id, row]));
    const generatedNotes = new Map(GENERATED_NOTES);
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='agent_workbench'").get()) {
      const items = db.prepare("SELECT id, name FROM agent_workbench").all() as Array<{ id: string; name: string }>;
      for (const item of items) generatedNotes.set(`04_ARTIFACTS/workbench/${item.name}.md`, item.id);
    }
    const seen = new Set<string>();
    for (const abs of walkVaultMarkdownFiles(root)) {
      const rel = toPosixRelPath(root, abs);
      const note = parseMarkdownNote(rel, fs.readFileSync(abs, "utf8"));
      const id = note.frontmatter.id;
      if (seen.has(id)) throw new Error(`Duplicate note ID in snapshot: ${id}`);
      seen.add(id);
      const indexed = byId.get(id);
      const generated = generatedNotes.get(rel) === id;
      // Generated dashboards can legitimately lag their authoritative SQL tables.
      if ((!indexed && !generated) || (indexed && (indexed.path !== rel ||
        (!generated && indexed.content_hash !== note.contentHash)))) {
        throw new Error(`Markdown/SQLite mismatch: ${rel}. Stop writers, review and reconcile indexed notes before retrying.`);
      }
    }
    for (const row of rows) {
      if (!seen.has(row.id)) throw new Error(`Missing indexed Markdown note: ${row.path}. Do not initialize this incomplete snapshot.`);
    }
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='media_assets'").get()) {
      const media = db.prepare("SELECT rel_path, byte_size, sha256 FROM media_assets").all() as Array<{
        rel_path: string; byte_size: number; sha256: string;
      }>;
      for (const asset of media) {
        const file = byPath.get(asset.rel_path);
        if (!file || file.sizeBytes !== asset.byte_size || file.sha256 !== asset.sha256) {
          throw new Error(`Media/SQLite mismatch: ${asset.rel_path}`);
        }
      }
    }
  } finally {
    db.close();
  }
}

function createDirectories(root: string, directories: string[]): void {
  for (const rel of directories) fs.mkdirSync(safePath(root, rel), { mode: 0o700 });
}

function syncDirectoryTree(root: string, directories: string[]): void {
  for (const rel of [...directories].reverse()) syncDirectory(safePath(root, rel));
  syncDirectory(root);
}

/** Offline full-vault bundle. Callers must stop all services, agents and external editors first. */
export async function backupVaultBundle(vaultRoot: string, destination: string): Promise<{ path: string; fileCount: number; sizeBytes: number }> {
  const source = fs.realpathSync(vaultRoot);
  if (hasIncompleteVaultRestore(source)) throw new Error("Source is an incomplete restore.");
  const tree = walkTree(source, true);
  const { dbPath } = loadVaultConfig(source);
  if (!fs.lstatSync(dbPath, { throwIfNoEntry: false })?.isFile()) throw new Error("Vault database not found or not a regular file.");
  const target = reserveDestination(source, destination);
  let complete = false;
  try {
    const content = path.join(target, "vault");
    fs.mkdirSync(content, { mode: 0o700 });
    createDirectories(content, tree.directories);
    const files: BundleFile[] = [];
    // Guard against unexpected database writes during the offline snapshot. External
    // editors do not participate in this lock, hence explicit operator quiescence.
    const lock = new DatabaseSync(dbPath);
    let locked = false;
    try {
      lock.exec("PRAGMA busy_timeout=1000; BEGIN IMMEDIATE;");
      locked = true;
      await backupVaultDatabase(source, safePath(content, DB_REL));
      files.push(streamFile(safePath(content, DB_REL), DB_REL));
      for (const rel of tree.files) files.push(streamFile(safePath(source, rel), rel, safePath(content, rel)));
      const after = walkTree(source, true);
      if (JSON.stringify(after) !== JSON.stringify(tree)) throw new Error("Vault files changed during backup. Stop writers and retry.");
      verifySnapshot(content, files);
    } finally {
      try { if (locked) lock.exec("ROLLBACK;"); } finally { lock.close(); }
    }
    const manifest: BundleManifest = {
      format: "ai-brain-vault-bundle", version: 1, createdAt: new Date().toISOString(),
      directories: tree.directories, files,
    };
    syncDirectoryTree(content, tree.directories);
    // The final manifest is the commit marker. Incomplete crash remnants are not restorable.
    atomicWriteFileSync(path.join(target, MANIFEST), JSON.stringify(manifest) + "\n", { exclusive: true, mode: 0o600 });
    syncDirectory(target);
    syncDirectory(path.dirname(target));
    complete = true;
    return { path: target, fileCount: files.length, sizeBytes: files.reduce((total, file) => total + file.sizeBytes, 0) };
  } finally {
    if (!complete) fs.rmSync(target, { recursive: true, force: true });
  }
}

function readManifest(bundle: string): BundleManifest {
  const source = path.join(bundle, MANIFEST);
  const st = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!st?.isFile() || st.isSymbolicLink()) throw new Error("Missing complete vault backup manifest.");
  const obj = JSON.parse(fs.readFileSync(source, "utf8")) as Partial<BundleManifest>;
  if (obj?.format !== "ai-brain-vault-bundle" || obj.version !== 1 || !Array.isArray(obj.directories) || !Array.isArray(obj.files)) {
    throw new Error("Unsupported or invalid vault backup manifest.");
  }
  const dirs = new Set<string>();
  for (const rel of obj.directories) {
    if (!validRelativePath(rel) || dirs.has(rel) || (rel.includes("/") && !dirs.has(path.posix.dirname(rel)))) {
      throw new Error("Invalid or duplicate bundle directory path.");
    }
    dirs.add(rel);
  }
  const files = new Set<string>();
  for (const file of obj.files) {
    if (!file || !validRelativePath(file.path) || files.has(file.path) || dirs.has(file.path) ||
      (file.path.includes("/") && !dirs.has(path.posix.dirname(file.path))) ||
      !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 || !/^[0-9a-f]{64}$/.test(file.sha256) ||
      !Number.isFinite(file.mtimeMs)) {
      throw new Error("Invalid or duplicate bundle file entry.");
    }
    if (file.path === RESTORE_INCOMPLETE_MARKER || SIDECAR_SUFFIXES.slice(1).some((suffix) => file.path === DB_REL + suffix)) {
      throw new Error("Unsupported restore marker or SQLite sidecar in bundle.");
    }
    files.add(file.path);
  }
  if (!files.has(DB_REL)) throw new Error("Missing bundled SQLite database.");
  return obj as BundleManifest;
}

/** Verify the complete bundle while copying it into a fresh vault. Never replace a live vault. */
export async function restoreVaultBundle(bundleDir: string, destination: string): Promise<{ path: string; fileCount: number; sizeBytes: number }> {
  const bundle = fs.realpathSync(bundleDir);
  const manifest = readManifest(bundle);
  const content = path.join(bundle, "vault");
  if (!fs.lstatSync(content, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Missing bundled vault directory.");
  const actual = walkTree(content);
  const equalSets = (lhs: string[], rhs: string[]) => JSON.stringify([...lhs].sort()) === JSON.stringify([...rhs].sort());
  if (!equalSets(actual.directories, manifest.directories) || !equalSets(actual.files, manifest.files.map((file) => file.path))) {
    throw new Error("Vault backup files do not match the manifest.");
  }
  const target = reserveDestination(bundle, destination, true);
  const marker = path.join(target, RESTORE_INCOMPLETE_MARKER);
  let complete = false;
  try {
    atomicWriteFileSync(marker, "Incomplete restore. Do not initialize this vault.\n", { exclusive: true, mode: 0o600 });
    syncDirectory(target);
    syncDirectory(path.dirname(target));
    createDirectories(target, manifest.directories);
    for (const file of manifest.files) {
      const actual = streamFile(safePath(content, file.path), file.path, safePath(target, file.path));
      if (actual.sizeBytes !== file.sizeBytes || actual.sha256 !== file.sha256) throw new Error(`Backup checksum mismatch: ${file.path}`);
      const restored = safePath(target, file.path);
      fs.utimesSync(restored, new Date(file.mtimeMs), new Date(file.mtimeMs));
      syncFile(restored);
    }
    verifySnapshot(target, manifest.files);
    syncDirectoryTree(target, manifest.directories);
    fs.unlinkSync(marker);
    syncDirectory(target);
    fs.unlinkSync(restoreReservationPath(target));
    syncDirectory(path.dirname(target));
    complete = true;
    return { path: target, fileCount: manifest.files.length, sizeBytes: manifest.files.reduce((total, file) => total + file.sizeBytes, 0) };
  } finally {
    if (!complete) {
      fs.rmSync(target, { recursive: true, force: true });
      fs.rmSync(restoreReservationPath(target), { force: true });
      syncDirectory(path.dirname(target));
    }
  }
}
