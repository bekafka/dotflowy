/**
 * Walk the app as a signed-in user and list every English string the overlay
 * left behind, including surfaces a static page load never shows (accordions,
 * the slash menu, admin pages).
 *
 *   BASE=http://127.0.0.1:8901 EMAIL=… PASSWORD=… ADMIN=1 bun tools/i18n-scan.mjs
 *
 * Exit code is 0 even when leftovers exist; the JSON is the product.
 */
import { chromium } from "playwright";

const BASE = process.env.BASE ?? "http://127.0.0.1:8901";
const EMAIL = process.env.EMAIL;
const PASSWORD = process.env.PASSWORD;
const OUT = process.env.REPORT ?? "/tmp/i18n-scan.json";

const CJK = /[\u3400-\u9fff]/;
const HAS_WORD = /[A-Za-z]{2}/;
const SKIP =
  '[contenteditable],[data-node-id],.node-text,.outline-node,[translate="no"],[data-i18n-skip],script,style,code,pre,textarea,svg,canvas,option';

function leftovers() {
  // Runs inside the page: helpers from this module are not in scope there.
  const CJK = /[\u3400-\u9fff]/;
  const HAS_WORD = /[A-Za-z]{2}/;
  const SKIP =
    '[contenteditable],[data-node-id],.node-text,.outline-node,[translate="no"],[data-i18n-skip],script,style,code,pre,textarea,svg,canvas,option';
  const out = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const el = node.parentElement;
    if (!el || el.closest(SKIP)) continue;
    const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!text || text.length > 200 || CJK.test(text) || !HAS_WORD.test(text)) continue;
    out.add(text);
  }
  for (const el of document.querySelectorAll("[placeholder],[title],[aria-label],[alt]")) {
    if (el.closest(SKIP)) continue;
    for (const attr of ["placeholder", "title", "aria-label", "alt"]) {
      const value = el.getAttribute(attr);
      if (!value) continue;
      const text = value.replace(/\s+/g, " ").trim();
      if (!text || text.length > 200 || CJK.test(text) || !HAS_WORD.test(text)) continue;
      out.add(`${attr}: ${text}`);
    }
  }
  return [...out].sort();
}

const browser = await chromium.launch({
  executablePath: process.env.CHROME || undefined,
  args: ["--no-sandbox"],
});
const context = await browser.newContext({
  locale: "zh-CN",
  ignoreHTTPSErrors: true,
  viewport: { width: 1280, height: 900 },
});
const page = await context.newPage();

// Sign in through the API and splice the cookie into the browser context.
const response = await context.request.post(`${BASE}/api/auth/sign-in/email`, {
  data: { email: EMAIL, password: PASSWORD },
});
if (!response.ok()) throw new Error(`sign-in failed: ${response.status()} ${await response.text()}`);

async function settle() {
  await page.waitForFunction(() => window.__dotflowyI18n !== undefined, null, { timeout: 15000 });
  await page.waitForTimeout(1200);
}

const report = {};

async function visit(name, path, prepare) {
  await page.goto(BASE + path, { waitUntil: "domcontentloaded" });
  await settle();
  if (prepare) {
    await prepare();
    await page.waitForTimeout(800);
  }
  report[name] = await page.evaluate(leftovers);
}

// Settings ships most of its copy inside collapsed sections.
await visit("settings", "/settings", async () => {
  for (const trigger of await page.$$("[data-state='closed']")) {
    await trigger.click({ trial: true }).catch(() => {});
    await trigger.click().catch(() => {});
    await page.waitForTimeout(120);
  }
});

await visit("today", "/today");
await visit("demo", "/demo");
await visit("root", "/");

// The slash menu only exists while a caret is inside a bullet.
await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
await settle();
const row = page.locator("[data-node-id] [contenteditable], [data-node-id] [role='textbox']").first();
if (await row.count()) {
  // "/" only opens the menu at the start of a bullet: press Enter for an empty
  // one first, then undo both the slash and the empty bullet.
  await row.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  await page.keyboard.type("/");
  await page.waitForTimeout(900);
  report["slash-menu"] = await page.evaluate(leftovers);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
}

if (process.env.ADMIN === "1") {
  for (const path of ["/admin", "/admin/feedback", "/admin/pro-codes", "/admin/waitlist", "/admin/restore"]) {
    await visit(`admin:${path}`, path);
  }
}

const total = Object.values(report).reduce((n, list) => n + list.length, 0);
await page.screenshot({ path: process.env.SHOT ?? "/tmp/i18n-scan.png" });
console.log(JSON.stringify({ total, report }, null, 2));
await browser.close();
