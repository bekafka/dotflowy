/**
 * The 30-day backup window, which on Cloudflare comes from the R2 bucket's
 * lifecycle rule (docs/runbooks/offsite-backup-r2.md). A Bun host has no
 * lifecycle API, so the same window is enforced here instead: the daily sweep
 * (host/scheduler.ts) calls this right after `scheduled()` finishes. Without
 * it, `data/backups/backups/<doName>/` grows one JSON snapshot per user per
 * day forever — the retention the upstream code documents but cannot apply
 * on this runtime.
 *
 * The decision is made from the date in the key, never the file mtime: a
 * restored or rsynced tree carries whatever mtime the copy produced, and a
 * backup from three months ago would then look fresh.
 */

import { readdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** Cloudflare's lifecycle rule deletes at 30 days; keep the two the same. */
export const BACKUP_RETENTION_DAYS = 30;

const DAY_MS = 86_400_000;

/** UTC calendar date, the same shape `utcDateKey` writes into the key. */
export function utcDateKey(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** The oldest date still retained; anything strictly before it is expired. */
export function retentionCutoff(now: number, keepDays = BACKUP_RETENTION_DAYS): string {
  return utcDateKey(now - keepDays * DAY_MS);
}

/** A key's date, or undefined when it is not the shape we write. */
export function backupDate(key: string): string | undefined {
  const match = /(\d{4}-\d{2}-\d{2})\.json$/.exec(key);
  return match?.[1];
}

export interface RetentionResult {
  deleted: number;
  kept: number;
  /** Files whose name we do not recognise — left alone, counted for the log. */
  skipped: number;
  cutoff: string;
}

/**
 * Delete dated snapshots older than `keepDays` under `<dataDir>/backups`.
 * `dataDir` is the host data directory, so the bucket root is
 * `<dataDir>/backups` and keys are `backups/<doName>/<YYYY-MM-DD>.json`
 * (worker/backup.ts backupPrefix), landing at
 * `<dataDir>/backups/backups/<doName>/`.
 */
export async function purgeExpiredBackups(
  dataDir: string,
  now: number,
  keepDays = BACKUP_RETENTION_DAYS,
): Promise<RetentionResult> {
  const root = join(dataDir, "backups");
  const cutoff = retentionCutoff(now, keepDays);
  const result: RetentionResult = { deleted: 0, kept: 0, skipped: 0, cutoff };

  const files: string[] = [];
  const dirs: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs.push(full);
        walk(full);
      } else files.push(full);
    }
  };
  if (!statSync(root, { throwIfNoEntry: false })) return result;
  walk(root);

  for (const file of files) {
    const date = backupDate(relative(root, file).split(sep).join("/"));
    if (!date) {
      result.skipped += 1;
      continue;
    }
    if (date >= cutoff) {
      result.kept += 1;
      continue;
    }
    try {
      unlinkSync(file);
      result.deleted += 1;
    } catch (err) {
      console.error(`[backup-retention] failed to delete ${file}:`, err);
      result.kept += 1;
    }
  }

  // A user who deleted their account leaves an empty directory behind (R2 has
  // no directories, so the upstream purge never had to care). Drop every empty
  // one, deepest first, so `ls data/backups/backups/` stays a list of people
  // who still exist.
  for (const dir of dirs.sort((a, b) => b.length - a.length)) {
    try {
      if (readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {
      // already gone, or not ours to remove — either way, nothing to report
    }
  }

  return result;
}
