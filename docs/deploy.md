# 部署与运维（自托管单进程版）

这个目录里的 `host/` 用一个 Bun 进程替掉 Cloudflare 的整套运行时。下面是从零到「开机自启 + 每天自动备份」的完整流程，以及出问题时怎么恢复。

约定：`$ROOT` = 本仓库目录（fnOS 上是 `/vol1/@team/我的项目/Dotflowy-fork/dotflowy`），`$BASE` = `https://192.168.2.22:8787`。

---

## 1. 目录与数据长什么样

```
$ROOT
├── build/server.js        打包产物（3.6 MB，含全部依赖；另有一个 server.js.map）
├── dist/client/           前端静态文件（构建产物，必需）
├── migrations/            24 个 SQL 迁移（启动时按文件名顺序执行，已执行的记在 _selfhost_migrations）
├── certs/cert.pem key.pem 自签证书（被 .git/info/exclude 忽略，不进版本库）
├── .env.local             环境变量（600，不进版本库）
└── data/                  全部运行时数据（不进版本库）
    ├── app.db             D1 的替身：用户、会话、API key、订阅……
    ├── dos/<类名>/<id>.db  每个用户一个 Durable Object 数据库（大纲本体）
    └── backups/backups/<doName>/<YYYY-MM-DD>.json  R2 的替身：每日快照
```

一句话：**备份 `data/` 目录 = 备份一切**。`build/` 和 `dist/` 可以随时重建。

---

## 2. 首次部署

```sh
cd $ROOT
bun install                    # 只在拉取源码/换分支后需要
bun run build                  # 前端 -> dist/client
bun host/build.ts              # worker + host -> build/server.js
```

### 2.1 `.env.local`

至少这些（其余见 `host/config.ts` 的 `VARS`）：

```ini
BETTER_AUTH_SECRET=<openssl rand -base64 32>
BETTER_AUTH_URL=https://192.168.2.22:8787      # 必须 https，MCP 插件要求
BETTER_AUTH_TRUSTED_ORIGINS=https://192.168.2.22:8787
INVITE_CODES=<临时邀请码>                        # 建完第一个账号后可以清空
ADMIN_EMAILS=<你的邮箱>                         # 备份/恢复接口的管理员
DATA_DIR=/vol1/1000/dotflowy/data
PORT=8787
TLS_CERT=certs/cert.pem
TLS_KEY=certs/key.pem
FEEDBACK_REPLY_MODE=disabled                   # 没有邮件通道
HOST_LOCALE=zh-CN                             # 可选：开启中文界面，见 docs/zh-i18n.md
```

`BETTER_AUTH_URL` 是**对外地址**。指向 `localhost`/`127.0.0.1` 时，宿主会自动把它改成实际 `PORT`（否则 OAuth 发现会指错端口，CLI 拒绝登录）；指向真实域名时原样使用，反代场景不受影响。

`INVITE_CODES` 为空且 `SIGNUP_OPEN` 不是 `true` 时，注册是关着的——第一个账号会被拒。

两种开门方式（当前这台机器用的是第二种）：

| 配置 | 谁能注册 | 适合 |
|---|---|---|
| `INVITE_CODES=xxx`、`SIGNUP_OPEN=` 空 | 拿到邀请码的人（或单独发过邀请的邮箱） | 私用，偶尔开一次 |
| `SIGNUP_OPEN=true`、`INVITE_CODES=` 空 | 能访问这个地址的任何人都能建账号 | 内网多人，注意下面的验证门 |

`requireEmailVerification` 是写死的（`worker/auth.ts:205`，改它就得改上游代码），而自托管没有邮件通道，所以**开放注册来的新账号在自己登录前都需要你跑一次 `verify-email.ts`**；只有管理员能在 `ADMIN_EMAILS`/`ADMIN_USER_IDS` 里放行备份接口，非管理员访问 `/api/admin/*` 得到的是 404 而不是 403。

### 2.2 证书

仓库里带来的是给 `192.168.2.22`、`dotflowy.local`、`127.0.0.1` 签的**自签**证书（825 天）。浏览器会警告，点「继续」即可；手机/桌面客户端需要单独信任一次。

换真证书：把证书和私钥放到 `certs/cert.pem`、`certs/key.pem`（或者改 `TLS_CERT`/`TLS_KEY`），重启即可。两个文件必须都是**文件且存在**才会开 HTTPS，否则退回 HTTP（日志里 `tls=off`）。

### 2.3 第一个账号

```sh
# 1) 注册（开放注册时不需要 inviteCode；关着的时候用邀请码）
curl -sk -X POST $BASE/api/auth/sign-up/email -H 'content-type: application/json' \
  --data '{"email":"you@example.com","password":"<至少 8 位>","name":"Me"}'

# 2) 没有邮件通道，直接标记已验证（等价于点邮件里的链接）
bun tools/verify-email.ts $DATA_DIR/app.db you@example.com

# 3) 登录；要让这个号管备份接口，就在 .env.local 里写 ADMIN_EMAILS=you@example.com 再重启
```

### 2.4 开机自启

```sh
cp deploy/dotflowy.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now dotflowy
systemctl status dotflowy --no-pager
```

`/vol1` 是独立 btrfs 卷（由 fnOS 挂载，不在 `/etc/fstab`），所以 unit 里用 `RequiresMountsFor` 等它挂好。日志进 `/var/log/apps/Dotflowy.log`，已有的 `/etc/logrotate.d/app-center` 会按天轮转、保留 7 份。

旧部署没有任何守护进程（caddy + wrangler 是 `setsid nohup` 起来的），所以这里没有可复用的 supervisor 配置，systemd 是这台机器上唯一的正规做法。

---

## 3. 日常运维

| 想做的事 | 命令 |
| --- | --- |
| 重启 | `systemctl restart dotflowy` |
| 看日志 | `tail -f /var/log/apps/Dotflowy.log` |
| 手动跑一次备份 | `kill -USR2 $(systemctl show -p MainPID --value dotflowy)` |
| 看备份文件 | `ls -l data/backups/backups/*/` |
| 健康检查 | `curl -sk https://127.0.0.1:8787/api/auth-config` |
| 内存 | `ps -o rss= -p $(systemctl show -p MainPID --value dotflowy)` |

**每日备份**：`scheduled()` 每天 UTC 09:00（北京时间 17:00）跑一次，给每个用户写一份 `data/backups/backups/<doName>/<日期>.json`。它是**整份大纲**的 JSON（`{version, exportedAt, seq, nodes, kv}`），不压缩。

数据目录同一时刻只允许一个进程写（`data/host.lock`）。第二个进程会直接退出：`selfhost: ... is already in use by pid N`。看到这个错误说明有旧进程没停干净。

---

## 4. 恢复

### 4.1 单个用户回到某天（在线）

管理员账号 + 会话 cookie（浏览器登录后从开发者工具复制，或 curl 登录拿 cookie jar）：

```sh
# 列有哪些天
curl -sk -b jar -G --data-urlencode 'email=you@example.com' $BASE/api/admin/backups

# 恢复到某天（会踢掉该用户当前所有实时连接，前端刷新后看到旧数据）
curl -sk -b jar -X POST $BASE/api/admin/restore-snapshot \
  -H 'content-type: application/json' \
  --data '{"email":"you@example.com","date":"2026-12-02"}'
```

返回 `{key, previousBookmark, nodes, kv}`。`previousBookmark` 永远是 `null`：单进程版没有 Cloudflare 的时间点恢复书签（见 `docs/selfhost-p1-gaps.md` 第 4 条）。

### 4.2 整个实例回滚（离线）

```sh
systemctl stop dotflowy
cp -a data data.broken.$(date +%F)      # 先留证据
rm -rf data && cp -a <某天的冷备>/data data
systemctl start dotflowy
```

冷备就是 `tar czf dotflowy-$(date +%F).tgz data`，建议每天由 cron 拷到另一块盘或另一台机器（`data/app.db` 与 `data/dos/*.db` 必须在服务停止时拷，或者用 SQLite 的 `.backup`）：

```cron
30 3 * * * cd /vol1/@team/我的项目/Dotflowy-fork/dotflowy && sqlite3 data/app.db ".backup /vol1/backup/dotflowy/app-$(date +\%F).db"
```

### 4.3 回到旧部署

旧部署完整备份在 `/vol1/@team/我的项目/FnFactory/归档/dotflowy-20261202/`，按其中的 `RESTORE.md` 走（约 20 分钟）。在它验收通过之前不要删。

---

## 5. 观察期（7 天）

```sh
nohup bash tools/soak.sh > /tmp/soak.log 2>&1 &     # 默认 7 天，每 5 分钟采一次
bash tools/soak-report.sh                            # 随时出报告，结束时自动打印
```

它记录每次采样的 RSS、健康检查码和运行时长到 `/tmp/dotflowy-soak/soak.csv`，进程挂了会自动拉起。判据：**峰值 ≤ 110 MB、没有持续上爬、采样全部 200**。`soak-report.sh` 会直接给 PASS/FAIL。

一键回归（不需要浏览器，也不需要外网）：

```sh
bash tools/verify-p4.sh     # 全新数据目录，跑完打印 P4 VERIFY: ALL PASS
bash tools/verify-p3.sh     # 实时同步
bash tools/verify-p2.sh     # 数据底座 + 与 workerd 逐字节对比（需要 devtest 上的 wrangler）
```

---

## 6. 已知限制

`docs/selfhost-p1-gaps.md` 是唯一清单。部署相关的三条：WebSocket 不做真休眠（重启后靠客户端 `since` 续上）、没有时间点恢复、链接预览缓存永远是 miss（只影响一次外部抓取的延迟）。定时任务只实现了 `scheduled()` 的两个作业（API key 提醒 + 每日备份），DO alarm 是空实现——因为应用里没有任何 `setAlarm`。
