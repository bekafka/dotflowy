# Dotflowy 中文化调研

记录时间：2026-12-02。**结论：暂缓，先不动手。** 这份文档只回答「难度多大、有没有插槽、有哪几条路」，不包含实施方案。

## 一、结论

- 技术上不难，难在两处：**代码里没有任何 i18n 预留**，文案散在 152 个 `.tsx` 里；以及一改就是几百个文件，和「跟上游保持零 diff」的策略正面冲突。
- **插件系统用不上**。它是内容编辑器扩展（行内 token、插槽、斜杠命令、快捷键），核心界面文案不在任何 seam 上。
- 真要做的推荐顺序：注入式词典（零核心改动）> 只翻高频路径 > 正经 i18n 框架。

## 二、现状证据（2026-12-02，上游 3.18.1 / 本地 selfhost 分支）

| 事实 | 位置 / 数据 |
|---|---|
| 没有任何 i18n 依赖、locale 文件或翻译表 | `package.json` 无 `i18next`/`lingui`/`intl-messageformat` 等；全仓库搜 `i18n`/`locale` 只命中 `localeCompare` |
| 语言属性写死英文 | `src/routes/__root.tsx:328` `<html lang="en" className="[scrollbar-gutter:stable]">` |
| 前端 UI 文案体量 | 启发式扫描 332 个源文件：JSX 文本 396 处、`placeholder`/`aria-label`/`title`/`alt` 187 处、toast/错误提示 25 处，合计 **608 处候选**；多行 JSX、三元表达式、消息数组未算全，实际约 **800–1000** 条 |
| 最重的单文件 | `src/routes/settings.tsx` 1723 行、79 处；其后 `src/components/capture-keys-dialog.tsx` 31、`src/components/stream-setup-dialog.tsx` 29、`src/components/node-switcher.tsx` 27 |
| 唯一真正的「预留」：日期 | 51 处 `Intl.*` / `toLocale*` 的 locale 参数都是 `undefined`，跟随浏览器语言；中文浏览器下日期已经是中文，要改的只是写死的 `Today`/`Tomorrow`/周几 |
| 服务端文案 | 80–120 条：`worker/auth.ts:136` 重置密码、`worker/auth.ts:152` 验证邮箱、`worker/welcome-email.ts`、`worker/announce.ts:45`、`worker/api-key-reminders.ts:59`、邀请与反馈回复、MCP 工具描述与错误（`-32001 Agent access requires Pro or Founding` 这类） |
| 自然语言日期解析 | `src/data/parse-go-to-date.ts` 319 行 + `src/data/date-links.ts` 767 行，词表是 `today`/`tomorrow`/`next monday`；中文要另立词表 + 测试 |
| 构建链 | 客户端 `vite build`（`package.json` 的 `build` 走 `scripts/heavy-lane.ts vite build`），产出 `dist/client`；宿主只打包 worker（`host/build.ts`） |
| 我们唯一的注入点 | `host/assets.ts:77` 每次请求都从磁盘读 `dist/client/index.html` 再返回 —— 中文化脚本可以在这里注入，既不用改 `src/`，也不用重编 client |

## 三、三条路线

| | 做法 | 改动量 | 每次追上游的成本 | 能得到什么 |
|---|---|---|---|---|
| A | 正经 i18n（`react-i18next` 或 Lingui）：文案抽 key，设置里加语言项 | 150+ 文件 | 高：每季度 merge 都要重解冲突 | 运行时可切中英、可对外发布 |
| B | 注入式词典：`host/assets.ts` 往 HTML 里插一段脚本，用 `MutationObserver` 把英文文本节点与 `placeholder`/`title`/`aria-label`/`alt` 按字典替换 | 0 个上游文件（只加 `zh/` 目录 + 注入一处） | 零：上游改了英文，补字典即可 | 只有中文，无切换 |
| C | 只翻高频路径（设置页、菜单、空状态、按钮） | 十几处手工改 | 低 | 半中半英 |

B 的明确短板：拼接句（`{n} nodes selected`）和复数要正则特判；代码块、`contenteditable`、输入框 value 必须跳过；React 有时会重设英文，观察器要能收敛（同一节点反复替换不抖动）。

## 四、插件系统为什么帮不上忙

- 插件是**编译期静态注册**：`src/plugins/index.ts` 里一个手写数组 `plugins: PluginDef[]`，加插件 = 加一个文件夹 + 一行 import。不是运行时加载，也没有 init / 生命周期钩子（想在启动时装翻译器只能靠模块导入副作用，违反其声明式约定）。
- seam 清单（`src/plugins/types.ts`）：A 行内 token/widget、B 委托交互、C `/` 斜杠命令、D 每行快捷键、F 节点插槽 + header/subheader 插槽、H 光标补全菜单、I 粘贴/自动格式、J 搜索提供者、过滤器算子、视图流、全局动作。**全部是「一颗子弹里面能多出什么」，核心 chrome（设置页、对话框、空状态、错误提示、命令面板标签）不在任何 seam 上。**
- 插件真正的用处是中文化**之后**的加法：`@明天` token、`/今天` 命令、`is:待办` 过滤器关键词、header 上的中英开关。顺序不能反。

## 五、如果动手，工作量（B 方案）

1. 原型半天：注入脚本 + 字典骨架，覆盖侧栏/菜单/设置 30 条，先看观感。
2. 主流程 2–3 天：设置页、命令面板、快捷键、对话框、空状态、错误提示，约 600–800 条。
3. 排版 1 天：CJK 字体栈、行高、编辑器行宽；`<html lang="zh-CN">`、`document.title`、日期词表。
4. 服务端文案按需 1 天：邮件模板 + MCP 工具描述。
5. 中文自然语言日期 1–2 天（独立可并行）。

A 方案约 2–3 周，且之后每季度合并上游持续付费。

## 六、什么时候再考虑

满足下面任意两条再启动：

- 中文化不再是「给自己看」，要给不读英文的人用（→ 直接选 A，别用 B 将就）。
- 上游连续两个版本没有大改核心 UI（冲突窗口小）。
- 已经决定长期跟上游（P6 的每季度流程跑顺了两轮以上）。

## 七、这次统计怎么复现

启发式脚本（未入库，放在 `/tmp/strcount.ts`）：遍历 `src/**/*.{ts,tsx}`（排除 `*.test.*`），正则统计三类候选 —— `>...<` 之间的 JSX 文本、`placeholder|aria-label|title|alt|aria-description|label="..."`、`toast|notify|showToast|setError|setMessage|setStatus("...")`。它只用于量级判断，不能当抽取工具。
