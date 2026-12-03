/**
 * Measures the two mobile complaints on the real built client:
 *
 *  1. which surfaces still paint package glass (backdrop-filter / lg-* vars)
 *  2. where the bullet dot's centre lands vs the first line's ink centre
 *
 * Ink centre is derived from canvas TextMetrics for the row's own text at the
 * row's own font, so it is a font-independent answer to "does the dot sit on the
 * text's optical line" — no eyeballing a screenshot.
 *
 *   BASE=... EMAIL=... PASSWORD=... bun tools/mobile-check.mjs
 */
import { chromium } from "playwright";

const BASE = process.env.BASE ?? "http://127.0.0.1:8912";
const EMAIL = process.env.EMAIL;
const PASSWORD = process.env.PASSWORD;
const SHOT = process.env.SHOT ?? "/tmp/mobile-check";

async function signIn() {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`sign-in ${res.status}: ${await res.text()}`);
  return (res.headers.getSetCookie?.() ?? []).map((c) => {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    return { name: pair.slice(0, i), value: pair.slice(i + 1), url: BASE };
  });
}

const report = { viewport: null, glass: {}, rows: [] };
const browser = await chromium.launch({
  executablePath: process.env.CHROME || undefined,
  args: ["--no-sandbox"],
});

for (const spec of [
  { name: "phone", width: 390, height: 844, mobile: true },
  { name: "desktop", width: 1440, height: 900, mobile: false },
]) {
  const context = await browser.newContext({
    viewport: { width: spec.width, height: spec.height },
    deviceScaleFactor: 2,
    isMobile: spec.mobile,
    hasTouch: spec.mobile,
    locale: "zh-CN",
  });
  const cookies = await signIn();
  if (cookies.length) await context.addCookies(cookies);
  const page = await context.newPage();
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".outline-row .node-text", { timeout: 20000 });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${SHOT}-${spec.name}.png` });

  const measured = await page.evaluate(() => {
    const out = { viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio }, rows: [], glass: {} };

    const styleOf = (el) => (el ? getComputedStyle(el) : null);
    const pick = (cs) => ({
      backdropFilter: cs.backdropFilter,
      webkitBackdropFilter: cs.webkitBackdropFilter,
      background: cs.backgroundColor,
      backgroundImage: cs.backgroundImage,
      boxShadow: cs.boxShadow,
      borderRadius: cs.borderRadius,
    });

    // --- glass surfaces -------------------------------------------------
    const header = document.querySelector(".mobile-glass-header");
    const dash = document.querySelector(".mobile-navigation");
    const actions = document.querySelector(".mobile-actions-bar");
    const glassEls = [...document.querySelectorAll(".lg-glass, .lg-tab-bar, .lg-toolbar-group")];
    out.glass = {
      coarse: matchMedia("(pointer: coarse)").matches,
      header: styleOf(header) ? pick(styleOf(header)) : null,
      headerOpaqueAttr: header?.hasAttribute("data-opaque") ?? null,
      navGlassNodes: dash ? dash.querySelectorAll(".lg-tab-bar, .lg-glass").length : 0,
      navSolid: !!document.querySelector(".mobile-navigation-solid"),
      actionsGlassNodes: actions ? actions.querySelectorAll(".lg-glass").length : 0,
      actionsSolid: !!document.querySelector(".mobile-actions-solid"),
      glassNodeCount: glassEls.length,
      glassWithBlur: glassEls.filter((el) => {
        const cs = getComputedStyle(el);
        return (cs.backdropFilter && cs.backdropFilter !== "none") || (cs.webkitBackdropFilter && cs.webkitBackdropFilter !== "none");
      }).length,
    };

    // --- dot vs first-line ink ------------------------------------------
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const rows = [...document.querySelectorAll(".outline-row")]
      .filter((row) => (row.querySelector(".node-text")?.textContent ?? "").trim())
      .slice(0, 14);
    for (const row of rows) {
      const text = row.querySelector(".node-text");
      const dot = row.querySelector(".bullet-dot");
      const bullet = row.querySelector(".bullet");
      if (!text || !bullet) continue;
      const tcs = getComputedStyle(text);
      const firstLine = (text.textContent ?? "").split("\n")[0];
      const fontSize = parseFloat(tcs.fontSize);
      const lineHeight = tcs.lineHeight === "normal" ? fontSize * 1.2 : parseFloat(tcs.lineHeight);
      const paddingTop = parseFloat(tcs.paddingTop);
      ctx.font = `${tcs.fontStyle} ${tcs.fontWeight} ${fontSize}px ${tcs.fontFamily}`;
      const m = ctx.measureText(firstLine || "A");
      // Half-leading places the baseline this far below the line box top.
      const glyphHeight = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent;
      const halfLeading = (lineHeight - glyphHeight) / 2;
      const baselineInText = paddingTop + halfLeading + m.fontBoundingBoxAscent;
      const textTop = text.getBoundingClientRect().top;
      const baseline = textTop + baselineInText;
      const inkTop = baseline - m.actualBoundingBoxAscent;
      const inkBottom = baseline + m.actualBoundingBoxDescent;
      const dotRect = dot ? dot.getBoundingClientRect() : null;
      const bulletRect = bullet.getBoundingClientRect();
      out.rows.push({
        text: firstLine.slice(0, 12),
        font: `${fontSize}px/${lineHeight}`,
        paddingTop,
        fontFamily: tcs.fontFamily.slice(0, 40),
        rowTop: Math.round(row.getBoundingClientRect().top * 10) / 10,
        bullet: { top: +bulletRect.top.toFixed(1), h: +bulletRect.height.toFixed(1), marginTop: bullet.style.marginTop || getComputedStyle(bullet).marginTop },
        dot: dotRect ? { top: +dotRect.top.toFixed(1), h: +dotRect.height.toFixed(1), center: +(dotRect.top + dotRect.height / 2).toFixed(2) } : null,
        ink: { top: +inkTop.toFixed(2), bottom: +inkBottom.toFixed(2), center: +((inkTop + inkBottom) / 2).toFixed(2), h: +(inkBottom - inkTop).toFixed(2) },
        deltaDotMinusInk: dotRect ? +((dotRect.top + dotRect.height / 2) - (inkTop + inkBottom) / 2).toFixed(2) : null,
      });
    }
    return out;
  });
  report.viewport = measured.viewport;
  report.glass[spec.name] = measured.glass;
  report.rows.push(...measured.rows.map((r) => ({ viewport: spec.name, ...r })));
  await context.close();
}

await browser.close();
console.log(JSON.stringify(report, null, 2));
