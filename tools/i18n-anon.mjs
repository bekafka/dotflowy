import { chromium } from "playwright";
const BASE = process.env.BASE ?? "http://127.0.0.1:8901";
const PATH = process.env.PATHNAME ?? "/";
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ["--no-sandbox"] });
const context = await browser.newContext({ locale: "zh-CN" });
const page = await context.newPage();
await page.goto(BASE + PATH, { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__dotflowyI18n !== undefined, null, { timeout: 15000 });
await page.waitForTimeout(2000);
const out = await page.evaluate(() => ({
  title: document.title,
  lang: document.documentElement.lang,
  text: (document.body.innerText || "").slice(0, 1200),
  stats: { ...(window.__dotflowyI18n?.stats ?? {}) },
}));
console.log(JSON.stringify(out, null, 2));
await page.screenshot({ path: process.env.SHOT ?? "/tmp/i18n-anon.png", fullPage: false });
await browser.close();
