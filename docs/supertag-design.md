# 节点属性与 Supertag（Tana 式数据库视图）设计

> 状态：设计稿，2026-12-03。**尚未实现**。
> 代码基线：`zh-i18n` @ `00734801`（本 fork 的 selfhost 改造已全部上线）。
> 本文回答三件事：现有系统是什么样、Tana 那套是怎么设计的、我们要在自己的 fork 上怎么长出同一类能力。

## 0. 结论先说

- 存储不是 Markdown、不是 OPML、也不是 HTML。**每条节点是 SQLite 里扁平行**，靠 `parentId` + `prevSiblingId` 组成树；Markdown/OPML 只是导入导出格式，HTML 每次渲染现算、从不落盘。
- 现在唯一称得上「节点类型」的是 `kind` 一个字段，只有三个取值（段落 / 嵌入 / 编号）。属性、字段、表视图都不存在。
- 要做到 Tana 那种「每条笔记自带属性，属性聚合起来就是数据库」，**不需要重写存储**：现有 `nodes` 表已经是「万物皆节点」，缺的只是「类型定义」和「字段值」两层约定。
- 建议先用**不改服务端协议的纯节点方案**做原型（2–3 天看到表格），验证交互后再迁到**带属性表的正式方案**（约 1 周可用）。
- 最大的风险不在存储，在四处接缝：同步协议、删除语义、标签双轨、表格编辑的输入控件。

## 1. 现有系统：数据怎么存、界面怎么画

### 1.1 存储

每个用户一个 Durable Object，落成一个独立的 sqlite 文件：
`/vol1/1000/dotflowy/data/dos/UserOutlineDO/<id>.db`。

`nodes` 表（DDL 在 `worker/outline-do.ts:222`）：

```
id TEXT PRIMARY KEY, parentId TEXT, prevSiblingId TEXT,
text TEXT NOT NULL, isTask INT, completed INT, collapsed INT,
bookmarkedAt INT, mirrorOf TEXT, locked INT,
createdAt INT, updatedAt INT, origin TEXT, kind TEXT
```

四个关键事实：

1. **扁平表**。层级靠 `parentId`，同级顺序靠 `prevSiblingId` 串成链表，不是嵌套 JSON。
2. **一次性拉全表**。客户端 `SELECT ... FROM nodes`（`worker/outline-do.ts:371`）后在内存里建 `TreeIndex`（`src/data/tree.ts`）。
3. **写是操作日志**。每次写记 `{seq, ops, clientId}` 到 `changelog`，op 自带完整节点值。这份日志同时是同步协议、断线续传游标和审计记录。
4. **`text` 存源码，不存 HTML**。`**粗体**`、`[[节点链接]]`、`#标签` 都是原样字符，由行内 token 在渲染时变成装饰（`src/plugins/types.ts` 的 Seam A）。contentEditable 的 innerHTML 是每次从源码生成的。

### 1.2 展示

只有一个行渲染器 `src/components/OutlineRow.tsx`，分支在 `:473-544`：

- 圆点 / 段落符号 / 引用竖线 ← `content.kind`
- 勾选框 ← `isTask` / `completed`
- 卡片 ← `kind === "embed"`
- 同一节点多处出现 ← `mirrorOf`

也就是说，**今天能「换一种长相」的只有 `embed`**：`kind=embed` + `text` 是 URL，交给 `src/plugins/embeds/index.tsx` 按 provider 渲染，用户可在 `link / plain / embed` 三态间切换（`:121`）。

`kind` 与 `isTask` 互斥，客户端（`src/data/mutations.ts:64`）和服务端（`worker/outline-do.ts:995`）两头校验。Markdown 导出靠 `prefixFor()` 决定行首符号（`src/data/markdown.ts:29`），并保证「导出再导入能读回」。

### 1.3 现有标签是什么

行内 `#标签` 是**文字**，由 token 插件着色、由筛选器现算。没有标签表，没有「这个标签被用在哪些节点」的索引。这一点在设计 supertag 时必须先定规矩，否则会出现两套标签。

## 2. 已经做好的底座（这次设计要建在它上面）

### 2.1 B 方案自托管（替代 wrangler / workerd）

| 阶段 | 内容 | 提交 |
|---|---|---|
| P1 | Bun 单进程跑起未改动的 Worker：`cloudflare:workers` 重写插件、D1 垫片、DO 垫片、静态资源 | `b09fcaa3` |
| P2 | 真事务语义（`BEGIN IMMEDIATE`）、单写者锁、`blockConcurrencyWhile` 门闸、wipe 语义；**与真 workerd 逐字节比对通过** | `6be1aa55` |
| P3 | WebSocket 实时同步（升级、帧、`resume` 游标），51 帧全部通过客户端 schema 解码 | `9c169015` |
| P4 | cron 备份、TLS、systemd 开机自启、7 天观察脚本、`/health` | `3a4e1505`、`7be6d777` |
| 性能 | 静态预压缩、auth 单例、seed 缓存、锁校验快速路径、changelog 字节上限、WS deflate | `7be6d777` |

实测数字（devtest + 生产）：24 个迁移全过、D1 与 DO 表结构与 workerd 逐项一致、150 并发写 seq 无空洞、端到端同步 11 ms、重启 240–260 ms 可服务、稳态 RSS 81–92 MB（旧 7 进程 397.5 MB）、首屏 eager JS 2,338,143 B → brotli 771,526 B（−67%）。

验收脚本：`tools/verify-p2.sh`、`verify-p3.sh`、`verify-p4.sh`（13 步）、`probe-p1.sh`、`sync-probe.ts`、`stress-ops.ts`、`cover-txn.ts`。

**对本次设计的直接影响**：新功能必须能被这套脚本回归；任何改动 `worker/` 的提交都要登记进 `docs/selfhost-perf.md` 的「上游文件改动登记」表，因为上游升级时要按语义重放。

### 2.2 中文化（注入式词典）

不改上游一行：宿主返回 `index.html` 时插入覆盖层脚本，按 `zh/dict.json`（992 条短语 + 19 条正则）替换 DOM 文案，`MutationObserver` 跟踪 React 重渲染。细节见 `docs/zh-i18n.md`。

**对本次设计的直接影响**：新增界面文案要能进词典，所以属性和表视图的文案尽量走可枚举的短句，避免动态拼接的句子（拼出来的句子词典匹配不到）。

### 2.3 `/health`

`host/health.ts`：进程 RSS、库大小、WAL、备份新旧、磁盘余量、WS 连接数、cron 下次运行时间；`status: warn` 时默认仍 200（避免 systemd 因备份旧了重启正常服务），`?strict=1` 才 503；`HEALTH_TOKEN` 可要求令牌。见 `docs/deploy.md` §3.1。

## 3. 研究对象：Tana Outliner 的模型

（依据官方文档 `https://outliner.tana.inc/learn/features/supertags`，2026-12 核对；注意它是「Tana Outliner」，与做会议代理的 Tana 公司是两个产品。）

### 3.1 四个零件

1. **supertag = 类型**。打 `#Task` 的意思是「这条东西**是一个**任务」，不是「和任务有关」，它作用于整条节点。
2. **字段模板**。每个 supertag 自带一组字段（截止日、状态、负责人），打标签时自动出现在节点上，可带默认值。
3. **定义本身是节点**。supertag 的定义是一条普通节点，它的子节点就是字段列表；所以「类型」是数据不是代码，能在界面上改。
4. **表视图 = 集合**。所有带同一 supertag 的节点自动成为集合，supertag 页面默认就是一张表：一行一个节点，一列一个字段，可排序、筛选、分组。

### 3.2 三个衍生能力（值得记，但不必第一版就做）

- **extend（继承）**：新类型可「投影」自旧类型，继承其字段并追加自己的；被继承的字段不能删。
- **可选字段**：模板里只放常用字段，其余按需出现。
- **查询节点 / 标题表达式**：视图是保存下来的查询；标题可由字段拼出来（`${name} by ${Author}`）。

### 3.3 为什么这套东西好用

因为它把「记笔记」和「建数据库」合成一个动作：写下一条东西、打上类型，它立刻进入对应的集合；不需要先建表、再填表。**输入形态是节点，读取形态是表格**——这两种形态共用同一份数据。

## 4. 你的设计想法（记录）

- 每条节点都带自己的子属性：标签、日期、描述/注释。
- 属性不应该只躺在节点里，最后要能「组织起来变成数据库」。
- 交互上希望接近 Tana：打标签即获得该类型的字段，按类型聚合出表格。

## 5. 目标与非目标

**目标（第一版）**

1. 一条节点可以拥有任意多个命名属性，值至少支持：文本、日期、单选、引用另一条节点。
2. 可以定义「类型」（supertag）：一组固定字段 + 可选默认值；给节点打类型后字段自动出现。
3. 某个类型的所有实例可以在一个表格视图里查看、排序、筛选，并直接改单元格。
4. 以上能力不破坏现有：同步、撤销、镜像、锁定、Markdown 导出、MCP 工具、备份恢复。

**非目标（明确不做）**

- 不做多人协作/权限。
- 不做 AI 自动填字段（Tana 的 autofill 属于后话）。
- 不做公式列、rollup、跨库关联查询（第二版再议）。
- 不把界面做成 Excel：表格是「同一批节点的另一种看法」，不是独立工作表。

## 6. 数据模型：两个方案

### 方案 A：纯节点约定（不改服务端协议）

把类型、字段、字段值全部做成普通节点，靠约定认出来：

```
#Task                     ← 类型定义节点（行内标签就是它的名字）
  >status                 ← 字段定义
  >due
买牛奶                     ← 实例节点，文本里带 #Task
  >status: 待办            ← 字段值（子节点）
  >due: 2026-12-05
```

- 「哪些字段属于这个类型」写在 DO 的 `kv` 表里（已有 `kv(key,value)`），key 用保留前缀 `supertag/`，值是一段 JSON：`{fields:[{name,type,order,default}]}`。这样不用解析文本就能拿到 schema，也不会把手写内容误认成字段。
- 打标签 = 客户端生成一串 `insert` op（补默认字段子节点），走现有写入路径，服务端零改动。
- 表格 = 纯前端：按 `#Task` 筛出实例，按 kv 里的 schema 取列，从子节点读值。

**优点**：同步、撤销、备份、锁、镜像、导出全部复用，服务端一行不改；两三天能出原型。
**缺点**：字段值仍是「文本子节点」，类型信息靠解析 `>due: ` 前缀；用户能手滑改坏；字段改名要批量改文本；表格排序只能按字符串/解析后的值。

### 方案 B：属性表（一次性改协议）

新增三张表（都在 DO 的 sqlite 里，跟 `nodes` 同库同事务）：

```sql
CREATE TABLE supertags (        -- 类型定义
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  extendsId TEXT,               -- 预留继承
  createdAt INTEGER NOT NULL
);
CREATE TABLE supertag_fields (  -- 字段定义
  id TEXT PRIMARY KEY,
  supertagId TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,           -- text|date|number|select|ref
  options TEXT,                 -- select 的候选项，JSON
  ord INTEGER NOT NULL,
  defaultValue TEXT
);
CREATE TABLE node_tags (        -- 节点 → 类型
  nodeId TEXT NOT NULL,
  supertagId TEXT NOT NULL,
  PRIMARY KEY (nodeId, supertagId)
);
CREATE TABLE node_fields (      -- 字段值
  nodeId TEXT NOT NULL,
  fieldId TEXT NOT NULL,
  value TEXT,                   -- 统一存字符串，按 type 解释
  PRIMARY KEY (nodeId, fieldId)
);
```

**优点**：语义干净；能按字段建索引、排序、筛选；改名不动数据；未知类型可降级。
**缺点**：要改四处——① DO 迁移与查询；② wire schema（快照要带 supertags/fields，op 要能表达「改一个字段」）；③ 客户端解码与缓存；④ MCP 工具、导出、锁校验。

### 对比与建议

| | 方案 A | 方案 B |
|---|---|---|
| 服务端改动 | 无 | 迁移 + 快照 + op + MCP |
| 出原型时间 | 2–3 天 | 1–2 周 |
| 数据干净度 | 中（文本子节点） | 高（真字段） |
| 排序/筛选 | 解析后排序 | 直接按列 |
| 用户改坏的风险 | 有 | 无 |
| 老客户端兼容 | 天然兼容（只是节点） | 需宽松解码，否则整帧失败 |

**建议：A 做原型验证交互，B 做正式实现。** A 的数据可以无损迁移到 B（`>field: value` 解析成 `node_fields` 一行），所以 A 不是白做。

### 一条必须提前定的规矩：`kind` 不能直接扩

`kind` 在 wire schema 里是严格枚举（`src/data/wire-schema.ts:21`），加一个新值会让**老客户端整帧解码失败**（不是降级成圆点）。所以：

- 短期：类型信息走上面两张新表，不动 `kind`。
- 长期若要动 `kind`：先把解码改成「未知值 → null」，再谈加值。这条是硬前提。

## 7. 表视图：怎么算、怎么画、怎么改

### 7.1 数据来源

```
行 = 所有带 supertag X 的节点（node_tags 或行内 #X）
列 = supertag_fields（按 ord）
单元格 = node_fields(nodeId, fieldId).value
```

全部在客户端内存里算：`TreeIndex` 已有全量节点，加一次 `useMemo`（依赖 `seq`）即可。**不需要服务端查询**。

### 7.2 界面归属

- 入口：行内 `#Task` 点击 → 打开「类型页」；命令面板加「查看所有 #Task」。
- 形态：独立路由 `/supertag/<id>`（现有 `src/routes/` 已有 `/$nodeId`、`/today`、`/settings` 这类路由，照抄即可）。
- 表格：一行一个实例，第一列是节点文本（可点进去跳转），其余列是字段；列头可排序、可筛选，行可内联编辑。

### 7.3 编辑

改单元格 = 一次 `setField` op（方案 B）或一次子节点 update（方案 A）。都走现有 `mutations` → `/api/nodes` → DO 的路径，因此**同步、撤销、锁语义自动继承**。

### 7.4 性能上限

表格每次渲染遍历实例，成本 O(实例数 × 列数)。1,000 行 × 10 列在浏览器里是毫秒级；到 10,000 行需要虚拟滚动。当前真实数据量（几十条节点）远低于阈值，**先不做虚拟化**，但要按 `seq` 记忆化，避免每帧重算。

## 8. 与现有机制的接口（逐项确认过）

| 机制 | 影响 | 处理 |
|---|---|---|
| 同步 | 方案 A 零改动；方案 B 需扩快照与 op | B 阶段把 `supertags/fields` 放进快照，op 增 `setField` |
| 撤销 | 现有 undo 基于 op | 字段编辑也做成 op，自动可撤销 |
| 锁定 | `validateLockedWrite` 看 `locked` 与子树 | 字段值挂在锁定的节点下，天然被锁住 |
| 镜像 | 同一节点多处显示 | 表格里点开即跳转原节点；镜像行只读 |
| Markdown 导出 | `prefixFor()` 决定行首 | 字段默认导出为子节点 `>field: value`，不破坏往返 |
| 捕获（capture） | 快捷录入 | 第二版：`#Task` 捕获时自动补字段 |
| MCP 工具 | 现有 15 个工具 | 加 `list_typed_nodes` / `set_field`；只读优先 |
| 备份/恢复 | 快照 JSON | 方案 B 的表要进 `exportSnapshot`，否则恢复丢字段 |
| 迁移 | DO 的 append-only 迁移（ADR 0023） | 方案 B 加 v(N+1)，不改历史条目 |

## 9. 迁移路径（A → B）

1. A 阶段的数据形态：`kv["supertag/<typeId>"]` + 子节点 `>field: value`。
2. B 阶段一次性迁移脚本：读 kv 建 `supertags`/`supertag_fields`；遍历子节点解析 `>field: value` 建 `node_fields`；解析行内 `#Type` 建 `node_tags`。
3. 迁移在 DO 构造时执行一次，写 `meta` 标记；失败不阻断启动，只记录并在 `/health` 报 warn。
4. 迁移后旧文本子节点保留一个版本周期（便于回滚），之后由用户手动或定时任务清理。

## 10. 分阶段计划与验收

### S0 原型（2–3 天，方案 A）

- 范围：定义 `#Task`；打标签自动补 `>status` `>due` 两个字段；只读表格；按 due 排序。
- 验收：30 条假数据；表格行列正确；两个浏览器标签页改一条节点，表格 1 秒内更新；重启后数据还在；`tools/verify-p3.sh`、`verify-p4.sh` 仍全绿。

### S1 可用版（约 1 周，方案 B）

- 范围：`supertags`/`supertag_fields`/`node_tags`/`node_fields` 四张表；快照与 op 扩展；表格内联编辑（文本/日期/单选/引用）；字段增删改；排序、筛选。
- 验收：迁移在真库上跑通且可回滚；表格改一格 → 另一标签页 1 秒内看到；导出 Markdown 再导入不丢字段；`verify-p2/p3/p4` 全绿；新增 `tools/verify-supertag.sh`。

### S2 进阶（按需）

- extend 继承、可选字段、查询节点、标题表达式、捕获时自动补字段、MCP 读写字段。

## 11. 风险与未决问题

1. **标签双轨**：行内 `#Task` 与结构化 supertag 会混。建议：`#Task` 命中已定义类型时自动视为 supertag；未定义时仍是普通文本标签。这条要写进交互规范，否则用户会困惑。
2. **删除语义**：删类型不删实例（Tana 的规矩）。我们的实现要保证：删 `supertag` 只级联删 `supertag_fields`，`node_tags` 置空并由 UI 提示「这些节点失去了类型」。
3. **老客户端**：方案 B 的快照字段是**新增**的，老客户端会忽略；但 op 里出现未知 `type` 会让解码失败。因此新 op 必须先保证客户端宽松解码。
4. **性能**：属性表会让快照变大。当前几十条节点无所谓；上千条时要评估是否把 `node_fields` 单独拉取。
5. **上游升级**：方案 B 必然改 `worker/`，必须登记到 `docs/selfhost-perf.md` 的改动表，并在每次跟上游合并时按语义重放。

## 12. 附录

- 现有 schema 与迁移：`worker/outline-do.ts:222`（DDL）、`:214`（MIGRATIONS）
- 行渲染：`src/components/OutlineRow.tsx:473`
- 行内 token 与插件接口：`src/plugins/types.ts`、`src/plugins/registry.ts`
- 行内标签：`src/plugins/tags/`
- 嵌入（现有的「换一种长相」）：`src/plugins/embeds/index.tsx:121`
- Markdown 往返：`src/data/markdown.ts:29`、`src/data/markdown-import.ts`
- 同步协议：`src/data/wire-schema.ts`、`worker/outline-do.ts:1104`
- 自托管底座与实测：`docs/selfhost-perf.md`、`docs/deploy.md`、`docs/selfhost-p1-gaps.md`
- Tana 官方文档：`https://outliner.tana.inc/learn/features/supertags`
