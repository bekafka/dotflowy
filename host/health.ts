/**
 * `/health` — the one thing `wrangler tail` and the Cloudflare dashboard used
 * to give us: is the process alive, how big is it, how much data is there, and
 * when did the last backup land.
 *
 * Read-only by construction: every query opens its own statement and the DO
 * files are opened `readonly`, so hitting this page can never take a write lock
 * away from a real request. Everything is cached for a few seconds because a
 * browser tab left open on /health would otherwise query every DO every tick.
 */

import { Database } from "bun:sqlite";
import { readdirSync, readFileSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";

import { liveSocketCount } from "./durable";

export interface HealthOptions {
  root: string;
  dataDir: string;
  port: number;
  tls: boolean;
  /** The app database the process already holds open (bun:sqlite). */
  database: Database;
  nextRunAt?: () => number | undefined;
  lastRunAt?: () => number | null;
}

interface DoStats {
  name: string;
  nodes: number;
  changes: number;
  seq: number;
  bytes: number;
}

interface Snapshot {
  at: number;
  version: string;
  app: { users: number; sessions: number; accounts: number };
  objects: DoStats[];
  backups: { count: number; latest: string | null; bytes: number };
  db: { appBytes: number; dosBytes: number; walBytes: number };
  disk: { totalBytes: number; freeBytes: number };
  checks: { name: string; ok: boolean; detail: string }[];
}

interface HealthPayload {
  status: "ok" | "warn";
  checkedAt: string;
  version: string;
  uptimeSec: number;
  process: { pid: number; rssBytes: number; heapUsedBytes: number; bun: string };
  app: { users: number; sessions: number; accounts: number; nodes: number; changes: number; seq: number };
  objects: DoStats[];
  backups: { count: number; latest: string | null; bytes: number };
  storage: { dir: string; appBytes: number; dosBytes: number; walBytes: number };
  disk: { totalBytes: number; freeBytes: number };
  websockets: { connections: number };
  cron: { nextRunAt: string | null; lastRunAt: string | null };
  server: { port: number; tls: boolean };
  checks: { name: string; ok: boolean; detail: string }[];
}

const CACHE_MS = 15_000;
const STALE_BACKUP_MS = 48 * 3_600_000;
const MIN_FREE_BYTES = 1024 * 1024 * 1024;

function dirBytes(dir: string): number {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    try {
      total += entry.isDirectory() ? dirBytes(path) : statSync(path).size;
    } catch {
      // vanished mid-walk (backup write); ignore this entry
    }
  }
  return total;
}

function packageVersion(root: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

/** One DO file, opened read-only and closed again. Cheap at this scale
 *  (a few hundred KB of SQLite), and it can never block the writer. */
function doStats(file: string, name: string): DoStats {
  const bytes = statSync(file).size;
  const db = new Database(file, { readonly: true });
  try {
    const one = (sql: string): number => {
      try {
        const row = db.query(sql).get() as { n: number | null } | null;
        return Number(row?.n ?? 0);
      } catch {
        return 0; // table not created yet (fresh object)
      }
    };
    return {
      name,
      nodes: one('SELECT COUNT(*) AS n FROM "nodes"'),
      changes: one('SELECT COUNT(*) AS n FROM "changelog"'),
      seq: one('SELECT COALESCE(MAX("seq"), 0) AS n FROM "changelog"'),
      bytes,
    };
  } finally {
    db.close();
  }
}

export function createHealth(options: HealthOptions) {
  const version = packageVersion(options.root);
  const dosDir = join(options.dataDir, "dos");
  const backupsDir = join(options.dataDir, "backups");
  let cached: Snapshot | undefined;

  function collect(): Snapshot {
    const checks: Snapshot["checks"] = [];
    const db = options.database;
    const count = (sql: string): number => {
      try {
        const row = db.query(sql).get() as { n: number } | null;
        return Number(row?.n ?? 0);
      } catch {
        return 0;
      }
    };

    const app = {
      users: count('SELECT COUNT(*) AS n FROM "user"'),
      sessions: count('SELECT COUNT(*) AS n FROM "session"'),
      accounts: count('SELECT COUNT(*) AS n FROM "account"'),
    };
    checks.push({
      name: "database",
      ok: app.users >= 0,
      detail: `${app.users} users / ${app.sessions} sessions`,
    });

    const objects: DoStats[] = [];
    try {
      for (const entry of readdirSync(dosDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const file of readdirSync(join(dosDir, entry.name))) {
          if (!file.endsWith(".db")) continue;
          try {
            objects.push(doStats(join(dosDir, entry.name, file), file.slice(0, -3)));
          } catch {
            // locked or mid-migration; the next refresh will pick it up
          }
        }
      }
    } catch {
      // no objects yet
    }

    let latest: string | null = null;
    let backupFiles = 0;
    let backupBytes = 0;
    try {
      // Walk the whole tree: the R2 shim stores keys verbatim, and a key is
      // `backups/<doName>/<date>.json`, so files land two directories down
      // (`data/backups/backups/<doName>/<date>.json`).
      const entries = readdirSync(backupsDir, { recursive: true }) as string[];
      for (const rel of entries) {
        if (typeof rel !== "string" || !rel.endsWith(".json")) continue;
        backupFiles += 1;
        backupBytes += statSync(join(backupsDir, rel)).size;
        const date = rel.slice(rel.lastIndexOf("/") + 1, -5);
        if (latest === null || date > latest) latest = date;
      }
    } catch {
      // no backups yet
    }

    const backupAge = latest === null ? null : Date.now() - Date.parse(`${latest}T00:00:00Z`);
    checks.push({
      name: "backup",
      // A fresh install has nothing to back up; only call it stale once there
      // is a user who expects their data to be recoverable.
      ok: app.users === 0 || (backupAge !== null && backupAge < STALE_BACKUP_MS),
      detail:
        latest === null
          ? "none yet"
          : `${latest} (${Math.floor((backupAge ?? 0) / 3_600_000)}h ago)`,
    });

    let disk = { totalBytes: 0, freeBytes: 0 };
    try {
      const fs = statfsSync(options.dataDir);
      disk = {
        totalBytes: fs.blocks * fs.bsize,
        freeBytes: fs.bavail * fs.bsize,
      };
    } catch {
      // statfs unavailable; leave zeros
    }
    checks.push({
      name: "disk",
      ok: disk.totalBytes === 0 || disk.freeBytes > MIN_FREE_BYTES,
      detail:
        disk.totalBytes === 0
          ? "unknown"
          : `${(disk.freeBytes / 1e9).toFixed(1)} GB free of ${(disk.totalBytes / 1e9).toFixed(0)} GB`,
    });

    const walPath = join(options.dataDir, "app.db-wal");
    let walBytes = 0;
    let appBytes = 0;
    try {
      appBytes = statSync(join(options.dataDir, "app.db")).size;
      walBytes = statSync(walPath).size;
    } catch {
      // checkpointed or not created yet
    }

    return {
      at: Date.now(),
      version,
      app,
      objects,
      backups: { count: backupFiles, latest, bytes: backupBytes },
      db: { appBytes, dosBytes: dirBytes(dosDir), walBytes },
      disk,
      checks,
    };
  }

  function snapshot(): Snapshot {
    if (!cached || Date.now() - cached.at > CACHE_MS) cached = collect();
    return cached;
  }

  function payload(): HealthPayload {
    const snap = snapshot();
    const memory = process.memoryUsage();
    const nextRun = options.nextRunAt?.();
    const lastRun = options.lastRunAt?.() ?? null;
    const nodes = snap.objects.reduce((sum, o) => sum + o.nodes, 0);
    const changes = snap.objects.reduce((sum, o) => sum + o.changes, 0);
    const seq = snap.objects.reduce((max, o) => Math.max(max, o.seq), 0);
    return {
      status: snap.checks.every((c) => c.ok) ? "ok" : "warn",
      checkedAt: new Date(snap.at).toISOString(),
      version: snap.version,
      uptimeSec: Math.round(process.uptime()),
      process: {
        pid: process.pid,
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        bun: Bun.version,
      },
      app: { ...snap.app, nodes, changes, seq },
      objects: snap.objects,
      backups: snap.backups,
      storage: { dir: options.dataDir, ...snap.db },
      disk: snap.disk,
      websockets: { connections: liveSocketCount() },
      cron: {
        nextRunAt: nextRun === undefined || nextRun === null ? null : new Date(nextRun).toISOString(),
        lastRunAt: lastRun === null ? null : new Date(lastRun).toISOString(),
      },
      server: { port: options.port, tls: options.tls },
      checks: snap.checks,
    };
  }

  function authorized(request: Request, url: URL): boolean {
    const token = process.env.HEALTH_TOKEN;
    if (!token) return true;
    return (
      url.searchParams.get("token") === token ||
      request.headers.get("x-health-token") === token
    );
  }

  return {
    /** Returns a response for /health and /health.json, or null to let the
     *  Worker route the request. */
    route(request: Request, url: URL): Response | null {
      const json = url.pathname === "/health.json";
      if (url.pathname !== "/health" && !json) return null;
      if (!authorized(request, url)) return new Response("Not found", { status: 404 });

      const data = payload();
      // Default stays 200 even when a check fails: a health endpoint that flips
      // to 503 makes systemd/`Restart=always` or an uptime prober kill a service
      // that is still serving fine (a stale backup is not a reason to restart).
      // `?strict=1` is there for probers that want the HTTP signal.
      const status = url.searchParams.get("strict") === "1" && data.status !== "ok" ? 503 : 200;
      if (json || (request.headers.get("accept") ?? "").includes("application/json")) {
        return new Response(JSON.stringify(data, null, 2), {
          status,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return new Response(renderPage(data), {
        status,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    },
  };
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function esc(value: unknown): string {
  return String(value).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

function renderPage(data: HealthPayload): string {
  const ok = data.status === "ok";
  const rows: [string, string][] = [
    ["版本", data.version],
    ["运行时长", `${Math.floor(data.uptimeSec / 3600)}h ${Math.floor((data.uptimeSec % 3600) / 60)}m`],
    ["进程", `PID ${data.process.pid} · RSS ${mb(data.process.rssBytes)} · 堆 ${mb(data.process.heapUsedBytes)}`],
    ["Bun", data.process.bun],
    ["监听", `:${data.server.port}${data.server.tls ? " · HTTPS" : ""}`],
    ["用户 / 会话", `${data.app.users} / ${data.app.sessions}`],
    ["节点 / 变更", `${data.app.nodes} / ${data.app.changes}（最新 seq ${data.app.seq}）`],
    ["WebSocket", `${data.websockets.connections} 条`],
    ["存储", `${data.storage.dir} · app ${mb(data.storage.appBytes)} · DO ${mb(data.storage.dosBytes)} · WAL ${mb(data.storage.walBytes)}`],
    ["磁盘", `${(data.disk.freeBytes / 1e9).toFixed(1)} GB 可用 / ${(data.disk.totalBytes / 1e9).toFixed(0)} GB`],
    ["备份", `${data.backups.count} 个 · 最新 ${data.backups.latest ?? "无"} · ${mb(data.backups.bytes)}`],
    ["定时任务", `下次 ${data.cron.nextRunAt ?? "未启用"} · 上次 ${data.cron.lastRunAt ?? "无"}`],
    ["采集时间", data.checkedAt],
  ];

  const checks = data.checks
    .map(
      (c) =>
        `<li class="${c.ok ? "ok" : "bad"}"><b>${esc(c.name)}</b> ${esc(c.detail)}</li>`,
    )
    .join("");

  const objects = data.objects.length
    ? data.objects
        .map(
          (o) =>
            `<tr><td>${esc(o.name)}</td><td>${o.nodes}</td><td>${o.changes}</td><td>${o.seq}</td><td>${mb(o.bytes)}</td></tr>`,
        )
        .join("")
    : `<tr><td colspan="5" class="muted">还没有任何数据</td></tr>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="15">
<title>Dotflowy · 运行状态</title>
<style>
  :root { color-scheme: dark }
  body { margin:0; padding:32px; background:#101014; color:#e7e7ea;
         font:14px/1.6 ui-sans-serif,system-ui,"Noto Sans CJK SC",sans-serif }
  .wrap { max-width:760px; margin:0 auto }
  h1 { font-size:18px; margin:0 0 4px; font-weight:600 }
  .badge { display:inline-block; padding:2px 10px; border-radius:999px; font-size:12px;
           background:#1c3b2a; color:#7ee2a8; vertical-align:2px }
  .badge.bad { background:#3b1c1c; color:#f0a0a0 }
  .sub { color:#8b8b95; font-size:12px; margin-bottom:24px }
  table { width:100%; border-collapse:collapse }
  td { padding:8px 0; border-bottom:1px solid #23232a; vertical-align:top }
  td:first-child { color:#8b8b95; width:120px; white-space:nowrap }
  h2 { font-size:13px; color:#8b8b95; font-weight:600; margin:28px 0 8px;
       text-transform:uppercase; letter-spacing:.06em }
  ul.checks { list-style:none; padding:0; margin:0 }
  ul.checks li { padding:6px 0 6px 18px; position:relative; border-bottom:1px solid #23232a }
  ul.checks li::before { content:"●"; position:absolute; left:0; color:#7ee2a8 }
  ul.checks li.bad::before { color:#f0a0a0 }
  .num td:not(:first-child) { font-variant-numeric:tabular-nums }
  .muted { color:#6d6d78 }
</style>
</head>
<body>
<div class="wrap">
  <h1>Dotflowy 自托管实例 <span class="badge${ok ? "" : " bad"}">${ok ? "正常" : "注意"}</span></h1>
  <div class="sub">每 15 秒自动刷新 · <a href="/health.json" style="color:#7ea6e2">JSON</a></div>
  <table class="num">${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>

  <h2>检查项</h2>
  <ul class="checks">${checks}</ul>

  <h2>数据对象（Durable Objects）</h2>
  <table class="num">
    <tr><td>名称</td><td>节点</td><td>变更</td><td>seq</td><td>文件</td></tr>
    ${objects}
  </table>
</div>
</body>
</html>`;
}
