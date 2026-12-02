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

## 已知小毛病

- 首屏有一次极短的英文闪现（overlay 是 `defer` 脚本，React 挂载后才替换）。
- 词典没收录的新文案会保持英文，不会报错。用 `window.__dotflowyI18n.stats` 看命中率。
- 中文走系统字体回退；overlay 会补一个 CJK 字体栈（Geist 仍在前，只影响汉字）。
