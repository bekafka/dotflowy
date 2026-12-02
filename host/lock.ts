/**
 * One process per data directory.
 *
 * The Durable Object shim serializes writes with an in-process mutex and
 * protects the rest with `BEGIN IMMEDIATE`, but the app's seq assignment is a
 * read-modify-write (`currentSeq()` then `setSeq()`). Two processes sharing
 * `data/dos` would interleave those and could hand the same seq to two batches.
 * Until writes move behind a real cross-process lock (P4), refuse to start a
 * second process on the same data directory.
 */

import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function acquireDataDirLock(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "host.lock");

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => {
        try {
          if (readFileSync(file, "utf8").trim() === String(process.pid)) {
            unlinkSync(file);
          }
        } catch {
          // already gone
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const holder = Number(readFileSync(file, "utf8").trim());
      if (Number.isFinite(holder) && holder > 0 && pidAlive(holder)) {
        throw new Error(
          `selfhost: ${dataDir} is already in use by pid ${holder} ` +
            `(lock file ${file}). Stop that process first.`,
        );
      }
      unlinkSync(file); // stale lock from a crashed run
    }
  }
  throw new Error(`selfhost: could not acquire ${file}`);
}
