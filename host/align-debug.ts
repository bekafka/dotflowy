/**
 * `/__align` — the device-side answer to "the bullet sits off the text line".
 *
 * Where the number comes from: the bullet's offset is a constant (ADR 0029) that
 * assumes the first line's ink centre sits at a fixed distance below the line box
 * top. That holds in the build box's Chromium (delta ≤ 0.75px) and fails on the
 * reporter's devices (delta 1.75–5.44px, CJK worse than Latin), so the constant
 * itself is wrong for some font stacks: `measureText` reports ink heights that
 * do not match where the compositor paints the glyphs.
 *
 * So this page does not trust metrics. It renders the row's own first line into
 * a canvas at the row's own font and reads the painted ink rows back as pixels,
 * then reports and — with the button or automatically — applies the resulting
 * shift as an inline `margin-top` so the dot can be seen landing on the text.
 *
 * Two sections, because they answer different questions:
 *   · inside a same-origin iframe of the real app: the app's rows, JS, stylesheet
 *     and webfonts — these are the numbers the user sees;
 *   · bare rows with the app stylesheet and no app JS: the same geometry without
 *     hydration or a loaded webfont, which is what tells webfont vs fallback.
 *
 * Gated behind HOST_ALIGN_DEBUG=1 (host/main.ts). No auth, no data.
 */

const BARE_ROWS: { kind: string; text: string }[] = [
  { kind: "cjk", text: "叭叭叭" },
  { kind: "cjk", text: "中文对齐测试中文" },
  { kind: "latin", text: "ABCD sfsfs" },
  { kind: "latin", text: "Welcome to Dotflowy" },
  { kind: "latin", text: "Tab indents, Enter splits" },
  { kind: "empty", text: "" },
];

function rowMarkup(row: { kind: string; text: string }): string {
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
  h2 { font-size: 11px; margin: 14px 0 4px; text-transform: uppercase; letter-spacing: .06em; color: #666; }
  pre { margin: 0; white-space: pre-wrap; word-break: break-word; }
  #app { width: 100%; height: 52vh; border: 1px solid #ddd; border-radius: 8px; background: #fff; }
  #bare { height: 0; overflow: hidden; }
  button.cal { font: 12px/1.4 inherit; padding: 6px 10px; border-radius: 6px; border: 1px solid #bbb; background: #f6f6f7; }
</style>
</head>
<body>
<h1>bullet / text alignment probe</h1>
<pre id="env">measuring…</pre>

<h2>inside the real app (iframe)</h2>
<iframe id="app" src="/"></iframe>
<pre id="app-out">waiting for rows…</pre>

<h2>bare rows, app stylesheet only</h2>
<div id="bare">${BARE_ROWS.map(rowMarkup).join("")}</div>
<pre id="bare-out">measuring…</pre>

<script>
(() => {
  const env = {
    coarse: matchMedia("(pointer: coarse)").matches,
    hoverNone: matchMedia("(hover: none)").matches,
    dpr: devicePixelRatio,
    viewport: innerWidth + "x" + innerHeight,
    lineBox: getComputedStyle(document.documentElement).getPropertyValue("--reading-line-box").trim(),
    fontSize: getComputedStyle(document.documentElement).getPropertyValue("--reading-font-size").trim(),
  };
  document.getElementById("env").textContent =
    "pointer:coarse=" + env.coarse + "  hover:none=" + env.hoverNone + "  dpr=" + env.dpr +
    "  viewport=" + env.viewport +
    "\\n--reading-line-box=" + env.lineBox + "  --reading-font-size=" + env.fontSize +
    "\\nua=" + navigator.userAgent;

  const inkCache = new Map();

  /** Painted ink centre of the text, as an offset below the baseline, in px.
   *  Rendering into a canvas and scanning alpha gives the glyph extent the
   *  rasteriser actually produces — measureText's bounding boxes do not. */
  function paintedInkOffset(doc, font, text) {
    const key = font + "\\u0000" + text;
    const hit = inkCache.get(key);
    if (hit !== undefined) return hit;
    const canvas = doc.createElement("canvas");
    canvas.width = 512;
    canvas.height = 96;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.font = font;
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#000";
    ctx.fillText(text, 8, 56);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let top = -1, bottom = -1;
    for (let y = 0; y < canvas.height; y++) {
      let rowHasInk = false;
      for (let x = 0; x < canvas.width; x++) {
        if (data[(y * canvas.width + x) * 4 + 3] > 24) { rowHasInk = true; break; }
      }
      if (rowHasInk) { if (top < 0) top = y; bottom = y; }
    }
    const offset = top < 0 ? null : (top + bottom) / 2 - 56;
    inkCache.set(key, offset);
    return offset;
  }

  const hasCjk = (text) => /[\\u3400-\\u9FFF\\uF900-\\uFAFF\\u3000-\\u303F\\uFF00-\\uFFEF]/.test(text);

  /** Measures every row: box geometry from the DOM, ink from painted pixels. */
  function measure(doc, win, limit) {
    const rows = [];
    const withText = [...doc.querySelectorAll(".outline-row")].filter(
      (row) => (row.querySelector(".node-text")?.textContent ?? "").trim().length > 0,
    );
    const all = (withText.length ? withText : [...doc.querySelectorAll(".outline-row")]).slice(0, limit);
    for (const row of all) {
      const text = row.querySelector(".node-text");
      const bullet = row.querySelector(".bullet");
      const dot = row.querySelector(".bullet-dot");
      if (!text || !bullet || !dot) continue;
      const tcs = win.getComputedStyle(text);
      const bcs = win.getComputedStyle(bullet);
      const fontSize = parseFloat(tcs.fontSize);
      const lineHeight = tcs.lineHeight === "normal" ? fontSize * 1.2 : parseFloat(tcs.lineHeight);
      const paddingTop = parseFloat(tcs.paddingTop);
      const content = (text.textContent ?? "").trim();
      const font = tcs.fontStyle + " " + tcs.fontWeight + " " + fontSize + "px " + tcs.fontFamily;
      const inkOffset = paintedInkOffset(doc, font, content || "A");
      // Baseline placement still comes from metrics: with a fixed line-height the
      // strut of the first available font decides it, and that part is reliable.
      const probe = doc.createElement("canvas").getContext("2d");
      probe.font = font;
      const m = probe.measureText(content || "A");
      const fontBox = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent;
      const textTop = text.getBoundingClientRect().top;
      const baseline = textTop + paddingTop + (lineHeight - fontBox) / 2 + m.fontBoundingBoxAscent;
      const inkCenter = inkOffset === null ? baseline : baseline + inkOffset;
      const dotRect = dot.getBoundingClientRect();
      const bulletRect = bullet.getBoundingClientRect();
      rows.push({
        kind: row.dataset.kind || (hasCjk(content) ? "cjk" : content ? "latin" : "empty"),
        text: content.slice(0, 14),
        font: fontSize + "/" + lineHeight,
        family: tcs.fontFamily.split(",")[0],
        marginTop: bcs.marginTop,
        box: +bulletRect.height.toFixed(2),
        dot: +dotRect.height.toFixed(2),
        dotCenter: +(dotRect.top + dotRect.height / 2).toFixed(2),
        baseline: +baseline.toFixed(2),
        inkOffset: inkOffset === null ? null : +inkOffset.toFixed(2),
        inkCenter: +inkCenter.toFixed(2),
        delta: +((dotRect.top + dotRect.height / 2) - inkCenter).toFixed(2),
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
        ("font=" + r.font).padEnd(11) +
        ("inkOff=" + r.inkOffset).padEnd(12) +
        ("delta=" + r.delta + "px").padEnd(14) +
        (Math.abs(r.delta) <= 1.5 ? "ok" : "OFF"))
      .join("\\n");
  }

  /** Applies shift px (positive = move the dot up) to every bullet in that document. */
  function applyShift(doc, win, shift) {
    let touched = 0;
    for (const bullet of doc.querySelectorAll(".outline-row .bullet")) {
      const current = parseFloat(win.getComputedStyle(bullet).marginTop) || 0;
      bullet.style.marginTop = (current - shift).toFixed(2) + "px";
      touched += 1;
    }
    return touched;
  }

  /** Median delta per kind, so one stray row cannot set the shift. */
  function shiftsByKind(rows) {
    const groups = new Map();
    for (const row of rows) {
      if (row.inkOffset === null) continue;
      if (!groups.has(row.kind)) groups.set(row.kind, []);
      groups.get(row.kind).push(row.delta);
    }
    const out = {};
    for (const [kind, list] of groups) {
      list.sort((a, b) => a - b);
      out[kind] = +list[Math.floor(list.length / 2)].toFixed(2);
    }
    return out;
  }

  // ---- in-app ----------------------------------------------------------
  const frame = document.getElementById("app");
  const appOut = document.getElementById("app-out");
  let appDone = false;
  function measureApp() {
    const doc = frame.contentDocument;
    if (!doc || !doc.querySelector(".outline-row .node-text")) return false;
    const win = frame.contentWindow;
    const before = measure(doc, win, 8);
    const shifts = shiftsByKind(before);
    // The app's rows are mostly one script; shifting per kind keeps mixed docs
    // honest, but a single global value is what a build-time constant can do.
    const shift = Object.values(shifts).sort((a, b) => Math.abs(b) - Math.abs(a))[0] ?? 0;
    const touched = applyShift(doc, win, shift);
    const after = measure(doc, win, 8);
    appOut.textContent =
      "shifts by kind: " + JSON.stringify(shifts) + "\\n" +
      "applied shift = " + shift + "px to " + touched + " bullets\\n\\n" +
      "before:\\n" + format(before) + "\\n\\nafter:\\n" + format(after);
    window.__align = { env, before, after, shifts, shift };
    return true;
  }
  frame.addEventListener("load", () => {
    if (!appDone) appDone = measureApp();
  });
  const t0 = Date.now();
  const tick = () => {
    if (appDone) return;
    if (measureApp()) { appDone = true; return; }
    if (Date.now() - t0 > 15000) {
      appOut.textContent = "app did not render rows (not signed in?) — sign in, then reload";
      return;
    }
    setTimeout(tick, 400);
  };
  setTimeout(tick, 600);

  // ---- bare rows -------------------------------------------------------
  const bareBefore = measure(document, window, 6);
  const bareShifts = shiftsByKind(bareBefore);
  const bareShift = Object.values(bareShifts).sort((a, b) => Math.abs(b) - Math.abs(a))[0] ?? 0;
  applyShift(document, window, bareShift);
  const bareAfter = measure(document, window, 6);
  document.getElementById("bare-out").textContent =
    "shifts by kind: " + JSON.stringify(bareShifts) + "   applied " + bareShift + "px\\n\\n" +
    "before:\\n" + format(bareBefore) + "\\n\\nafter:\\n" + format(bareAfter);
})();
</script>
</body>
</html>`;
}
