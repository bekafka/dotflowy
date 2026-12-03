/**
 * Device-truth check for the todo-gutter overlay: measure where the checkbox
 * actually lands, in Chromium, instead of trusting the arithmetic.
 *
 * It also pins down the two behaviours the design rests on:
 *   · the grace window -- hovering the box leaves it tickable for
 *     `--todo-reveal-delay`, with the wobble running as the countdown;
 *   · the click-through -- once the window closes the box slides away and the
 *     dot takes its place, so the same pointer, unmoved, reaches the node page.
 *
 * Usage (on the build box, from the repo root so node_modules resolves):
 *   EMAIL=... PASS=... BASE=http://127.0.0.1:8921 bun tools/todo-gutter-probe.ts
 *
 * CHROME=... points at a cached Chromium when the installed Playwright wants a
 * revision the box does not have; SHOTS=dir keeps the frames.
 */
import { chromium } from "playwright";

const BASE = process.env.BASE ?? "http://127.0.0.1:8921";
const EMAIL = process.env.EMAIL!;
const PASS = process.env.PASS!;
const SHOTS = process.env.SHOTS ?? "";

const cookieHeader = async () => {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASS }),
  });
  const raw =
    (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  const pairs = raw.map((c) => c.split(";")[0]!).filter((p) => p.includes("="));
  if (!pairs.length) throw new Error(`sign-in ${res.status}, no cookie`);
  return {
    pairs,
    cookies: pairs.map((p) => {
      const at = p.indexOf("=");
      return { name: p.slice(0, at), value: p.slice(at + 1), url: BASE };
    }),
  };
};

const node = (id: string, text: string, isTask: boolean, prev: string | null) => ({
  id,
  parentId: null,
  prevSiblingId: prev,
  text,
  isTask,
  completed: false,
  collapsed: false,
  bookmarkedAt: null,
  locked: false,
  mirrorOf: null,
  createdAt: 1,
  updatedAt: 1,
  origin: null,
  kind: null,
});

const { pairs, cookies } = await cookieHeader();
const post = async (body: unknown) => {
  const res = await fetch(`${BASE}/api/nodes`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: pairs.join("; ") },
    body: JSON.stringify(body),
  });
  return `${res.status} ${(await res.text()).slice(0, 60)}`;
};
console.log(
  "cleanup",
  await post({
    ops: [{ op: "delete", key: "g-plain" }, { op: "delete", key: "g-todo" }],
    clientId: "gutter-probe",
  }),
);
console.log(
  "insert ",
  await post({
    ops: [
      { op: "insert", value: node("g-plain", "plain bullet", false, null) },
      { op: "insert", value: node("g-todo", "a todo row", true, "g-plain") },
    ],
    clientId: "gutter-probe",
  }),
);

const browser = await chromium.launch({
  args: ["--no-sandbox"],
  // The box's Playwright wants rev 1243 but has 1254 cached; point at the one
  // that exists rather than downloading a browser on a metered box.
  executablePath: process.env.CHROME ?? undefined,
});
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await context.addCookies(cookies);
const page = await context.newPage();
// Never networkidle: the sync WebSocket keeps the network busy by design.
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".outline-row:has(.checkbox)", { timeout: 15_000 });

const measure = () =>
  page.evaluate(() => {
    const rows = [...document.querySelectorAll(".outline-row")];
    const rowFor = (t: string) =>
      rows.find((r) => r.querySelector(".node-text")?.textContent?.includes(t)) ?? null;
    const plain = rowFor("plain bullet");
    const todo = rowFor("a todo row");
    if (!plain || !todo) return { missing: true } as const;
    const px = (el: Element | null) =>
      Math.round((el?.getBoundingClientRect().left ?? NaN) * 100) / 100;
    // `.node-text` is an inline span sharing its line with a float, so its own
    // rect starts at the row-body edge, not at the glyphs. A Range over the
    // first character is the actual painted text origin.
    const glyphX = (row: Element | null) => {
      const first = row?.querySelector(".node-text")?.firstChild;
      if (!first?.textContent) return NaN;
      const range = document.createRange();
      range.setStart(first, 0);
      range.setEnd(first, 1);
      const rect = range.getClientRects()[0];
      return rect ? Math.round(rect.left * 100) / 100 : NaN;
    };
    const bullet = todo.querySelector(":scope > .bullet");
    const body = todo.querySelector(":scope > .row-body");
    const box = body?.querySelector(":scope > .checkbox") ?? null;
    return {
      rows: rows.length,
      plainBulletX: px(plain.querySelector(":scope > .bullet")),
      plainTextX: glyphX(plain),
      todoCheckboxX: px(box),
      todoTextX: glyphX(todo),
      bulletOpacity: Number(getComputedStyle(bullet!).opacity),
      bodyTransform: getComputedStyle(body!).transform,
      shake: getComputedStyle(box!).animationName,
      checked: box?.hasAttribute("data-checked") || box?.getAttribute("aria-checked") === "true",
      rowTop: Math.round(todo.getBoundingClientRect().top),
    };
  });

const shot = async (name: string) => {
  if (!SHOTS) return;
  const m = await measure();
  if ("missing" in m) return;
  await page.screenshot({
    path: `${SHOTS}/${name}.png`,
    clip: { x: 240, y: m.rowTop - 40, width: 560, height: 160 },
  });
};

const away = async () => {
  await page.mouse.move(10, 10);
  await page.waitForTimeout(400);
};

type M = Exclude<Awaited<ReturnType<typeof measure>>, { missing: true }>;

await away();
await page.waitForTimeout(200);
const at = (await measure()) as M;
console.log("at rest       ", JSON.stringify(at));
await shot("rest");

const textBox = await page.locator(".outline-row:has(.checkbox) .node-text").first().boundingBox();
const rowMid = (textBox?.y ?? 0) + (textBox?.height ?? 0) / 2;
const boxAtRest = await page
  .locator(".outline-row:has(.checkbox) .row-body > .checkbox")
  .first()
  .boundingBox();
const boxMid = { x: (boxAtRest?.x ?? 0) + (boxAtRest?.width ?? 0) / 2, y: rowMid };

// 1. Hovering the row (here: its text) reveals after the grace window.
await page.mouse.move(at.todoTextX + 40, rowMid);
await page.waitForTimeout(1600);
const hovered = (await measure()) as M;
console.log("hover row     ", JSON.stringify(hovered));
await shot("hover");

// 2. Editing keeps the row compact: click the text while it is revealed, then
//    check that the row collapsed back and the caret is in the node text.
await page.mouse.click(hovered.todoTextX + 40, rowMid);
await page.waitForTimeout(500);
const editing = (await measure()) as M;
const focus = await page.evaluate(
  () => (document.activeElement as HTMLElement)?.className ?? "",
);
console.log("editing       ", JSON.stringify(editing), "focus:", focus);
await page.keyboard.press("Escape");
// Escape ends the edit but leaves the span focused, and a focused node-text is
// exactly the case the overlay keeps compact -- blur it the way a person would,
// by clicking empty space, before testing the hover timing.
await page.mouse.click(900, 620);
await away();

// 3a. Inside the window the box is still the thing under the pointer, so a
//     click ticks it -- the other half of why the row waits.
await page.mouse.move(boxMid.x, boxMid.y);
await page.waitForTimeout(300);
const inWindow = (await measure()) as M;
console.log("box, 300ms    ", JSON.stringify(inWindow));
await shot("box-window");
await page.mouse.click(boxMid.x, boxMid.y);
await page.waitForTimeout(400);
const ticked = (await measure()) as M;
console.log("ticked        ", JSON.stringify(ticked));
// Put it back so the click-through phase starts from the same state.
await away();
await page.mouse.move(boxMid.x, boxMid.y);
await page.waitForTimeout(300);
await page.mouse.click(boxMid.x, boxMid.y);
await page.waitForTimeout(400);
const unticked = (await measure()) as M;
console.log("unticked      ", JSON.stringify(unticked));
await away();

// 3b. Hovering the box again: still tickable inside the window, wobbling.
await page.mouse.move(boxMid.x, boxMid.y);
await page.waitForTimeout(300);

// 4. The window closes on its own: the row slides out from under the pointer.
await page.waitForTimeout(1500);
const expired = (await measure()) as M;
console.log("box, 1800ms   ", JSON.stringify(expired));

// 5. Clicking the unmoved pointer now hits the dot (same coordinates as the
//    box occupied at rest) and opens the node instead of ticking it.
await page.mouse.click(boxMid.x, boxMid.y);
await page.waitForTimeout(800);
const afterClick = (await measure().catch(() => ({ missing: true }) as const)) as
  | M
  | { missing: true };
const zoomed = await page.evaluate(() => ({
  rows: document.querySelectorAll(".outline-row").length,
  heading: document.querySelector("h1, [data-zoom-title]")?.textContent?.slice(0, 40) ?? "",
  url: location.href,
}));
console.log("after click   ", JSON.stringify(zoomed), JSON.stringify(afterClick));
await shot("zoomed");
const stillChecked = "missing" in afterClick ? false : afterClick.checked;

const near = (a: number, b: number, tol = 1) => Math.abs(a - b) <= tol;
const checks: Array<[string, boolean]> = [
  ["checkbox sits on the bullet's axis", near(at.todoCheckboxX, at.plainBulletX)],
  ["todo text shares the plain bullet's column", near(at.todoTextX, at.plainTextX)],
  ["dot hidden at rest", at.bulletOpacity === 0],
  ["row shifted left at rest", at.bodyTransform !== "none"],
  ["no wobble at rest", at.shake === "none"],
  ["dot visible after hovering the row", hovered.bulletOpacity === 1],
  ["row slides back on hover", near(hovered.todoTextX, at.plainTextX + 22)],
  ["checkbox rides with the row on hover", near(hovered.todoCheckboxX, at.plainBulletX + 22)],
  ["editing keeps the row compact", editing.bulletOpacity === 0 && near(editing.todoTextX, at.plainTextX)],
  ["editing focuses the node text", focus.includes("node-text")],
  ["box wobbles while hovered", inWindow.shake.includes("dotflowy-todo-shake")],
  ["box still tickable inside the window", inWindow.bulletOpacity === 0 && near(inWindow.todoCheckboxX, at.plainBulletX)],
  ["a click inside the window ticks the box", ticked.checked && !unticked.checked],
  ["window closes without moving the pointer", expired.bulletOpacity === 1 && near(expired.todoTextX, at.plainTextX + 22)],
  ["box slides out from under the pointer", near(expired.todoCheckboxX, at.plainBulletX + 22)],
  ["late click opens the node instead of ticking", zoomed.rows < at.rows && !stillChecked],
];
for (const [label, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
const failed = checks.filter(([, ok]) => !ok).length;
console.log(failed === 0 ? "TODO GUTTER: ALL PASS" : `TODO GUTTER: ${failed} FAILED`);
await browser.close();
process.exit(failed === 0 ? 0 : 1);
