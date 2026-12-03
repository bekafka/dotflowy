/**
 * `/__align2` — pick the bullet offset by eye, on the device that shows it.
 *
 * The automatic calibration in host/dot-align.ts measures ink pixels, which is
 * exact for the canvas but can disagree with what the compositor paints in the
 * app (webfont vs fallback, subpixel positioning). Rather than argue with it,
 * this page loads the real app in a same-origin iframe, removes the automatic
 * shift, and lets the user step the offset until the dot sits on the text line.
 * The chosen value is what a per-device constant should be.
 *
 * Gated behind HOST_ALIGN_DEBUG=1, like /__align.
 */
export function alignPickerHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>dot offset</title>
<style>
  body { margin: 0; font: 13px/1.4 -apple-system, ui-sans-serif, system-ui, sans-serif; background: #fff; color: #111; }
  header { position: sticky; top: 0; z-index: 2; background: #fff; border-bottom: 1px solid #e5e5e5; padding: 8px 10px; }
  h1 { font-size: 13px; margin: 0 0 6px; font-weight: 600; }
  .hint { color: #666; font-size: 11px; margin-bottom: 8px; }
  .row { display: flex; flex-wrap: wrap; gap: 6px; }
  button { font: 13px/1 inherit; min-width: 44px; padding: 9px 0; border-radius: 8px; border: 1px solid #ccc; background: #f7f7f8; }
  button.on { background: #111; color: #fff; border-color: #111; }
  .value { font: 600 20px/1 ui-monospace, monospace; margin-top: 8px; }
  .value small { font-weight: 400; font-size: 11px; color: #666; }
  iframe { display: block; width: 100%; height: calc(100vh - 190px); border: 0; }
</style>
</head>
<body>
<header>
  <h1>圆点上下位置微调</h1>
  <div class="hint">点数字让圆点与文字落在同一水平线。「负数 = 圆点往下，正数 = 圆点往上」</div>
  <div class="row" id="steps"></div>
  <div class="value"><span id="cur">0</span> <small>px（自动校准已暂时关闭）</small></div>
</header>
<iframe id="app" src="/"></iframe>
<script>
(() => {
  const steps = [-6, -5, -4, -3, -2, -1, -0.5, 0, 0.5, 1, 2, 3, 4, 5, 6];
  const app = document.getElementById("app");
  const cur = document.getElementById("cur");
  let value = Number(new URLSearchParams(location.search).get("s") ?? 0) || 0;
  let styleEl = null;
  let doc = null;

  function rule(v) {
    return (
      ".outline-row .bullet,.outline-row .checkbox{margin-top:calc(var(--reading-line-box)/2 - 4.25px - " + v + "px) !important}" +
      "@media (pointer:coarse){.outline-row .bullet{margin-top:calc(var(--reading-line-box)/2 - 8.25px - " + v + "px) !important}}"
    );
  }

  function apply(v) {
    value = v;
    cur.textContent = String(v);
    for (const b of document.querySelectorAll("#steps button")) b.classList.toggle("on", Number(b.dataset.v) === v);
    if (doc) styleEl.textContent = rule(v);
  }

  function attach() {
    doc = app.contentDocument;
    if (!doc || !doc.querySelector(".outline-row")) return false;
    // The automatic calibration must be off for the eye to judge a raw offset.
    doc.getElementById("selfhost-dot-align")?.remove();
    const root = doc.documentElement;
    root.style.setProperty("--dot-shift", "0px");
    styleEl = doc.getElementById("picker-style");
    if (!styleEl) {
      styleEl = doc.createElement("style");
      styleEl.id = "picker-style";
      doc.head.appendChild(styleEl);
    }
    apply(value);
    return true;
  }

  const box = document.getElementById("steps");
  for (const v of steps) {
    const b = document.createElement("button");
    b.textContent = v > 0 ? "+" + v : String(v);
    b.dataset.v = String(v);
    b.onclick = () => apply(v);
    box.appendChild(b);
  }

  app.addEventListener("load", () => {
    if (!attach()) setTimeout(attach, 400);
  });
  if (!attach()) setTimeout(attach, 600);
})();
</script>
</body>
</html>`;
}
