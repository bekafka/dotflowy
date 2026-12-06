# Self-host P1 — what works, what is deliberately missing

P1 proves the B-plan is viable: the Worker's own code runs unmodified on Bun,
with `wrangler`/`workerd`/miniflare out of the picture. It is **not** a
production runtime yet — the limits below are the map for P2–P4.

## Layout

```
host/            shims + entrypoint (Bun only, never imported by worker/)
  cf-workers.ts  drop-in for `cloudflare:workers` (DurableObject, DOState, DOId)
  d1.ts          D1Database on bun:sqlite
  durable.ts     DurableObjectNamespace + per-DO sqlite file + serialized mailbox
  assets.ts      ASSETS fetcher over dist/client
  env.ts         bindings object (DB / ASSETS / DO namespaces / BACKUPS / limits)
  config.ts      .env.local -> config (no wrangler.jsonc inheritance, by design)
  migrate.ts     migrations/*.sql -> data/app.db
  main.ts        Bun.serve -> worker.fetch
  build.ts       bun build + `cloudflare:workers` rewrite plugin
build/server.js  the bundle main.ts runs
data/app.db      D1 stand-in (users, sessions, plans, invites, …)
data/dos/<Class>/<id>.db   one sqlite file per Durable Object
```

## Verified on a fresh data directory (devtest, bun 1.4.4)

| Check | Result |
|---|---|
| `GET /api/auth-config` | 200 `{"signupOpen":false,"turnstileSiteKey":null}` |
| `POST /api/auth/sign-up/email` with invite code | 200, user row written through the D1 shim |
| `POST /api/auth/sign-in/email` | 200 + session cookie (24 migrations applied) |
| `GET /api/nodes` | 200 `[]` (DO constructed, all DO migrations applied) |
| `POST /api/nodes` insert / delete ops | 200 `{"seq":1}` / `{"seq":2}` |
| `GET /api/nodes` after write / delete | node round-trips, then `[]` |
| Node survives a server restart | yes, same DO file, seq continues |
| `GET /` and `/assets/*.js` | 200, `text/html` / `text/javascript`, immutable cache header on hashed assets |
| better-auth path | Kysely + D1 dialect only; `createSession`/`db` absent from the shim, no `node:sqlite` in the log |

Historical note: that run used the invite-code gate (pre-v3.19.4). Invite codes
were retired upstream in v3.19.4 (S6); a fresh data directory now reports
`{"signupOpen":true}` only when `SIGNUP_OPEN=true` is set, and
`POST /api/auth/sign-up/email` no longer takes `inviteCode`.

## Deliberate gaps (each one is a P2–P4 work item)

1. **Single process, in-memory namespace map.** No cross-process naming, no
   eviction, no idle hibernation. Restarting the process re-opens every DO
   lazily on next request.
2. **WebSockets without hibernation.** `ctx.acceptWebSocket()` works and
   `/api/sync` streams live changes, but the socket registry is an in-memory
   `Set`, so restarting the process drops live sockets (clients reconnect and
   resume from their `since` cursor) and an idle socket costs one small object
   instead of costing nothing. Attachments are kept in memory, not in SQLite.
3. **No alarms; `scheduled()` runs on a host timer.** `host/scheduler.ts` calls the
   Worker's `scheduled()` daily at 09:00 UTC (the app's only cron) and on
   `SIGUSR2`, which is what writes backups. DO `alarm()` is still never
   scheduled — harmless today, because no `setAlarm` exists in `worker/`.
4. **No point-in-time restore.** `storage.getCurrentBookmark()` and
   `getBookmarkForTime()` throw (as they do in Cloudflare's local dev runtime,
   which has no page history either). The admin PITR route therefore reports it
   as unavailable; snapshot replace (`restoreSnapshot`) is unaffected and
   reporting `previousBookmark: null`.
5. **Rate limits are fixed windows, not Cloudflare's token buckets.** Fine for
   one user, wrong under bursty multi-user load.
6. **`caches.default` is a no-op** (`match` → undefined). Unfurl caching is
   lost, so every link preview refetches.
7. **R2 shim is file-backed** (`put/get/head/delete/list` under
   `data/backups/`, keys map 1:1 to paths; no ranged reads, no multipart;
   `delete` takes one key or a page of keys, `list` ignores `cursor` and never
   truncates — fine at one user per directory). Enough for `worker/backup.ts`
   (`backups/<doName>/<date>.json`, plain JSON). The 30-day window those docs
   attribute to an R2 lifecycle rule is enforced by `host/backup-retention.ts`
   on the daily tick plus once at boot.
8. **D1 has no `createSession`/`withSession`** — D1's transaction API is
   intentionally missing. Code that needs an interactive transaction must use
   `batch()`; better-auth's node:sqlite branch is never taken.
9. **Statement classification is a leading-keyword heuristic** (`select|pragma|
   with|values|explain` → returns rows, everything else → `exec`). A future
   query that returns rows but starts with something else (e.g. `INSERT …
   RETURNING`) needs the heuristic extended.
10. **`waitUntil` is fire-and-forget** and not flushed on shutdown; shutdown
    can drop a pending email/telemetry task.
11. **TLS is built in when certs are present.** `TLS_CERT`/`TLS_KEY` pointing at
    two existing *files* serves HTTPS directly (no caddy); otherwise the server
    speaks plain HTTP and expects a proxy in front.
12. **`.env.local` replaces `wrangler.jsonc` vars** — including the author's
    `SENTRY_DSN`, `TURNSTILE_SITE_KEY`, `ADMIN_USER_IDS` and `SIGNUP_OPEN`.
    Nothing is inherited on purpose.

## Reproducing the probe

```sh
bun host/build.ts
bun --env-file=.env.local build/server.js
bash tools/probe-p1.sh   # signup -> verify -> signin -> nodes CRUD
```
