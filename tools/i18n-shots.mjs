/**
 * Screenshot the surfaces the text scan cannot judge: the slash command menu,
 * the settings page, the daily note, and the signed-out sign-in page.
 *
 *   BASE=… EMAIL=… PASSWORD=… SHOT=/tmp/shots bun tools/i18n-shots.mjs
 */
import { chromium } from "playwright";

const BASE = process.env.BASE ?? "http://127.0.0.1:8901";
const SHOT = process.env.SHOT ?? "/tmp/shots";

const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ["--no-sandbox"] });

if (process.env.EMAIL && process.env.PASSWORD) {
  const context = await browser.newContext({ locale: "zh-CN", ignoreHTTPSErrors: true, viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  const response = await context.request.post(`${BASE}/api/auth/sign-in/email`, {
    data: { email: process.env.EMAIL, password: process.env.PASSWORD },
  });
  if (!response.ok()) throw new Error(`sign-in failed: ${response.status()}`);

  for (const [name, path] of [["root", "/"], ["settings", "/settings"], ["today", "/today"]]) {
    await page.goto(BASE + path, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__dotflowyI18n !== undefined, null, { timeout: 15000 });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${SHOT}-${name}.png` });
  }

  // Slash menu: only exists while the caret sits in a bullet.
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__dotflowyI18n !== undefined, null, { timeout: 15000 });
  await page.waitForTimeout(1200);
  // The menu opens on "/" typed at the START of a bullet, so press Enter first
  // to get an empty one. Typing it at the end of existing text just appends a
  // slash — which is user content, and an earlier pass of this script did
  // exactly that to the sample outline.
  const row = page.locator("[data-node-id] [contenteditable], [data-node-id] [role='textbox']").first();
  if (await row.count()) {
    await row.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    await page.keyboard.type("/");
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${SHOT}-slash.png` });
    console.log("slash menu:", await page.evaluate(() => [...document.querySelectorAll("[role='menu'] *")].map((el) => el.textContent?.trim()).filter(Boolean).slice(0, 40)));
    await page.keyboard.press("Escape");
    // Drop the empty bullet we created, so the sample outline is left as found.
    await page.keyboard.press("Backspace");
  } else {
    console.log("slash menu: no editable bullet found");
  }
  await context.close();
}

const anon = await browser.newContext({ locale: "zh-CN", ignoreHTTPSErrors: true, viewport: { width: 1280, height: 860 } });
const signin = await anon.newPage();
await signin.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
await signin.waitForFunction(() => window.__dotflowyI18n !== undefined, null, { timeout: 15000 });
await signin.waitForTimeout(1500);
await signin.screenshot({ path: `${SHOT}-signin.png` });
await browser.close();
console.log("shots written to", SHOT);
