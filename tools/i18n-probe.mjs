/**
 * Plays the built client in a real Chromium and reports what the zh overlay
 * translated, plus the English strings it left behind (the dictionary backlog).
 *
 * Run inside the repo checkout on a machine with playwright browsers:
 *   BASE=http://127.0.0.1:8901 EMAIL=... PASSWORD=... bun tools/i18n-probe.mjs
 */
import { chromium } from "playwright";

const BASE = process.env.BASE ?? "http://127.0.0.1:8901";
const EMAIL = process.env.EMAIL;
const PASSWORD = process.env.PASSWORD;
const SHOT = process.env.SHOT ?? "/tmp/i18n-probe";
const PATHS = (
  process.env.PATHS ?? "/,/settings,/today,/demo,/privacy"
).split(",");

async function signIn() {
  if (!EMAIL || !PASSWORD) return null;
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  const cookie = res.headers.getSetCookie?.() ?? [];
  if (!res.ok) throw new Error(`sign-in ${res.status}: ${await res.text()}`);
  return cookie.map((c) => {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    return { name: pair.slice(0, i), value: pair.slice(i + 1), url: BASE };
  });
}

const cookies = await signIn();
const browser = await chromium.launch({
  executablePath: process.env.CHROME || undefined,
  args: ["--no-sandbox"],
});
// locale zh-CN mirrors the real audience: dates and Intl output follow it.
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  locale: "zh-CN",
});
if (cookies?.length) await context.addCookies(cookies);
const page = await context.newPage();
page.on("console", (m) => {
  if (m.type() === "error") console.log("[console.error]", m.text().slice(0, 200));
});
page.on("response", (r) => {
  if (r.status() >= 400) console.log("[http]", r.status(), r.url().replace(BASE, ""));
});

const report = { lang: "", title: "", stats: {}, pages: [] };

for (const path of PATHS) {
  // networkidle never fires: the app holds a /api/sync WebSocket open.
  await page.goto(BASE + path, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__dotflowyI18n !== undefined, null, { timeout: 15000 });
  await page.waitForTimeout(1500);
  const shot = `${SHOT}-${path.replace(/[^\w]/g, "_") || "root"}.png`;
  await page.screenshot({ path: shot });

  const one = await page.evaluate(() => {
    const skip = '[contenteditable="true"],[translate="no"],[data-i18n-skip],script,style,code,pre,textarea,svg';
    const leftovers = new Map();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    let n;
    while ((n = walker.nextNode())) {
      const t = n.data.replace(/\s+/g, " ").trim();
      if (t.length < 3 || t.length > 80) continue;
      if (!/[A-Za-z]{3}/.test(t)) continue;
      if (/[\u3400-\u9fff]/.test(t)) continue;
      if (n.parentElement?.closest(skip)) continue;
      leftovers.set(t, (leftovers.get(t) ?? 0) + 1);
    }
    return {
      lang: document.documentElement.lang,
      title: document.title,
      stats: { ...window.__dotflowyI18n.stats },
      body: document.body.innerText.replace(/\n{2,}/g, "\n").slice(0, 900),
      leftovers: [...leftovers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 80),
    };
  });
  report.lang = one.lang;
  report.title = one.title;
  report.stats = one.stats;
  report.pages.push({ path, shot, body: one.body, leftovers: one.leftovers });
}

// stdout also carries [http]/[console] lines, so the machine-readable report
// goes to its own file when REPORT is set.
if (process.env.REPORT) await Bun.write(process.env.REPORT, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ lang: report.lang, title: report.title, stats: report.stats, pages: report.pages.length }));
await browser.close();
