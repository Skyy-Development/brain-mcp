import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function sha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export function toPosixRelPath(vaultRoot: string, absPath: string): string {
  const rel = path.relative(path.resolve(vaultRoot), path.resolve(absPath));
  return rel.split(path.sep).join("/");
}

function sleepSync(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

/**
 * Atomic file write (write .tmp -> fsync -> rename) with Windows EPERM/EBUSY
 * retry backoff so concurrent readers/antivirus never cause partial reads.
 */
export function atomicWriteFileSync(
  targetPath: string,
  content: string,
  options?: { exclusive?: boolean; mode?: number },
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  const suffix = `${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const tmpPath = `${targetPath}.${suffix}`;

  let fd: number | null = null;
  let created = false;
  try {
    fd = fs.openSync(tmpPath, "wx", options?.mode ?? 0o644);
    created = true;
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    const maxRetries = 6;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        // Publish new notes without clobbering a file created by an external editor.
        if (options?.exclusive) fs.linkSync(tmpPath, targetPath);
        else fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < maxRetries - 1) {
          sleepSync(15 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    if (created && fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
  }
}
