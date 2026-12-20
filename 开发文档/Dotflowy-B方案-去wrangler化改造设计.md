# Dotflowy 去 wrangler 化改造设计（B 方案）

> 版本：v1 · 2026-12-02
> 上游基线：`cameronapak/dotflowy` @ `0963fc8`（`chore(release): v3.18.1`）
> 本文用途：**给一个完全没有上下文的会话/开发者，照着就能开工**。所有标【实测】的结论都在本机（fnOS，arm64）或 devtest（x86_64）上验过；标【推断】【待验】的必须自己复核。
> 前置文档：`Dotflowy交接文档-部署到飞牛OS.md`（v2，记录了"用 wrangler 跑通"的完整过程与坑）

---

## 0. 一页速览

**问题**：现有部署用 `wrangler dev` 托管 Cloudflare Workers，实测常驻内存 **451.6 MB RSS / 397.5 MB PSS**（workerd 占 281 MB，另有 1 个 node 主进程 + 2 个 esbuild 子进程），对 3.6 GB 内存的 fnOS 是灾难。且 `wrangler dev` 是开发服务器，不是给生产常驻设计的。

**方案**：fork 上游，**保留 100% 业务代码**，只在外面加一层「Cloudflare 平台原语的本地实现」（本文叫**垫片层**，`host/` 目录），用 **Bun 单进程**同时提供 HTTP、WebSocket、TLS、SQLite。

**收益**：

| 指标 | 现在 | B 方案目标 |
|---|---|---|
| 常驻进程数 | 7（2×workerd + 2×node + 2×esbuild + caddy） | **1** |
| 常驻内存（PSS） | 397.5 MB | **60-110 MB** |
| 安装体积 | 程序 209 MB（node_modules）+ caddy 44 MB | ~10 MB（单 JS + 静态资源） |
| 依赖 | node、npm、wrangler、workerd、esbuild、caddy | **只用 bun** |
| 冷启动 | ~15 s | 目标 < 2 s |

**工作量**：约 600-900 行垫片代码 + 打通调试，估 1-2 周（熟悉后可压缩）。

**最大未知（必须先验）**：better-auth 的 D1 适配分支（见 §6.5）。其余接口面已逐行数清，无猜测成分。

---

## 1. 目标与非目标

### 1.1 目标

1. 在 fnOS（arm64，3.6 GB 内存）上**单进程**稳定运行 Dotflowy，内存目标 ≤ 110 MB PSS。
2. **不改业务逻辑**。`worker/**`、`src/**` 的代码除 import 路径外不动，保证后续能跟上游。
3. 数据落在本地 SQLite 文件，重启不丢，可备份/可回滚。
4. 部署产物尽量小：单 JS bundle + 静态资源 + 一个 SQLite 目录，无 node_modules。
5. 提供 systemd 单元（或 fnOS 计划任务）做保活与开机自启。

### 1.2 非目标

- **不重写**同步引擎（`worker/outline-do.ts` 1577 行）。重写是 C 方案（Go/Rust），3 个月起，否决理由见 §3。
- **不做**多用户横向扩展。单机单进程，所有 DO 实例落在同一个进程内。
- **不追求**上游的全部能力。Stripe 订阅、邮件发送、Turnstile、Sentry 上报在自托管场景全部降级或关闭。
- **不兼容** Cloudflare 生产环境的部署形态（`wrangler deploy` 那条路直接放弃）。
- **不引入** ORM、不换前端框架。

---

## 2. 现状基线（可复现的事实）

### 2.1 版本与体量【实测】

- 仓库：`cameronapak/dotflowy`，`0963fc8 chore(release): v3.18.1`，License `O'Saasy`。
- `worker/` 下 70 个 `.ts` 文件，**非测试代码 14,565 行**，全平铺无子目录，**不使用 Hono**（裸 `fetch(request, env, ctx)`）。
- `worker/outline-do.ts` 1577 行（同步引擎核心），`worker/retained-shard.ts` 23 行。
- 测试文件 28 个（`worker/*.test.ts` 27 + `src/*.test.ts` 1），用 `bun test`；e2e 用 Playwright。
- 构建：`bun run build:cf` = `vite build` + `cp dist/client/_shell.html dist/client/index.html`。

### 2.2 平台原语用量【实测，非测试代码】

| 原语 | 用量 | 备注 |
|---|---|---|
| `env.DB`（D1） | 132 处引用 | `prepare` 149、`run` 137、`all` 47、`first` 29、`exec` 41、`batch` 6、`.meta.changes` 9、`.meta.last_row_id` 0 |
| `env.USER_OUTLINE`（DO） | 18 处调用 | 主 DO |
| `env.SHARD`（DO） | 2 处 | 23 行的小 DO，只做清场 |
| `ctx.storage.sql` | 22 处 | 只有 `sql.exec(...)` → 返回游标，`.toArray()` 19 次；**无 `.one()` / `.raw()` / `.prepare()`** |
| `ctx.storage.transactionSync` | 17 处 | 同步事务，含泛型返回值 |
| `ctx.blockConcurrencyWhile` | 4 处 | 构造函数启动期 + 恢复期 |
| `ctx.storage` 时点恢复 | 4 处 | `getCurrentBookmark` / `getBookmarkForTime` / `onNextSessionRestoreBookmark` / `ctx.abort()` |
| WebSocket | 3 个 handler + `getWebSockets()` 2 处 + `acceptWebSocket` 1 处 | 走 DO Hibernation API 形态 |
| `env.BACKUPS`（R2） | 3 处 | `list({prefix,cursor})` / `get(key)` / `put(key, body, opts)` |
| `env.UNFURL_LIMIT` 等（ratelimit） | 16 处 | 3 个限流器 |
| `waitUntil` | 24 处 | |
| `caches.default` | 2 处 | 只在 `worker/unfurl.ts`（链接预览缓存） |
| `scheduled()` | 1 处 | `worker/index.ts:1644`，每日 09:00 备份 |

### 2.3 打包产物的 import 全貌【实测，决定性证据】

对 `worker-dist/index.js`（5,528,000 字节）做 import 扫描，**整包只有三个外部符号来源**：

```js
import { randomBytes, scrypt } from "node:crypto";        // Bun/Node 原生提供
import { AsyncLocalStorage } from "node:async_hooks";      // Bun/Node 原生提供
import { DurableObject } from "cloudflare:workers";        // 仅 2 处，纯粹用来 extends
```

导出形状：

```js
export { ShardDO, UserOutlineDO, default /* Sentry.withSentry 包裹的 fetch/scheduled */ };
```

**没有** `cloudflare:sockets`、**没有** KV、**没有** `request.cf` 依赖面（仅个别字段）、**没有** D1 之外的存储。这正是 B 方案成立的根基：需要伪造的平台面极小。

### 2.4 内存实测（停机前快照）【实测】

`smaps_rollup` 取 PSS，7 个进程：

| 进程 | RSS | PSS | swap |
|---|---|---|---|
| workerd（真 worker） | 228.6 MB | 216.7 MB | 128 MB |
| workerd（wrangler 探针实例） | 75.9 MB | 64.4 MB | 71 MB |
| node（`wrangler-dist/cli.js`） | 68.3 MB | 52.8 MB | 284.6 MB |
| node（`.bin/wrangler` 入口） | 17.3 MB | 4.4 MB | 11.7 MB |
| esbuild ×2 | 36.4 MB | 34.1 MB | 3.3 MB |
| caddy | 25.1 MB | 25.1 MB | 0.5 MB |
| **合计** | **451.6 MB** | **397.5 MB** | **499.5 MB** |

宿主机：总 3666 MB / 已用 2297 MB / 可用 1368 MB；swap 1833 MB 已用 1423 MB。

### 2.5 当前部署现场已备份并清空

2026-12-02 按要求停服、备份、清理。备份位置：

```
/vol1/@team/我的项目/FnFactory/归档/dotflowy-20261202/
├─ dotflowy-runtime-20261202.tar.gz   3.9 MB（app/ + state/ + caddy/ + 日志，排除 node_modules 与 caddy 二进制）
├─ dotflowy-fpk-20261202.tar.gz       5.6 KB（弃用的 fpk 假壳源码）
├─ docs/Dotflowy交接文档-部署到飞牛OS.md
├─ RESTORE.md                          恢复步骤 + 三条硬约束
└─ SHA256SUMS
```

**回滚点**：任何时候想回到"用 wrangler 跑"的形态，照 `RESTORE.md` 20 分钟内可恢复。

上游源码仍在：`/vol1/@team/我的项目/FnFactory/源码/dotflowy`（`0963fc8`，无 `node_modules`，可直接作为 fork 的起点）。

---

## 3. 备选方案与否决理由

### A. 保留 workerd，只丢掉 `wrangler dev`

自己写一份 `workerd.capnp` 配置，直接 `workerd serve` 跑预打包产物。

- 省下：node 主进程 57 MB + esbuild 34 MB ≈ 91 MB
- 留下：workerd 仍要 216 MB+，总量仍在 **290-310 MB**
- 代价：capnp 配置手写易错、`--persist-to` 语义要自己接、版本升级要看 workerd 变更日志
- **结论**：省得不够多，维护成本却接近 B。作为 B 失败时的兜底。

### B. 宿主层改写（本文方案）

用 Bun/Node 实现平台原语，业务代码不动。

- 内存 60-110 MB，单进程，零编译依赖
- **结论**：采用。

### C. 用 Go/Rust 重写整个后端

- 内存可到 25-50 MB
- 但要重写 1577 行同步引擎（CRDT/操作日志/seq 单调/时点恢复）+ 24 个 migration + better-auth 全部逻辑 + 前端 API 契约
- **结论**：工作量 10 倍以上，收益只有 40-60 MB。否决。

### D. 干脆不自托管，用作者的 app.dotflowy.com

零成本，但数据不在自己手里，且用户明确要自托管。否决（保留为"只是想用"时的选项）。

---

## 4. 目标架构

### 4.1 进程模型

```
┌───────────────────────── Bun 单进程 ─────────────────────────┐
│  Bun.serve({ port: 8787, tls: {...}, fetch, websocket })     │
│         │                                                    │
│         ├─ /api/*  /mcp  →  worker 的 fetch(request,env,ctx) │
│         ├─ WS 升级    →  DO 路由 → 某个 DO 实例的 webSocket*  │
│         └─ 其他       →  assets 垫片（dist/client + SPA 兜底）│
│                                                              │
│  env.DB      →  bun:sqlite  data/app.db                      │
│  env.USER_OUTLINE/ SHARD →  DO 宿主表 → data/dos/<name>/<id>.db │
│  env.BACKUPS →  本地目录    data/backups/                    │
│  caches      →  进程内 Map（LRU）                            │
│  scheduled   →  setInterval 每日 09:00                       │
└──────────────────────────────────────────────────────────────┘
```

一个进程，一个端口，TLS 由 Bun 自己终结（**不再需要 caddy**）。

### 4.2 目录布局（fork 后）

```
dotflowy/                       # 上游 fork 的 selfhost 分支
├─ worker/                      # ★ 上游代码，只改 2 行 import
├─ src/                         # 上游前端，不动
├─ scripts/                     # 上游脚本，不动
├─ host/                        # ★★ 新增：自托管宿主层（本方案的全部工作）
│  ├─ main.ts                   # 入口：读配置 → 起 Bun.serve → 装 scheduled
│  ├─ config.ts                 # .env → Env（类型同一个 Env）
│  ├─ cf-workers.ts             # 提供 `cloudflare:workers`：DurableObject 基类
│  ├─ d1.ts                     # D1Database 垫片
│  ├─ do-host.ts                # DO 运行时：实例注册/路由/串行锁/storage 垫片
│  ├─ do-storage.ts             # ctx.storage：sql / transactionSync / bookmark / abort
│  ├─ ws.ts                     # WebSocket 垫片（acceptWebSocket / getWebSockets / handlers）
│  ├─ r2.ts                     # 本地目录版 R2
│  ├─ ratelimit.ts              # 令牌桶
│  ├─ assets.ts                 # 静态资源 + SPA 兜底（替代 env.ASSETS）
│  ├─ cache.ts                  # caches.default 内存实现
│  ├─ migrate.ts                # 24 个 migration 的执行器
│  └─ sentry.ts                 # Sentry 降级（默认 no-op）
├─ data/                        # ★ 运行时数据（.gitignore）
│  ├─ app.db                    # D1
│  ├─ dos/<doName>/<id>.db      # 每个 DO 实例一个 SQLite
│  └─ backups/                  # R2 落地
├─ certs/                       # 自签证书（或用系统证书）
└─ .env.local                   # ★ 密钥，600 权限，.gitignore
```

### 4.3 与上游的改动面（必须保持极小）

| 文件 | 改动 |
|---|---|
| `worker/outline-do.ts:3` | `import { DurableObject } from "cloudflare:workers"` → 保留原样，靠别名解析到 `host/cf-workers.ts` |
| `worker/retained-shard.ts:3` | 同上 |
| `wrangler.jsonc` | 保留不动（上游 CI 用），宿主层只读它的 `vars` 段作为默认配置 |
| `package.json` | 加 `"start": "bun host/main.ts"`、`"build:self": "..."` |
| 其他 | **零改动** |

通过构建工具别名（`bun build --alias cloudflare:workers=./host/cf-workers.ts` 或 esbuild `--alias:`）实现，**源码里一个字符都不用改**。这是"能持续跟随上游"的关键。

---

## 5. 垫片规格（逐项）

> 通用原则：**照抄 Cloudflare 的接口形状**，不要发明新 API。接口形状对了，上游代码零改动、未来上游新增用法也更可能直接跑通。类型直接用 `@cloudflare/workers-types`（devDependency 已有）。

### 5.1 `cloudflare:workers` → `host/cf-workers.ts`

上游只用到基类：

```ts
export abstract class DurableObject<Env = unknown> {
  protected ctx: DurableObjectState;
  protected env: Env;
  constructor(ctx: DurableObjectState, env: Env) { this.ctx = ctx; this.env = env; }
}
```

**代码量 20 行。验收**：`worker/outline-do.ts` 能 `extends` 且 constructor 里 `ctx.blockConcurrencyWhile(...)` 正常。

### 5.2 D1Database → `host/d1.ts`

必须实现的方法（按实际用量排序）：

```ts
interface D1Database {
  prepare(sql: string): D1PreparedStatement;   // 149 次
  exec(sql: string): Promise<D1ExecResult>;    // 41 次
  batch<T>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]>;  // 6 次
}
interface D1PreparedStatement {
  bind(...v: unknown[]): D1PreparedStatement;
  first<T>(colName?: string): Promise<T | null>;      // 29
  all<T>(): Promise<D1Result<T>>;                     // 47
  run<T>(): Promise<D1Result<T>>;                     // 137 —— 返回 { meta: { changes } }
}
```

实现要点：

- 底层 `bun:sqlite` 的 `Database`；`prepare()` 用 `db.prepare(sql)` 缓存（`bun:sqlite` 自带 statement cache，但按 SQL 文本自建 Map 更省）。
- **参数占位符**：上游 SQL 用 `?1` 与 `?` 两种（如 `WHERE id = ?1`）。`bun:sqlite` 的 `run(...params)` 支持位置参数；`?1` 形式需确认：若 `bun:sqlite` 不支持编号占位符，就在 `bind()` 里把 `?N` 重写成 `?` 并按最大 N 补齐数组（**这是本垫片最容易踩的坑，M1 第一件事就验它**）。
- `first()`：`{...}.get(...) ?? null`；无参返回整行对象，`first("col")` 返回单列（上游 29 处要逐一看用法，**先全部按整行实现，跑测试时按报错补**）。
- `run()` 返回值：`{ success: true, meta: { changes: <db.changes>, last_row_id: <lastInsertRowid>, duration } }`。上游用了 9 次 `.meta.changes`，`last_row_id` 0 次。
- `all()`：`{ results: rows, success: true, meta: {...} }`。
- `batch()`：**必须在一个事务里顺序执行**，`db.transaction(() => stmts.map(run))()`，返回结果数组。
- `exec()`：`db.exec(sql)`（多语句、无参数），返回 `{ count, duration }`。
- 并发：`bun:sqlite` 同步，天然串行。**不要**开 WAL 之外的锁；开 `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;`。
- ⚠️ **不要暴露 `createSession` 方法**（原因见 §6.5）。

**代码量约 150 行。验收**：24 个 migration 全部执行成功；`/api/nodes` 返回与 workerd 下一致的结果。

### 5.3 DurableObjectState / DurableObjectStorage → `host/do-storage.ts`

上游实际用到的面（已逐行核对，别实现多余的）：

```ts
class DurableObjectState {
  storage: DurableObjectStorage;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;   // 4 处
  waitUntil(p: Promise<unknown>): void;                          // 24 处
  acceptWebSocket(ws: WebSocket): void;                          // 1 处
  getWebSockets(tag?: string): WebSocket[];                      // 2 处
  abort(reason?: string): void;                                  // 2 处（时点恢复）
}
class DurableObjectStorage {
  sql: SqlStorage;                                    // 唯一的数据访问方式
  transactionSync<T>(fn: () => T): T;                 // 17 处，**同步**语义
  deleteAll(): Promise<void>;                         // 2 处
  deleteAlarm(): Promise<void>;                       // 1 处
  getCurrentBookmark(): Promise<string>;              // 时点恢复
  getBookmarkForTime(at: Date | number): Promise<string>;
  onNextSessionRestoreBookmark(bookmark: string): Promise<void>;
}
class SqlStorage {
  exec(sql: string, ...params: unknown[]): SqlCursor;  // 返回可 for..of / toArray()
}
interface SqlCursor { toArray<T>(): T[]; raw?(): unknown[][]; one?(): T; }
```

**实现要点**

1. **实例模型**：`Map<doName, Map<instanceId, DOInstance>>`，实例 = `{ obj, db: Database, ready: Promise<void>, mutex, sockets: Set<WebSocket> }`。懒创建，`idFromName`/`newUniqueId` 都映射成文件路径安全的 id。
2. **`sql.exec`**：`db.prepare(sql)` → `stmt.values(...params)`（返回数组的数组）→ 转成对象数组。上游只用 `.toArray()`，返回 `{ toArray: () => rows }` 即可；顺便实现 `[Symbol.iterator]`。
3. **`transactionSync`**：`db.transaction(fn)()`。**必须是同步 fn**——上游 17 处全是同步回调（`transactionSync<T>(() => {...})`），不要在垫片里 await。
4. **`blockConcurrencyWhile`**：构造期用（`ctx.blockConcurrencyWhile(async () => this.migrate())`）。实现成"把 promise 挂在实例的 `ready` 上，所有请求先 `await ready`"。恢复期那两处（`:1446` `:1536`）也是同一语义。
5. **串行化（最关键的正确性要求）**：Cloudflare 保证同一 DO 实例的请求串行处理。垫片必须用**每实例的异步互斥**（`AsyncMutex`：promise 链）把 `fetch`、`webSocketMessage`、`scheduled` 都排队。**漏了这条会出现并发写 SQLite 的 "cannot start a transaction within a transaction" 或 seq 错乱**。
6. **时点恢复（`bookmark` + `abort`）**：Cloudflare 用 SQLite 会话书签做时间旅行。本地等价实现：
   - `storage.sql` 的每次写事务提交后，记一条 `(ts, seq)` 元数据；定时（如每小时）+ 每次提交后按需 `VACUUM INTO 'snapshots/<doName>/<id>-<ts>.db'` 做快照（**注意 `VACUUM INTO` 是同步阻塞操作，只在空闲时做，别放热路径**）。
   - `getBookmarkForTime(t)` = 找到 ≤ t 的最近快照文件名。
   - `onNextSessionRestoreBookmark(b)` = 记下"下次启动用快照 b 覆盖主库"。
   - `abort(reason)` = 抛 `DurableObjectAbortError` 让当前调用栈退出，随后由宿主重载实例（从快照恢复）。
   - 若首版嫌重：**先实现成"标记 + 返回错误"的降级版**（该功能是"恢复到某时间点"的运维功能，非核心编辑路径），在文档里明确标为已知缺陷，M4 再补。
7. **`deleteAll()`**：`db.exec("DELETE FROM ...")` 遍历所有表，或直接删文件重建。
8. **`deleteAlarm()`**：上游只用 delete，不 set。实现成 no-op 记录即可。

**代码量约 280 行（不含时点恢复），时点恢复 +150 行。**

### 5.4 WebSocket → `host/ws.ts`

上游形态是 DO Hibernation API：

```ts
// server 端
this.ctx.acceptWebSocket(server);            // outline-do.ts:1169
for (const ws of this.ctx.getWebSockets())   // :1128, :1379
async webSocketMessage(ws, msg: string | ArrayBuffer)
async webSocketClose(ws, code, reason, wasClean)
async webSocketError(ws, err)
```

**实现**：Bun 原生 `Bun.serve({ websocket: { open, message, close } })`。

- `srv.upgrade(req, { data: { doName, instanceId } })`，在 `data` 里带上目标实例。
- `acceptWebSocket(ws)` 的语义是"接纳并开始投递消息"：因为 `Bun.serve` 的 upgrade 是同步决定的，本垫片里 `getWebSockets()` 返回的是该实例已登记的 socket 集合；`acceptWebSocket` 把 socket 登记进去并回 101。
- 每个 `message` 事件 → `await instance.mutex.run(() => obj.webSocketMessage(socket, data))`，**必须经过同一把串行锁**。
- ⚠️ Bun 的 `upgrade()` 需要返回 `true` 表示已接管；上游在 `fetch` 里对 `/api/sync` 先做鉴权再 `acceptWebSocket`。垫片要把"鉴权后由 DO 决定是否接纳"这条路径映射好：**推荐做法 = 在 `Bun.serve` 的 fetch 里先路由到 DO 的 `fetch`，DO 内部调 `ctx.acceptWebSocket(server)` 时，垫片执行 `server.upgrade()` 并返回 `new Response(null, {status: 101})`**——若 Bun 不允许"先构造 Response 再升级"，就改为抛出 `UpgradeSignal` 异常让最外层执行 `upgrade`（Go 的 `http.Hijacker` 同款套路）。**这条是 M2 的主要不确定性，务必先写 30 行 demo 验证。**
- 心跳/断线：上游自己发 `{"type":"snapshot"}` 等业务帧，垫片不介入。

**代码量约 100 行。验收**：`wss://…/api/sync` 能收到 `{"type":"snapshot","seq":0,...}`；两路客户端同时连能互相收到 `update` 广播。

### 5.5 R2 → `host/r2.ts`

上游只用三个方法：

```ts
env.BACKUPS.list({ prefix, cursor })   // worker/index.ts:1147
env.BACKUPS.get(key)                   // :1190
env.BACKUPS.put(key, body, opts)       // :1622
```

**实现**：映射到 `data/backups/<key>` 文件；`list` 按前缀扫目录，`cursor` 用"文件名偏移"实现（上游分页，返回 `{ objects: [{key, size, uploaded}], truncated, cursor }` 即可）；`put` 支持 `string | ArrayBuffer | ReadableStream`，`opts` 里的 `httpMetadata.contentType` 可忽略。

**代码量约 60 行。**

### 5.6 Rate limit → `host/ratelimit.ts`

```ts
env.UNFURL_LIMIT.limit({ key }): Promise<{ success: boolean }>
```

三个限流器（30/60s、10/60s、60/60s）。实现：`Map<limiterName, Map<key, {count, resetAt}>>` + 定期清理。**代码量约 40 行。**

### 5.7 `waitUntil` / `scheduled` / `caches` / `ASSETS`

- `ExecutionContext.waitUntil(p)`：`this.pending.add(p.finally(cleanup))`；优雅退出时 `Promise.allSettled`。
- `scheduled`：`setInterval` 每日 09:00 触发 `worker.scheduled({ cron, scheduledTime }, env, ctx)`；另提供 `--run-cron-now` CLI 便于测试。
- `caches.default`：`Map<string, Response>`（LRU 上限 100 条）。只在链接预览用，丢缓存无副作用。
- `env.ASSETS.fetch(request)`（`worker/index.ts:1732`）：映射到 `dist/client` 目录 + `not_found_handling: single-page-application` 兜底到 `index.html`。注意上游对某些响应加了 `withFramePolicy()`，垫片不要重复加头。

**代码量约 120 行。**

### 5.8 Sentry

`worker/index.ts:1840` 用 `Sentry.withSentry(getOptions(env), handler)` 包裹整个导出对象。

**首版建议**：在 `host/sentry.ts` 里提供 `withSentry: (opts, handler) => handler` 的透传实现，即**完全关闭上报**。理由是 Workers 版 SDK 依赖 `ctx.waitUntil` + Workers 运行时细节，自托管下收益低。若用户要错误上报，第二步再换 `@sentry/bun`（注意它需要在 handler 外面套，不能复用 Workers 的 options 形状）。

**代码量 10 行。**

---

## 6. 正确性风险清单（按严重度排序）

### 6.1 DO 串行性（★★★★★）

Cloudflare 对同一 DO 实例保证"一次只处理一个请求"。`worker/outline-do.ts` 的 seq 分配、`transactionSync` 内的 seq bump、广播顺序，都默认这个前提。**垫片漏掉串行锁 = 数据损坏级别的 bug，且在小流量下不容易复现**。

实现：每实例一把 `AsyncMutex`，`fetch` / `webSocketMessage` / `webSocketClose` / `webSocketError` / `alarm` 全部走它。

### 6.2 `transactionSync` 的同步语义（★★★★☆）

上游 17 处 `transactionSync` 的返回值被直接使用（如 `const frames = this.ctx.storage.transactionSync(() => {...})`）。`bun:sqlite` 的 `db.transaction(fn)` 恰好是同步的——**但如果回调里出现 `await`，就会退化成 `BEGIN` 未提交**。实现里要断言 `fn.constructor.name === "AsyncFunction"` 时直接抛错。

### 6.3 编号参数 `?1` / `?2`（★★★★☆）

`bun:sqlite` 对 `?N` 编号占位符的支持需要实测。若不支持，`bind()` 里做重写：扫描 SQL 里的 `?(\d+)`，按最大编号生成 `?` 数组，缺位填 `null`。**M1 第一个测试就写它。**

### 6.4 SQLite 并发（★★★☆☆）

- `PRAGMA journal_mode=WAL`，`busy_timeout=5000`。
- 每个 DO 实例**独占一个 `Database` 句柄 + 一个文件**，不跨实例共享，天然无跨库事务需求（上游也没有）。
- D1 与 DO 是两个库：Cloudflare 上也是，业务代码本来就不会跨库事务。

### 6.5 better-auth 的 D1 分支（★★★☆☆，**唯一的真未知**）

反编译产物里能看到这段逻辑：当传入的 `db` 对象**带 `createSession` 方法**时，better-auth 会 `await import("node:sqlite")` 并构造 `DatabaseSync`（workerd 靠 `nodejs_compat` 提供）。D1 的官方 binding 恰好有 `createSession` 类方法。

**风险**：如果我们实现的 D1 垫片"太像 D1"，可能触发这条路径，然后因为 `node:sqlite` 与 `bun:sqlite` 语义差异而炸。

**规避（首选）**：垫片**不实现** `createSession` 等可选方法，让 better-auth 走经典 `prepare/bind/all/run` 分支。
**兜底**：`import { DatabaseSync } from "node:sqlite"`（Bun 与 Node 22.5+ 都提供），把 `db` 当成 `node:sqlite` 的 DatabaseSync 直接喂给 better-auth。

**M0 spike 必须验这一条**，它是唯一可能推翻方案的点。

### 6.6 时点恢复语义（★★☆☆☆）

见 §5.3 第 6 点。首版可降级。

### 6.7 时区与 cron（★☆☆☆☆）

上游 cron 是 `0 9 * * *`（UTC）。自托管下改成**本地时区 09:00** 更符合直觉，但要确认备份逻辑没有硬编码 UTC 日期。

---

## 7. 运行时选型：Bun vs Node

| | **Bun 1.4.x（推荐）** | Node 22/24 |
|---|---|---|
| SQLite | `bun:sqlite` **内置**，零编译 | `node:sqlite` 内置（22.5+）或 `better-sqlite3`（**要编译原生模块 → 违反 fnOS 红线**） |
| HTTP + WS + TLS | `Bun.serve` 一套搞定 | 需 `http` + `ws` + 自管 TLS |
| 打包 | `bun build` 内置 | 需 esbuild |
| 内存 | 空跑约 30-40 MB | 空跑约 45-60 MB |
| `node:crypto` / `node:async_hooks` | 支持 | 原生 |
| 本机可用性 | **fnOS 已装 bun 1.4.5**【实测】 | fnOS 有 node 22/24/26（fnOS 应用商店版本） |
| 风险 | 生态兼容性偶有坑；`bun:sqlite` 细节与 better-sqlite3 有差异 | 需要额外依赖，且原生模块编译踩红线 |

**结论：Bun。** 决定性理由是 `better-sqlite3` 需要 node-gyp 编译，而 fnOS **禁止本机编译**；`bun:sqlite` 是编译好的二进制里内置的，零成本。

如果 Bun 某处卡死，退路是 Node 22 + `node:sqlite`（内置，同样零编译），代价是多写 HTTP/WS 胶水。

### 7.1 本机可行性预验【实测，2026-12-02】

在 fnOS 上用 `bun 1.4.5` 跑了 30 行验证脚本，全部通过：

| 能力 | 结果 |
|---|---|
| `bun:sqlite` 建表/插入/`prepare().all()`/`transaction()` | ✅ `[{"id":"a","txt":"hello"},{"id":"b","txt":"world"}]` |
| `node:crypto` 的 `scryptSync` / `randomBytes` | ✅ |
| `node:async_hooks` 的 `AsyncLocalStorage` | ✅ import 可用 |
| `Bun.serve` + 自签证书 TLS | ✅ HTTPS 200 |
| `Bun.serve` WebSocket 升级 + 回显 | ✅ `ws://` 与 `wss://` 均通（客户端需 `rejectUnauthorized:false`） |
| OpenSSL 生成带 IP SAN 的自签证书 | ✅ `-addext "subjectAltName=IP:192.168.2.22"` |

结论：B 方案的运行时底座在目标机器上**已具备，无需安装任何东西**。

---

## 8. 构建与运行

### 8.1 构建（可在 fnOS 上做，也可在 devtest 上做）

```bash
# 1) 前端（与上游一致）
bun run build:cf                      # → dist/client（含 index.html = _shell.html）

# 2) 宿主 + worker 打成单文件
bun build host/main.ts \
  --target bun \
  --format esm \
  --outfile build/dotflowy-server.js \
  --alias cloudflare:workers=./host/cf-workers.ts \
  --minify
```

产物：`build/dotflowy-server.js`（预计 5-7 MB）+ `dist/client/`（3.4 MB）。

> 注：`bun build` 是纯 JS 打包，不是 C 编译，不触发 fnOS 红线；但**按现有规矩，构建仍建议放 devtest**，把产物拉回来。

### 8.2 运行

```bash
# .env.local（chmod 600）
BETTER_AUTH_SECRET=<openssl rand -base64 32>
BETTER_AUTH_URL=https://192.168.2.22:8787
BETTER_AUTH_TRUSTED_ORIGINS=https://192.168.2.22:8787
INVITE_CODES=<自定>
FEEDBACK_REPLY_MODE=simulate
DATA_DIR=/vol1/1000/dotflowy/data

bun build/dotflowy-server.js
```

若沿用反代（caddy/nginx），注意 §6 之外的**两条已经从踩坑得到的硬约束**（详见 `归档/dotflowy-20261202/RESTORE.md`）：

1. `BETTER_AUTH_URL` 只能是 **https 或回环地址**，否则 better-auth 的 MCP 插件直接抛 `MCP resource URL must use HTTPS, except for localhost or loopback IP development URLs`。
2. better-auth 校验的是**请求推导 origin**（Host + 协议），不是客户端 `Origin` 头，所以 `BETTER_AUTH_TRUSTED_ORIGINS` 必须显式列全对外源。

B 方案用 Bun 自己终结 TLS，**这两个坑会自然消失**（`baseURL` 就是 https，Host 与 baseURL 同源），但保险起见仍写进 env 模板。

### 8.3 保活（systemd 单元）

```ini
[Unit]
Description=Dotflowy (self-hosted)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/vol1/1000/dotflowy
Environment=DATA_DIR=/vol1/1000/dotflowy/data
ExecStart=/usr/local/bin/bun /vol1/1000/dotflowy/build/dotflowy-server.js
Restart=always
RestartSec=3
# fnOS 无 systemd 常规权限时的替代：计划任务 + 自愈脚本

[Install]
WantedBy=multi-user.target
```

fnOS 若不允许自定义 systemd 单元，退路：fnOS「计划任务」每分钟跑一次 `pgrep -f dotflowy-server || 启动`。

---

## 9. 里程碑与验收

> 每个里程碑都要有**可执行的判据**，不接受"看起来跑起来了"。

### M0 · 打通验证（半天，最重要）

**目的**：在投入工程化之前，用最粗暴的方式证明"这堆代码能在 Bun 里跑起来"。

```bash
bun build worker/index.ts --target bun --format esm --outfile /tmp/w.js \
  --alias cloudflare:workers=./host/cf-workers.ts
# 配一个 80 行的 D1 垫片 + Bun.serve，只跑两件事
```

**判据（全部满足才继续）**：

1. `GET /api/auth-config` → 200，body 含 `{"signupOpen":…}`（这条会穿透 better-auth + D1 + vars，是全链路最快的探针）
2. `POST /api/auth/sign-in/email` 用已有账号 → 200 + 下发 cookie
3. `GET /api/nodes`（带 cookie）→ 200
4. **better-auth 走的是哪条分支**（§6.5）——打印日志确认没有进 `createSession` 路径

**失败时的动作**：如果第 1 条就炸在 better-auth，先试 `node:sqlite` 兜底（§6.5）；仍不成，回退到 A 方案（workerd + capnp），把结论写回本文档。

### M1 · D1 + DO 全通（3-4 天）

- 24 个 migration 由 `host/migrate.ts` 执行成功，表结构与 workerd 版**逐表比对一致**（`sqlite3 .schema` diff）
- `POST /api/nodes` 写操作 → `{"seq":1}`；回读一致
- `transactionSync` 17 处全部跑过（用写操作驱动）
- 判据：**同一串 HTTP 请求序列**，在 workerd（devtest 上还能跑）与垫片下的响应体**逐字节一致**（除时间戳/随机 id）

### M2 · WebSocket（2-3 天）

- `wss://…/api/sync` → 101，收到 `{"type":"snapshot","seq":0,"nodes":[],"serverVersion":"3.18.1","calendar":{"weekStart":"monday"}}`
- 两个客户端同时连：A 写 → B 立刻收到广播帧
- 串行锁生效：并发 20 个写请求，`seq` 严格递增无空洞
- 断线重连：`since` 参数能补到漏掉的帧

### M3 · 周边能力（2-3 天）

- R2：手动触发 `scheduled`，`data/backups/` 出现快照文件；`/api/backup` 列表能读回
- 限流：超阈值返回 429
- 静态资源 + SPA 兜底：深链接 `/app/xxx` 直接刷新不 404
- Sentry 关闭后无异常

### M4 · 长期稳定性（跑一周）

- 连续运行 7 天，PSS ≤ 110 MB 且无单调增长（每小时采样，画曲线）
- 重启 10 次，每次冷启动 < 2 s，数据无损
- 时点恢复（若已实现）：恢复到 1 小时前，数据正确

### 回滚点

M0/M1/M2 任一失败 → 用 `归档/dotflowy-20261202/RESTORE.md` 恢复旧部署（20 分钟）。

---

## 10. 测试策略

1. **复用上游测试**：`bun test -- ./worker` 有 27 个测试文件。它们原本跑在 miniflare/workerd 上，改造后**应当能在垫片上跑**——这是最有价值的回归网。做法：把测试的运行时启动器从 `miniflare` 换成 `host/test-harness.ts`（暴露同样的 `SELF.fetch()` / `runInDurableObject()` 形状）。
2. **黄金对拍**：脚本录制 20-30 个真实请求（登录、读列表、写、删、同步、备份），分别打到 workerd 与垫片，diff 响应。**这是判断"语义是否真的等价"的唯一硬指标。**
3. **并发压测**：`bun --smol` 下 50 并发写同一用户，验 seq 单调 + 无 SQLITE_BUSY。
4. **崩溃恢复**：写入过程中 `kill -9`，重启后数据一致（WAL 保证）。

---

## 11. 内存与性能预算

| 项 | 预算 |
|---|---|
| Bun 空跑 | 30-40 MB |
| worker bundle（5.5 MB JS）常驻 | +20-30 MB |
| SQLite 页缓存（`PRAGMA cache_size=-8000` ≈ 8 MB × 库数） | +10-20 MB |
| 静态资源常驻（3.4 MB） | 可选 mmap，+0 |
| **合计目标** | **≤ 110 MB PSS** |

测量方法（已验证可用）：

```bash
for p in $(pgrep -f dotflowy-server); do
  awk '/^Pss:/{s+=$2} END{print FILENAME": "s/1024" MB"}' /proc/$p/smaps_rollup
done
```

**若超预算的处置顺序**：① 调小 `cache_size`；② `--smol`（Bun 的小内存模式，换 GC 频率）；③ bundle 拆分懒加载（对单进程意义有限）；④ 回退 A 方案。

---

## 12. 风险登记

| # | 风险 | 概率 | 影响 | 缓解 |
|---|---|---|---|---|
| 1 | better-auth 走 `createSession`/`node:sqlite` 分支炸掉 | 中 | 高 | M0 先验；`node:sqlite` 兜底；D1 垫片不暴露可选方法 |
| 2 | DO 串行语义没对上 → 数据错乱 | 中 | 极高 | 每实例 AsyncMutex + 50 并发压测 + seq 单调断言 |
| 3 | `Bun.serve` 无法在"鉴权后再 upgrade" | 中 | 中 | 先用 30 行 demo 验证；失败则用异常信号在外层 upgrade |
| 4 | `?N` 编号参数不被 `bun:sqlite` 支持 | 高 | 低 | bind() 里重写占位符（已预留方案） |
| 5 | 上游持续演进，垫片跟不上新 API | 高 | 低-中 | fork 固定在 3.18.1；只做安全修补；不追新功能 |
| 6 | `transactionSync` 回调里出现 await | 低 | 高 | 垫片断言 `AsyncFunction` 直接抛错 |
| 7 | 时点恢复实现复杂 | 高 | 低 | 首版降级为"标记+报错"，M4 再补 |

---

## 13. 与上游的关系（fork 策略）

- **分支命名**：`selfhost`（从 `0963fc8` 切出）。
- **改动原则**：`worker/**`、`src/**` 零 diff（靠构建别名注入垫片）；所有新增代码进 `host/`。
- **为什么要零 diff**：上游是活跃项目（v3.18.1，大量 commit），一旦改了业务文件，日后 `git rebase upstream/main` 就是灾难。零 diff 时，更新 = `git fetch upstream && git cherry-pick` 或直接 rebase，冲突面只可能出现在 `package.json`。
- **不跟的东西**：Stripe / 邮件 / Turnstile / waitlist 相关的新功能（自托管用不上），但**也不删**——留着不激活，避免 diff。
- **同步节奏建议**：每季度看一次上游 release，只挑安全与数据正确性相关的 commit。

---

## 附录 A · 已核实的关键代码位置

| 文件:行 | 内容 |
|---|---|
| `worker/outline-do.ts:3` | `import { DurableObject } from "cloudflare:workers"` |
| `worker/outline-do.ts:186` | `this.sql = ctx.storage.sql` |
| `worker/outline-do.ts:190` | `ctx.blockConcurrencyWhile(async () => this.migrate())` |
| `worker/outline-do.ts:329/425/497/551/606/674/785/929/954/980/1034/1552` | `this.ctx.storage.transactionSync(...)` |
| `worker/outline-do.ts:1128/1379` | `this.ctx.getWebSockets()` |
| `worker/outline-do.ts:1169` | `this.ctx.acceptWebSocket(server)` |
| `worker/outline-do.ts:1175/1191/1203` | `webSocketMessage` / `webSocketClose` / `webSocketError` |
| `worker/outline-do.ts:1386/1461/1465/1466/1486` | `deleteAll` / `getCurrentBookmark` / `getBookmarkForTime` / `onNextSessionRestoreBookmark` / `ctx.abort` |
| `worker/retained-shard.ts:18-21` | `getWebSockets` / `deleteAlarm` / `deleteAll` |
| `worker/index.ts:1147/1190/1622` | R2 `list` / `get` / `put` |
| `worker/index.ts:1644` | `async scheduled(...)` |
| `worker/index.ts:1658` | `async fetch(...)` |
| `worker/index.ts:1732` | `env.ASSETS.fetch(request)` |
| `worker/index.ts:1840` | `Sentry.withSentry(getOptions(env), handler)` |
| `worker/auth.ts:179` | `const baseURL = env.BETTER_AUTH_URL ?? requestOrigin` |
| `worker/auth.ts:190` | better-auth `database: env.DB` |
| `worker/auth.ts:372` | `trustedOrigins: [...]`（硬编码两个 localhost） |
| `worker/auth.ts:490` | `mcpProvider(...)`（强制 HTTPS 的源头） |
| `worker/unfurl.ts:233/256` | `caches.default.match/put` |

## 附录 B · 环境变量全表

| 变量 | 来源 | 自托管取值 |
|---|---|---|
| `BETTER_AUTH_SECRET` | `.dev.vars` | `openssl rand -base64 32` |
| `BETTER_AUTH_URL` | `.dev.vars` | `https://<host>:<port>`（**必须 https**） |
| `BETTER_AUTH_TRUSTED_ORIGINS` | vars | 与上面同源；若走反代需列全 |
| `INVITE_CODES` | `.dev.vars` | 自定（注册需邀请码，因 `SIGNUP_OPEN` 关闭） |
| `SIGNUP_OPEN` | vars | 不设 = 邀请制 |
| `ADMIN_USER_IDS` / `ADMIN_EMAILS` | vars | 首次登录后填自己的 user.id |
| `FEEDBACK_NOTIFICATION_EMAIL` | vars | 留空 |
| `FEEDBACK_REPLY_MODE` | vars | `disabled` |
| `TURNSTILE_SITE_KEY` / 密钥 | vars | 留空（不启用 Turnstile） |
| `SENTRY_DSN` | vars | 留空 |
| `WELCOME_EMAIL_SINCE` | vars | 留空 |
| `DATA_DIR` | **新增（垫片）** | `/vol1/1000/dotflowy/data` |
| `PORT` / `TLS_CERT` / `TLS_KEY` | **新增（垫片）** | `8787` / `certs/cert.pem` / `certs/key.pem` |

## 附录 C · 术语

- **垫片（shim）**：本文指"用本地能力实现 Cloudflare 平台 API 的那层代码"，即 `host/`。
- **DO / Durable Object**：Cloudflare 的单实例、带 SQLite 与 WebSocket 的有状态对象。本项目每用户一个（`UserOutlineDO`）。
- **D1**：Cloudflare 的 SQLite 数据库服务。本项目只用一个（`dotflowy-db`）。
- **workerd**：Cloudflare Workers 的运行时（就是那个吃 216 MB 的进程）。
- **seq**：同步引擎的单调序号，是"全量快照 + 增量帧"恢复机制的基础。

---

## 附录 D · 开工清单（复制粘贴用）

```bash
# 0. 取源码（本机已有 0963fc8）
cd /vol1/@team/我的项目/FnFactory/源码/dotflowy
git status && git log --oneline -1

# 1. 建分支
git switch -c selfhost

# 2. 装依赖（在 devtest 上做，别在 fnOS 上 bun install 大依赖树）
#    devtest: ibx -A instabox1 resume devtest
#    export INSTABOX_CONFIG_DIR=/vol1/1000/kafka/.config/instabox

# 3. 先写 M0 spike（host/cf-workers.ts + host/d1.ts 最小版 + /tmp/m0.ts）
#    判据：GET /api/auth-config 200

# 4. 按 M1→M4 推进，每个里程碑打 tag
```

> 最后提醒：**M0 不过，不要往下写**。整个方案的价值就在于"接口面小、可以快速证伪"，别把判断推迟到写完 900 行之后。

---

## 附录 E · 上游架构演变时间线（回答「wrangler 是不是历史包袱」）

> 取证方式：GitHub API 逐提交核查（`cameronapak/dotflowy`，共 1151 个提交，仓库创建于 2026-06-21）。

### E.1 时间线

| 日期 | 提交 | 事件 |
|---|---|---|
| 2026-06-19 | `d061ebf3` | **初始提交**「Initial Workflowy OSS: local-first outline with TanStack Start + TanStack DB」。全仓 **20 个文件**，只有 `src/{components,data}`、`vite.config.ts`、`package.json`。**没有 `worker/`、没有 `wrangler.jsonc`、没有任何后端** |
| 2026-06-24 | `5630aa31` | 「Add Cloudflare Workers deployment」——**wrangler 在这一天诞生**（项目第 5 天） |
| 2026-06-24 | `2974056b` | 「sync the outline to Cloudflare D1 via a Worker behind Access」——第一个 migration `0001_create_nodes.sql` |
| 2026-06-24 | `83daf00e` | HTTP Basic Auth 兜底门（`*.workers.dev` 裸部署可用，不用先配 Access） |
| 2026-06-26 | `f4239adb` | 「store each user's outline in a per-user Durable Object」——**同步引擎起点**，`outline-do.ts` 出现 |
| 2026-06-26 | `0fdfdb9b` | 「gate the app behind Better Auth」——better-auth 介入 |
| 2026-07-12 | `46aa0e4b` / `718f2694` | Sentry 接入 / 密码重置走 Cloudflare Email Service |
| 2026-07-18 | `a741fe47` | DO → R2 每日异地备份 |
| 2026-07-23 | `9a70b70f` | SHARD DO 出现在 `UserOutlineDO` 旁 |

**结论：Cloudflare 是项目第 5 天加上的 v1 部署手段，不是原始设计；此后 888 个提交全部在这套架构上叠加，所以 wrangler/D1/DO 被越缠越紧。**

### E.2 作者本人的自认

上游有一个未合并的实验分支 `chore/zo-self-host`（停在 2026-06-25），里面 `docs/PRD-wasp-migration.md`（作者署名 Cameron Pak）原话：

> "Dotflowy is a local-first outline editor currently deployed as a single-user Cloudflare Worker + D1 stack with HTTP Basic Auth / Cloudflare Access. … **The Cloudflare stack was the right v1 deployment target; it is not the right long-term platform** for auth, Postgres, or modular plugin growth."

他当时选的路是 **Wasp + Prisma + PostgreSQL on Railway**：整仓重构为 `*.wasp.ts` 垂直切片、`schema.prisma`、去掉 `worker/`，并把旧的 Cloudflare 资产挪进 `cloudflare-legacy/`（含 `d1-config.json`、`scripts/export-d1.sh`、`scripts/import-d1-export.ts`、`deploy/Caddyfile`、`deploy/start-postgres.sh`）。

**那个分支没活过一天就不再前进，也从未合入主线。** 也就是说：作者判断了"CF 不是长期平台"，但选的解法（重写全栈）代价过大，于是搁置——主线继续在 CF 上跑。

### E.3 对本方案的三个含义

1. **"wrangler 是技术债"这个判断成立**，而且是作者自己说的。B 方案的方向与被弃掉的那个分支一致，只是把"重写全栈"降级为"只换宿主层"。
2. **B 方案比作者当时的方案便宜一个数量级**：他动的是数据模型和 API 契约（REST → Wasp operations、D1 → Prisma/Postgres），必然要迁数据、改前端；我们只替换 6 个平台原语，业务与前端零改动。
3. `chore/zo-self-host` 里的 `scripts/export-d1.sh` / `import-d1-export.ts` / `d1-config.json` 是**现成的 D1 数据导出工具**。若将来真要迁 Postgres，可以直接拿来用；B 方案本身不需要。

### E.4 顺带澄清 `dpshde/dotflowy` 是什么

- 创建于 2026-07-02（上游仓库诞生仅 11 天后），`main` 尖端 = `047de153`，API 校验 `compare(cameronapak:047de153...dpshde:main)` 结果 **`identical`（ahead 0 / behind 0）**。
- **该仓库没有任何 dpshde 署名的提交**，分支列表与上游当时的快照一致。
- 因此它是**纯镜像**，不是"改造过的版本"；停在 `package.json version 0.1.0`（当前上游 3.18.1），落后 **888 个提交**。
- 参考价值有限（v0.1.0 与 3.18.1 的代码结构差别很大），但它**同时 mirrored 了上游那个 `chore/zo-self-host` 分支**，这是它唯一值得看的东西。
