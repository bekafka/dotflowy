/**
 * `/__align` — a page that reports, on the device that opens it, where the
 * bullet dot lands versus the first line's ink.
 *
 * Why it exists: the bullet's optical alignment is a fixed px offset (ADR 0029),
 * so whether it lands depends on the browser's font metrics and on which
 * `@media (pointer: coarse)` block won. Both measured within a pixel in
 * Chromium; the same CSS reads several px off on iOS. Rather than guess a number
 * for one phone, this page prints the numbers from the device itself.
 *
 * It measures twice:
 *   1. inside a same-origin iframe of the real app — the app's own rows, JS,
 *      stylesheet and webfonts, so these are the numbers the user sees;
 *   2. on a set of bare rows rendered with the app's stylesheet but no app JS —
 *      the same geometry without hydration rewrites or a loaded webfont, which
 *      tells us whether a webfont/font-fallback is what moves the ink.
 *
 * Gated behind HOST_ALIGN_DEBUG=1 (host/main.ts); no auth, no data.
 */

interface ProbeRow {
  kind: string;
  text: string;
}

const BARE_ROWS: ProbeRow[] = [
  { kind: "cjk", text: "叭叭叭" },
  { kind: "cjk", text: "中文对齐测试中文" },
  { kind: "latin", text: "ABCD sfsfs" },
  { kind: "latin", text: "Welcome to Dotflowy" },
  { kind: "latin", text: "Tab indents, Enter splits" },
  { kind: "empty", text: "" },
];

function rowMarkup(row: ProbeRow): string {
  return (
    `<div class="outline-row" data-faded="false" data-context="false" data-kind="${row.kind}">` +
    `<button type="button" class="collapse-toggle touch-hitbox" aria-label="Collapse" aria-expanded="true" tabindex="-1"></button>` +
    `<button type="button" class="bullet touch-hitbox" aria-label="Zoom in"><span class="bullet-dot"></span></button>` +
    `<div class="row-body"><span class="node-text" contenteditable="false">${row.text}</span></div>` +
    `</div>`
  );
}

export function alignDebugHtml(cssHref: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>align</title>
<link rel="stylesheet" href="${cssHref}">
<style>
  body { margin: 0; padding: 12px; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; background: #fff; color: #111; }
  h1 { font-size: 14px; margin: 0 0 6px; }
  h2 { font-size: 12px; margin: 14px 0 4px; text-transform: uppercase; letter-spacing: .06em; color: #666; }
  #env, #app-out, #bare-out { white-space: pre-wrap; word-break: break-word; }
  #app { width: 100%; height: 60vh; border: 1px solid #ddd; border-radius: 8px; background: #fff; }
  .ok { color: #0a7a2f; }
  .bad { color: #b00020; }
  #bare { overflow: hidden; height: 0; }
</style>
</head>
<body>
<h1>bullet / text alignment probe</h1>
<div id="env">measuring…</div>

<h2>inside the real app (iframe)</h2>
<iframe id="app" src="/"></iframe>
<div id="app-out">waiting for rows…</div>

<h2>bare rows, app stylesheet only</h2>
<div id="bare">${BARE_ROWS.map(rowMarkup).join("")}</div>
<div id="bare-out">measuring…</div>

<script>
(() => {
  const env = {
    coarse: matchMedia("(pointer: coarse)").matches,
    hoverNone: matchMedia("(hover: none)").matches,
    dpr: devicePixelRatio,
    viewport: innerWidth + "x" + innerHeight,
    lineBox: getComputedStyle(document.documentElement).getPropertyValue("--reading-line-box").trim(),
    font: getComputedStyle(document.documentElement).getPropertyValue("--reading-font-size").trim(),
    ua: navigator.userAgent,
    platform: navigator.userAgentData ? navigator.userAgentData.platform : "",
  };
  document.getElementById("env").textContent =
    "pointer:coarse=" + env.coarse + "  hover:none=" + env.hoverNone + "  dpr=" + env.dpr +
    "  viewport=" + env.viewport + "\\n--reading-line-box=" + env.lineBox +
    "  --reading-font-size=" + env.font + "\\nua=" + env.ua;

  /** Measures every .outline-row inside a document that has the app's CSS. */
  function measure(doc, win, limit) {
    const canvas = doc.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const rows = [];
    const withText = [...doc.querySelectorAll(".outline-row")].filter(
      (row) => (row.querySelector(".node-text")?.textContent ?? "").trim().length > 0,
    );
    const all = (withText.length ? withText : [...doc.querySelectorAll(".outline-row")]).slice(0, limit);
    for (const row of all) {
      const text = row.querySelector(".node-text");
      const bullet = row.querySelector(".bullet");
      const dot = row.querySelector(".bullet-dot");
      if (!text || !bullet) continue;
      const tcs = win.getComputedStyle(text);
      const bcs = win.getComputedStyle(bullet);
      const fontSize = parseFloat(tcs.fontSize);
      const lineHeight = tcs.lineHeight === "normal" ? fontSize * 1.2 : parseFloat(tcs.lineHeight);
      const paddingTop = parseFloat(tcs.paddingTop);
      const content = (text.textContent ?? "").trim();
      ctx.font = tcs.fontStyle + " " + tcs.fontWeight + " " + fontSize + "px " + tcs.fontFamily;
      const m = ctx.measureText(content || "A");
      const fontBox = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent;
      const halfLeading = (lineHeight - fontBox) / 2;
      const textTop = text.getBoundingClientRect().top;
      const baseline = textTop + paddingTop + halfLeading + m.fontBoundingBoxAscent;
      const inkCenter = baseline + (m.actualBoundingBoxDescent - m.actualBoundingBoxAscent) / 2;
      const dotRect = dot ? dot.getBoundingClientRect() : null;
      const bulletRect = bullet.getBoundingClientRect();
      rows.push({
        kind: row.dataset.kind || "",
        text: content.slice(0, 14),
        font: fontSize + "/" + lineHeight,
        family: tcs.fontFamily.split(",")[0],
        marginTop: bcs.marginTop,
        box: +bulletRect.height.toFixed(2),
        dot: dotRect ? +dotRect.height.toFixed(2) : 0,
        dotCenter: dotRect ? +(dotRect.top + dotRect.height / 2).toFixed(2) : 0,
        inkCenter: +inkCenter.toFixed(2),
        baseline: +baseline.toFixed(2),
        fontBox: +fontBox.toFixed(2),
        delta: dotRect ? +((dotRect.top + dotRect.height / 2) - inkCenter).toFixed(2) : 0,
      });
    }
    return rows;
  }

  function format(rows) {
    if (!rows.length) return "no rows";
    return rows
      .map((r) =>
        (r.kind + "        ").slice(0, 8) +
        ("mt=" + r.marginTop).padEnd(12) +
        ("box=" + r.box).padEnd(9) +
        ("dot=" + r.dot).padEnd(8) +
        ("dotCy=" + r.dotCenter).padEnd(12) +
        ("inkCy=" + r.inkCenter).padEnd(12) +
        ("delta=" + r.delta + "px").padEnd(14) +
        (Math.abs(r.delta) <= 1.5 ? "ok" : "OFF"))
      .join("\\n");
  }

  document.getElementById("bare-out").textContent = format(measure(document, window, 6));

  const frame = document.getElementById("app");
  const out = document.getElementById("app-out");
  let done = false;
  const tick = () => {
    if (done) return;
    const doc = frame.contentDocument;
    if (doc && doc.querySelector(".outline-row .node-text")) {
      done = true;
      const win = frame.contentWindow;
      const rows = measure(doc, win, 8);
      const geist = win.document.fonts ? win.document.fonts.check('17px "Geist Variable"') : null;
      out.textContent =
        "geist loaded in app: " + geist + "\\n" +
        format(rows) +
        "\\n\\nrows measured: " + rows.length;
      window.__align = { env, app: rows };
    } else if (Date.now() - t0 > 12000) {
      out.textContent = "app did not render rows (not signed in?) — open the app first, then reload this page";
    } else {
      setTimeout(tick, 400);
    }
  };
  const t0 = Date.now();
  frame.addEventListener("load", tick);
  tick();
})();
</script>
</body>
</html>`;
}
