/**
 * Does the file-backed R2 stand-in answer the calls the DO now makes?
 * `bun tools/backup-shim-probe.ts` — no server needed.
 *
 * The account-deletion path (worker/auth.ts → DO wipe → backup.ts
 * deleteOutlineBackups) deletes a whole page at once (`delete(string[])`) and
 * pages through `list({prefix, cursor})`; the daily sweep goes through `put`.
 * worker/backup.test.ts checks that logic against a fake bucket, which proves
 * nothing about host/r2-bucket.ts — this runs the real one. The DO-side
 * binding (the namespace env getting this same instance) is proven by the
 * running server instead: its sweep writes `data/backups/backups/<do>/…`.
 */

import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { R2BucketShim } from "../host/r2-bucket";
import { deleteOutlineBackups } from "../worker/backup";

const root = join(mkdtempSync(join(tmpdir(), "shim-")), "backups");
const bucket = new R2BucketShim(root);
const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: string): void => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail}`);
};
const exists = (file: string): boolean => statSync(file, { throwIfNoEntry: false }) !== undefined;

const put = await bucket.put("backups/u1/2026-12-06.json", "{}", {
  httpMetadata: { contentType: "application/json" },
});
check("put returns key and size", put.size === 2 && put.key.endsWith(".json"), `${put.key} ${put.size}B`);
const file = join(root, "backups", "u1", "2026-12-06.json");
check("put lands at backups/<do>/<date>.json under the bucket root", exists(file), file.replace(root, "<root>"));

await bucket.delete(["backups/u1/2026-12-06.json", "backups/u1/2026-12-05.json"]);
check(
  "delete(string[]) removes the existing key and tolerates the missing one",
  !exists(file),
  "array delete did not throw and the file is gone",
);

// The real call the wipe path makes, against the real shim: three snapshots,
// one list page (the shim never truncates), one array delete.
for (const key of ["2026-12-04.json", "2026-12-05.json", "2026-12-06.json"])
  await bucket.put(`backups/u2/${key}`, "{}");
const u2dir = join(root, "backups", "u2");
const page = await bucket.list({ prefix: "backups/u2/" });
check(
  "list returns the prefixed page",
  page.objects.length === 3 && !page.truncated,
  `${page.objects.length} objects, truncated=${page.truncated}`,
);
const listed = await bucket.get("backups/u2/2026-12-05.json");
check(
  "get round-trips a key",
  (await listed?.json<{ version?: number }>()) !== undefined,
  "json() parsed the stored body",
);
await deleteOutlineBackups(bucket, "u2");
check(
  "deleteOutlineBackups empties the prefix",
  readdirSync(u2dir).length === 0,
  `u2/ has ${readdirSync(u2dir).length} files left`,
);
await bucket.put("backups/u3/2026-12-06.json", "{}");
check(
  "a neighbour's snapshots survive the purge",
  exists(join(root, "backups", "u3", "2026-12-06.json")),
  "u3/2026-12-06.json intact",
);

// A key that tries to escape the bucket root must not reach the filesystem.
mkdirSync(join(root, "..", "secret"), { recursive: true });
writeFileSync(join(root, "..", "secret", "keep.txt"), "do not delete");
await bucket.delete("../../secret/keep.txt");
check(
  "path traversal in a key cannot delete outside the bucket",
  exists(join(root, "..", "secret", "keep.txt")),
  "secret/keep.txt survived",
);

const failed = results.filter((r) => !r.ok);
console.log(
  failed.length === 0
    ? `\nSHIM: ALL PASS (${results.length} checks)`
    : `\nSHIM: ${failed.length} FAILED of ${results.length}`,
);
process.exit(failed.length === 0 ? 0 : 1);
