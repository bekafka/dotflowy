/**
 * Dot alignment, measured on the device instead of assumed.
 *
 * ADR 0029 puts the bullet on the text's optical centre with a fixed px offset
 * (`--reading-line-box / 2 - K`). That works only if the painted ink centre sits
 * a fixed distance below the line box top — true in the build box's Chromium
 * (delta ≤ 0.75px) and false on the reporter's devices, where the same CSS reads
 * 1.75–5.44px off and CJK is worse than Latin: `measureText`'s bounding boxes
 * are not where the rasteriser puts the glyphs for every fallback font.
 *
 * So this script paints the row's own first line into a canvas at the row's own
 * font, scans the alpha channel for the real ink extent, and shifts the bullets
 * by the median error. It ships as an injected overlay (no upstream diff): it
 * adds one <style> rule that reads `--dot-shift`, and writes that variable.
 *
 * Cost: one canvas rasterisation per distinct font signature (cached), once per
 * page load and again after webfonts settle. Cleared by `HOST_DOT_ALIGN=0`.
 */
export const DOT_ALIGN_JS = String.raw`
(() => {
  if (window.__dotflowyDotAlign || location.pathname === "/__align") return;
  window.__dotflowyDotAlign = true;

  // The override repeats upstream's K constants (ADR 0029). Same values, plus
  // the measured shift; injected last so it wins without touching src/styles.css.
  const css = ` + "`" + `
    .outline-row .bullet,
    .outline-row .checkbox {
      margin-top: calc(var(--reading-line-box) / 2 - 4.25px - var(--dot-shift, 0px)) !important;
    }
    @media (pointer: coarse) {
      .outline-row .bullet {
        margin-top: calc(var(--reading-line-box) / 2 - 8.25px - var(--dot-shift, 0px)) !important;
      }
    }
  ` + "`" + `;

  const style = document.createElement("style");
  style.id = "selfhost-dot-align";
  style.textContent = css;
  document.head.appendChild(style);

  const inkCache = new Map();

  /** Painted ink centre of the text as an offset below the baseline (px). */
  function inkOffset(font, text) {
    const key = font + String.fromCharCode(0) + text;
    if (inkCache.has(key)) return inkCache.get(key);
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 96;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.font = font;
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#000";
    ctx.fillText(text, 8, 56);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let top = -1;
    let bottom = -1;
    for (let y = 0; y < canvas.height; y++) {
      let ink = false;
      for (let x = 0; x < canvas.width; x++) {
        if (data[(y * canvas.width + x) * 4 + 3] > 24) { ink = true; break; }
      }
      if (ink) { if (top < 0) top = y; bottom = y; }
    }
    const result = top < 0 ? null : (top + bottom) / 2 - 56;
    inkCache.set(key, result);
    return result;
  }

  /** Median dot-vs-ink error over the first rows that have text. */
  function measure() {
    const deltas = [];
    const probe = document.createElement("canvas").getContext("2d");
    for (const row of document.querySelectorAll(".outline-row")) {
      if (deltas.length >= 8) break;
      const text = row.querySelector(".node-text");
      const dot = row.querySelector(".bullet-dot");
      if (!text || !dot) continue;
      const content = (text.textContent || "").trim();
      if (!content) continue;
      const tcs = getComputedStyle(text);
      const fontSize = parseFloat(tcs.fontSize);
      const lineHeight = tcs.lineHeight === "normal" ? fontSize * 1.2 : parseFloat(tcs.lineHeight);
      const font = tcs.fontStyle + " " + tcs.fontWeight + " " + fontSize + "px " + tcs.fontFamily;
      const firstLine = content.split(String.fromCharCode(10))[0];
      const offset = inkOffset(font, firstLine.slice(0, 24));
      if (offset === null) continue;
      probe.font = font;
      const m = probe.measureText(firstLine || "A");
      const fontBox = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent;
      const baseline =
        text.getBoundingClientRect().top +
        parseFloat(tcs.paddingTop) +
        (lineHeight - fontBox) / 2 +
        m.fontBoundingBoxAscent;
      const inkCenter = baseline + offset;
      const rect = dot.getBoundingClientRect();
      deltas.push(rect.top + rect.height / 2 - inkCenter);
    }
    if (!deltas.length) return null;
    deltas.sort((a, b) => a - b);
    // Trim the extremes when there are enough samples: one row with a mixed-script
    // line or a partially visible hover state should not set the shift.
    const kept = deltas.length >= 5 ? deltas.slice(1, -1) : deltas;
    return kept.reduce((sum, value) => sum + value, 0) / kept.length;
  }

  function currentShift() {
    const value = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--dot-shift"));
    return Number.isFinite(value) ? value : 0;
  }

  function apply() {
    // Incremental: the residual is measured with the current shift in effect, so
    // a second pass corrects the first instead of fighting it — and a pass that
    // finds nothing to correct writes nothing, which is what stops the observer
    // from re-triggering itself.
    const residual = measure();
    if (residual === null || Math.abs(residual) < 0.25) return;
    const next = currentShift() + residual;
    const text = next.toFixed(2) + "px";
    if (text === document.documentElement.style.getPropertyValue("--dot-shift")) return;
    document.documentElement.style.setProperty("--dot-shift", text);
    window.__dotflowyDotAlignShift = next;
  }

  let scheduled = 0;
  const schedule = () => {
    clearTimeout(scheduled);
    scheduled = setTimeout(apply, 250);
  };

  const start = () => {
    apply();
    // Rows arrive with virtualisation; fonts land after first paint; the reading
    // size can change from the command palette.
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    const rootObserver = new MutationObserver(schedule);
    rootObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule);
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
`;
