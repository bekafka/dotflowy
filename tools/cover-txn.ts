/**
 * Transaction coverage driver for P2.
 *
 * Every `ctx.storage.transactionSync` call site in `worker/outline-do.ts` must
 * be exercised by a real write, not just by a unit test with a fake store. Two
 * of the twelve are unreachable over HTTP (`applyBatch` is MCP-only,
 * `restoreSnapshot` is the admin backup path), so this script constructs the
 * same env the server builds, takes the DO stub, and drives real data through
 * every entry point. Run it with HOST_TRACE_TRANSACTIONS=1 and count the
 * distinct `[txn] first transactionSync at ...` lines it prints.
 *
 *   HOST_TRACE_TRANSACTIONS=1 bun tools/cover-txn.ts
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { loadConfig } from "../host/config";
import { createEnv, installDevGlobals } from "../host/env";
import { runMigrations } from "../host/migrate";
import type { Node } from "../worker/wire";

const root = process.env.DOTFLOWY_ROOT ?? process.cwd();
const dataDir = process.env.COVER_DIR ?? join(root, "data", "cover-txn");

rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const config = { ...loadConfig(root), dataDir, port: 0 };
installDevGlobals();

const { env, database } = createEnv(config);
runMigrations(database, join(root, "migrations"));
const applied = (
  database
    .prepare("SELECT count(*) AS n FROM _selfhost_migrations")
    .get() as { n: number }
).n;
console.log(`migrations applied: ${applied}`);

const namespaces = env as unknown as {
  USER_OUTLINE: { idFromName(name: string): unknown; get(id: unknown): any };
};
const namespace = namespaces.USER_OUTLINE;
const stub = namespace.get(namespace.idFromName("cover-txn-user"));

const createdAt = 1_760_000_000_000;
const node = (id: string, text: string, extra: Partial<Node> = {}): Node => ({
  id,
  parentId: null,
  prevSiblingId: null,
  text,
  isTask: false,
  completed: false,
  collapsed: false,
  bookmarkedAt: null,
  locked: false,
  mirrorOf: null,
  createdAt,
  updatedAt: createdAt,
  origin: null,
  kind: null,
  ...extra,
});

const results: Array<[string, unknown]> = [];
const step = async (site: string, run: () => unknown): Promise<void> => {
  try {
    results.push([site, await run()]);
  } catch (error) {
    results.push([site, `ERROR ${(error as Error).message}`]);
    process.exitCode = 1;
  }
};

// 1. Construction runs migrate() (site :329).
await step("migrate", () => stub.getNodes());

// 2. seed() -> upsertNodes() (site :425).
await step("upsertNodes via seed", () =>
  stub.seed({ nodes: [node("seed-1", "seeded")], kv: [] }),
);

// 3. legacy POST /api/nodes path (site :551).
await step("upsertNodesGated", () =>
  stub.upsertNodesGated([node("legacy-1", "legacy upsert")], null, "cover", true),
);

// 4. POST /api/nodes with ops (site :497).
await step("applyBatchGated", () =>
  stub.applyBatchGated(
    [{ op: "insert", value: node("batch-1", "batch insert") }],
    null,
    "cover",
    undefined,
    true,
    true,
  ),
);

// 5. MCP tool write path (site :606).
await step("applyBatch", () =>
  stub.applyBatch([
    { op: "update", value: node("batch-1", "batch update") },
  ]),
);

// 6. POST /api/daily/week-start (site :674).
await step("migrateWeekStart", () => stub.migrateWeekStart("monday", null));

// 7. POST /api/capture (site :785).
await step("captureDaily", () =>
  stub.captureDaily(
    {
      attemptId: "cover-attempt-1",
      date: "2026-12-02",
      text: "captured text",
      fingerprint: "cover-fingerprint-1",
    },
    null,
  ),
);

// 8. capture enrichment (site :929).
await step("upgradeCaptureText", () =>
  stub.upgradeCaptureText("cover-attempt-1", "captured text", "captured text v2"),
);

// 9. link unfurl metadata (site :954).
await step("upgradeLinkText", () =>
  stub.upgradeLinkText("batch-1", "batch update", "batch update with title"),
);

// 10. POST /api/nodes patch (site :980).
await step("patchNodes", () =>
  stub.patchNodes([{ id: "legacy-1", changes: { text: "patched" } }], "cover"),
);

// 11. DELETE /api/nodes (site :1034).
await step("deleteNodes", () => stub.deleteNodes(["seed-1"], "cover"));

// 12. POST /api/admin/restore-snapshot (site :1552).
const snapshot = await step("exportSnapshot", () => stub.exportSnapshot());
const exported = results.at(-1)?.[1] as { nodes: Node[]; kv: unknown[] };
void snapshot;
await step("restoreSnapshot", () =>
  stub.restoreSnapshot({ nodes: exported.nodes, kv: exported.kv }),
);

for (const [site, result] of results) {
  const rendered =
    typeof result === "object" && result !== null
      ? JSON.stringify(result).slice(0, 160)
      : String(result);
  console.log(`[cover] ${site}: ${rendered}`);
}

const nodes = await stub.getNodes();
console.log(`[cover] nodes after run: ${nodes.length}`);
