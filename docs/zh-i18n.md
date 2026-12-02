# 中文界面（B 方案：注入式词典）

不改上游任何一行代码，`git diff upstream/main -- src worker` 保持为空。宿主在返回
`index.html` 时插入一个覆盖层脚本，脚本按词典替换 DOM 里的英文文案。

```
zh/
  dict.json   词典：短语精确匹配 + 少量正则
  overlay.js  覆盖层：遍历 DOM、翻译、MutationObserver 跟踪 React 渲染
host/i18n.ts  宿主侧：读文件、注入 <script> 与 <html lang>、提供 /__i18n/*
host/assets.ts 命中 text/html 时调用 i18n.inject(...)
```

## 开启

`.env.local` 里加一行：

```
HOST_LOCALE=zh-CN
```

可选 `HOST_LOCALE_DIR=zh` 指向别的词典目录。不设 `HOST_LOCALE` 时行为与上游完全一致。
词典文件名固定 `dict.json`，脚本名固定 `overlay.js`。

## 词典格式

```json
{
  "lang": "zh-CN",
  "phrases": { "Sign in": "登录", "Import…": "导入…" },
  "patterns": [{ "pattern": "^(\\d+) nodes? selected$", "replace": "$1 个节点已选中" }]
}
```

- 键是**界面上看到的原文**，可以直接从截图里抄；加载时会归一化（`…` → `...`、连续空白压成一个、去首尾空格），所以 `Import…` 和 `Import...` 等价。
- 先精确匹配，再忽略大小写，最后按顺序试正则。
- 正则的替换串里可以用 `{1}` 表示「把第 1 个捕获组当成短语再翻译一次」（查不到就原样填回），
  `$1` 则填原始文本。命令面板里全是模板拼出来的标签（`Theme: ${label}`、`Turn ${on|off} ${name}`、
  `Empty days: ${mode}`），靠这个就不用把每个组合都写死：一条
  `{"pattern":"^Turn (on|off) (.+)$","replace":"{1}{2}"}` 配 `on`/`off` 和各个功能名的短语即可。
- 支持 `<title>`，以及 `placeholder/title/alt/aria-label/aria-description/aria-placeholder` 这些属性。
- 改完 `dict.json` 直接刷新页面即可生效（宿主按 mtime 重读，不用重启进程、不用重新构建）。

## 边界（重要）

- **用户内容绝不翻译。** `overlay.js` 的 `SKIP_SELECTOR` 跳过 `[data-node-id]`、`.node-text`、
  `.outline-node`、`[contenteditable]`、`code/pre`、表单控件等。自己写的英文笔记、日期 chip、
  标签都保持原样——这是原型阶段踩过的坑：第一版把大纲里的「This week · Nov 30–Dec 6」
  翻成了「本月 · 11月30日–12月6日」，等于改了用户数据。
- `privacy` / `terms` 等法务长文保持英文：句子长、含内联链接、会随上游更新，机翻有法律风险。
- 邮件、MCP 工具描述、服务端错误文案不在覆盖层范围内（那些走服务端渲染，需要改 worker，
  与本方案「零上游 diff」的目标冲突）。

## 补词典的流程

词典不是手抄截图，而是从源码与真实页面两边对账：

```bash
bun tools/i18n-candidates.ts > /tmp/candidates.json   # 扫 src/ worker/ 里还没收录的英文
# 把 /tmp/candidates.json 的 missing 列表翻译成 { "原文": "译文" }，存成 /tmp/i18n-out-<组>.json
bun tools/i18n-merge.ts /tmp/i18n-out-<组>.json        # 只接受候选清单里的键，防拼写错
```

`tools/i18n-merge.ts` 会打印 `{added, replaced, passthrough, unknown, total}`；`unknown` 必须为 0，
否则是键写错了（归一化后仍对不上）。翻译完成后用真实浏览器收口：

```bash
# 扫：每页未翻译的文本与属性，含手风琴、slash 菜单、admin 页
BASE=http://127.0.0.1:8901 EMAIL=… PASSWORD=… ADMIN=1 CHROME=/usr/bin/chromium bun tools/i18n-scan.mjs
# 看：截图（slash 菜单 / 设置页 / 登录页），文本扫描判断不了的排版问题
BASE=http://127.0.0.1:8901 EMAIL=… PASSWORD=… CHROME=/usr/bin/chromium SHOT=/tmp/shots bun tools/i18n-shots.mjs
```

两个脚本都要求 `executablePath` 指向机器上真实存在的 chromium（仓库锁的版本号常与已装版本不符），
并且不要用 `waitUntil:"networkidle"`——`/api/sync` 是长连接，永远不会 idle。

写扫描脚本时注意：`page.evaluate` 里的函数会被序列化，模块级常量在页面里不存在，必须在函数内部
重新声明。

## 当前覆盖（2026-12-02）

- 词典 970 条短语 + 19 条正则；登录页、设置页、每日笔记、demo、slash 菜单、admin 五个页面
  扫描后的残留只剩：品牌名 `Dotflowy`、用户邮箱、node 用量计数里的 `of`，以及日期文本
  （`December 2026`、`Wednesday, December 2, 2026`、`Nov 30–Dec 6`——应用用英文 `Intl`
  渲染，属内容区，故意不翻）。
- 法务页（`/privacy`、`/terms`）按上面的边界保持英文。

## 已知小毛病

- 首屏有一次极短的英文闪现（overlay 是 `defer` 脚本，React 挂载后才替换）。
- 词典没收录的新文案会保持英文，不会报错。用 `window.__dotflowyI18n.stats` 看命中率。
- 中文走系统字体回退；overlay 会补一个 CJK 字体栈（Geist 仍在前，只影响汉字）。
