import { chromium } from "playwright";
const BASE = process.env.BASE ?? "http://127.0.0.1:8901";
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ["--no-sandbox"] });
const context = await browser.newContext({ locale: "zh-CN" });
const page = await context.newPage();
await page.goto(BASE + "/settings", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__dotflowyI18n !== undefined, null, { timeout: 15000 });
await page.waitForTimeout(1500);
const probe = await page.evaluate(() => {
  const api = window.__dotflowyI18n;
  const dict = api.dict();
  const key = "Your plan, usage, and payment.";
  const el = [...document.querySelectorAll("*")].find(
    (e) => e.children.length === 0 && (e.textContent ?? "").trim() === key,
  );
  return {
    lang: document.documentElement.lang,
    hasKey: dict.phrases[key] ?? null,
    dictSize: Object.keys(dict.phrases).length,
    stats: { ...api.stats },
    found: el ? { tag: el.tagName, text: JSON.stringify(el.textContent), parent: el.parentElement?.tagName } : null,
  };
});
console.log(JSON.stringify(probe, null, 2));
await browser.close();
