# 单进程版的性能改动（7 项，含实测）

这轮改动的出发点是三条实测事实，而不是「看起来慢」：

1. **静态资源完全没压缩**：`/assets/index-*.js` 465,290 B 原样发出，响应头里没有 `Content-Encoding`。首屏 eager JS 合计 2,338,143 B。
2. **每次请求都重建 better-auth**：`worker/index.ts` 在 `handleApiRequest` 顶部就 `createAuth(env, url.origin, executionCtx)`，实测 7.3 ms；而只有 `/api/auth/*` 真的用到它。
3. **每次写都算一遍全表**：`worker/lock-policy.ts` 的 `validateLockedWrite` 克隆全表 + 建两次树，实测 4.1 ms@1k 节点、27.0 ms@5k、50.1 ms@10k。

| # | 项 | 改在哪 | 结果 |
| --- | --- | --- | --- |
| 1 | 静态资源 brotli/gzip | `host/assets.ts` | 首屏 eager JS 2,338,143 B → **771,526 B（−67%）** |
| 2 | 首屏减重（懒加载对话框） | 试过，**已回退** | 反而 +66 KB，原因见下 |
| 3 | better-auth 按 origin 复用 | `worker/index.ts` | 每请求省 7.3 ms 构造 |
| 4 | 「已 seed」不用每次问 DO | `worker/index.ts` | 每个 GET 少一次 DO RPC |
| 5 | 锁校验快速路径 | `worker/lock-policy.ts` | 无锁写省掉一次全表克隆 |
| 6 | changelog 按字节封顶 + WAL 检查点 | `worker/outline-do.ts`、`host/main.ts` | WAL 从主库 3.2 倍回落到 0 |
| 7 | WebSocket permessage-deflate | `host/main.ts` | 握手回 `permessage-deflate` |

## 1. 静态资源压缩

`host/assets.ts` 里对 `.html/.js/.mjs/.css/.json/.webmanifest/.txt/.map/.svg` 且 ≥1 KB 的文件预压缩（brotli q4 + gzip 6），按 `accept-encoding` 选一个发出去，带 `vary: accept-encoding` 与 `content-encoding`。字节缓存在内存里，key 用 `mtimeMs + size` 校验，总预算 32 MB；超预算的只压不缓存。

为什么是 brotli q4：q11 只比 q4 小约 5%，但压缩耗时高一个数量级。这是台 NAS，压缩发生在首次请求（之后命中缓存），不值得为 5% 让第一个用户等。

带 `range` 请求头的直接走 `Bun.file`（Range 语义与压缩不兼容，视频/字体断点续传靠它）。

HTML 仍然 `cache-control: no-cache`（`index.html` 引用带 hash 的资源，必须每次取新的）；`/assets/*` 的长缓存头是 `worker/index.ts` 外层加的，不受影响。

## 2. 首屏减重：试过了，不划算（已回退）

做法是「点开才加载」两个对话框：`ChangelogDialog`（61 KB 的内联 release notes 进 entry）与 `McpConnectDialog`（24 KB）。改完两个确实各自拆成了独立 chunk，但首屏 eager JS 从 2,263,735 B 涨到 2,329,837 B——Vite 因此把 `dialog/tabs/text/badge/separator/shadowDom/query-client` 这些共享模块拆成新的、**仍然被 `modulepreload` 的** chunk，preload 从 40 条变 49 条。

结论：在这个仓库里，把对话框改成懒加载不减少首屏字节，只是把字节挪到了别的预加载块。真正的减重需要让 plugin registry 变异步（`chrono-node` 是被 `src/plugins/daily/index.tsx` 静态引入的，400+ KB 级的日期解析库；`bible` 插件同理），那要动插件的同步接口约定，属于产品级重构，不塞进性能项里做。

回退命令：`git checkout src/routes/__root.tsx src/components/node-switcher.tsx src/components/changelog-opener.ts`。中间产物 `changelog-dialog-*.js` / `mcp-connect-dialog-*.js` 已随回退消失。

## 3. better-auth 按 origin 复用

`worker/index.ts` 新增 `authFor(env, origin, executionCtx)`：以 `origin` + secret 前若干位做 key 缓存最近 4 个实例。原因有两条，都是真实行为：

- `createAuth` 里会构造 better-auth 与适配器，实测 7.3 ms/次，而绝大多数请求根本不进 `/api/auth/*`。
- 更要紧的是「每次新实例」会让 better-auth 的**内存态**（cookie 校验密钥派生缓存等）每次重建，属于白交的 CPU。

`executionCtx` 不能跟着缓存走（每个请求都不同，且用于 `waitUntil`），所以缓存实例拿到的是一个**转发器**：`forwardingCtx.waitUntil(p)` 把任务扔给「当前正在处理的那个请求」的 ctx。并发时转发目标会被后一个请求覆盖，但 `waitUntil` 的语义只要求「别丢、别阻塞响应」，这个近似是可接受的；已在代码注释里写明。

## 4. 「已 seed」不用每次问 DO

`ensureSeededE` 每个 GET 都会 `stub.isSeeded()`（一次 DO RPC + 一次 SQL），而 legacy 导入是一次性的。改为进程内 `Set<string>` 记忆已确认的 DO（`stub.id`）。代价：如果有人在运行期清空了这个 DO 的 `seeded` 标记，直到进程重启才会重新尝试导入；单进程版没有多写者，这个风险可以接受。

## 5. 锁校验快速路径

`validateLockedWrite(before, ops, allowLockChanges)` 的判断逻辑是「这批写有没有碰到锁定的子树」。当 `before` 里**没有任何 locked 节点**、且这批 ops 本身**不引入 `locked: true`** 时，函数只可能返回 `null`（合法）。这个判断是 O(n) 的一次 `some()`，替代了「克隆全表 + 建两次树 + 遍历祖先链」。

批量导入/大规模整理这类写操作里，这一条就是 50 ms 和 0.1 ms 的差别。

## 6. changelog 按字节封顶 + WAL 检查点

原来只有 `CHANGELOG_KEEP = 1000` **行**的上限。实测这个库 449 行 / 179 KB，平均 399 B/行，最大 7,456 B —— 按行封顶意味着最坏情况是 1000 × 7.5 KB ≈ 7 MB，而这份数据是一个 SQLite 文件里最热的表（占 DO 库 84%）。

改为双上限：先按行删，再按 `sum(length(ops))` 从旧到新删到 `CHANGELOG_MAX_BYTES = 512 KB` 以下。副作用是「离线很久再回来」能补到的历史变短了——`canResumeChangelog` 本来就会在超出范围时退化成整份快照，客户端已有这条路径（P3 验收里验过）。

同时每个 DO 库的 `-wal` 会随写不断长大（实测 881,712 B，是主库 276 KB 的 3.2 倍，因为单进程版没有 workerd 那套检查点时机）。`host/main.ts` 每 15 分钟对主库和每个 DO 库做一次 `PRAGMA wal_checkpoint(TRUNCATE)`；`/health` 能直接看到 `walBytes`。

## 7. WebSocket permessage-deflate

`Bun.serve` 的 `websocket` 选项加 `perMessageDeflate: true`。先验证过 bun 支持：握手回 `Sec-WebSocket-Extensions: permessage-deflate; client_no_context_takeover; server_no_context_takeover`。大纲同步帧是重复度很高的 JSON，压得动。

这个选项在 Bun 的类型里还没有，所以带 `@ts-expect-error` 注明是运行时选项。

## 上游文件改动登记

以下三处改了 `worker/` 下的上游文件，升级上游时需要重新套用（对应 §P6 的补丁登记）：

| 文件 | 改动 | 能不能挪进 host/ |
| --- | --- | --- |
| `worker/index.ts` | `authFor()` 缓存 + `seededDos` 记忆 | 不能：逻辑在请求处理内部 |
| `worker/lock-policy.ts` | `validateLockedWrite` 快速路径 | 不能：纯函数在 worker 里 |
| `worker/outline-do.ts` | `pruneChangelog()`（行 + 字节双上限） | 不能：跑在 DO 的 SQL 上 |

三处都是「加分支 + 加常量」，不改函数签名，也不改数据形状，所以上游 diff 冲突时按语义重放不难。

## 复现

```sh
# 压缩（对比 identity / gzip / br 的字节数）
curl -s -o /dev/null -w '%{size_download} %{content_type}\n' -H 'accept-encoding: br' $BASE/assets/<entry>.js

# WebSocket 压缩（看握手响应头）
# 见 docs 里 P3 的 node:net 探针，或直接用 bun 的 ws 客户端读 extensions

# 写路径
BASE=$BASE EMAIL=… PASSWORD=… bun tools/sync-probe.ts   # ALL PASS 表示写 + 广播 + resume 都正常
bun test worker/lock-policy.test.ts worker/outline-ops.test.ts worker/wire.test.ts
```
