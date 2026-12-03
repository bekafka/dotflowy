/**
 * Device-truth check for the todo-gutter overlay: measure where the checkbox
 * actually lands, in Chromium, instead of trusting the arithmetic.
 *
 * Usage (on the build box, from the repo root so node_modules resolves):
 *   EMAIL=... PASS=... BASE=http://127.0.0.1:8921 bun tools/todo-gutter-probe.ts
 *
 * CHROME=... points at a cached Chromium when the installed Playwright wants a
 * revision the box does not have; SHOTS=dir keeps the rest/hover frames.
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
  return { pairs, cookies: pairs.map((p) => {
    const at = p.indexOf("=");
    return { name: p.slice(0, at), value: p.slice(at + 1), url: BASE };
  }) };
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
console.log("cleanup", await post({ ops: [{ op: "delete", key: "g-plain" }, { op: "delete", key: "g-todo" }], clientId: "gutter-probe" }));
console.log("insert ", await post({
  ops: [
    { op: "insert", value: node("g-plain", "plain bullet", false, null) },
    { op: "insert", value: node("g-todo", "a todo row", true, "g-plain") },
  ],
  clientId: "gutter-probe",
}));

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
    const px = (el: Element | null) => Math.round((el?.getBoundingClientRect().left ?? NaN) * 100) / 100;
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
    return {
      plainBulletX: px(plain.querySelector(":scope > .bullet")),
      plainTextX: glyphX(plain),
      todoCheckboxX: px(body?.querySelector(":scope > .checkbox") ?? null),
      todoTextX: glyphX(todo),
      bulletOpacity: Number(getComputedStyle(bullet!).opacity),
      bodyTransform: getComputedStyle(body!).transform,
      rowTop: Math.round(todo.getBoundingClientRect().top),
    };
  });

const shot = async (name: string) => {
  if (!SHOTS) return;
  const m = await measure();
  await page.screenshot({
    path: `${SHOTS}/${name}.png`,
    clip: { x: 240, y: (m as { rowTop: number }).rowTop - 40, width: 560, height: 160 },
  });
};

await page.mouse.move(10, 10);
await page.waitForTimeout(300);
const at = (await measure()) as Exclude<Awaited<ReturnType<typeof measure>>, { missing: true }>;
console.log("at rest      ", JSON.stringify(at));
await shot("rest");

const textBox = await page.locator(".outline-row:has(.checkbox) .node-text").first().boundingBox();
const rowMid = (textBox?.y ?? 0) + (textBox?.height ?? 0) / 2;
await page.mouse.move(at.todoTextX + 40, rowMid);
await page.waitForTimeout(900);
const hovered = (await measure()) as typeof at;
console.log("hovered      ", JSON.stringify(hovered));
await shot("hover");

// Aiming at the box must never slide the box out from under the pointer.
const box = await page.locator(".outline-row:has(.checkbox) .row-body > .checkbox").first().boundingBox();
await page.mouse.move((box?.x ?? 0) + 2, (box?.y ?? 0) + (box?.height ?? 0) / 2);
await page.waitForTimeout(900);
const onBox = (await measure()) as typeof at;
console.log("hover checkbox", JSON.stringify(onBox));

// Click where the glyphs are WHILE hovered (the row has slid right by then);
// clicking the compact column would land on the checkbox that slid under it.
await page.mouse.move(hovered.todoTextX + 40, rowMid);
await page.waitForTimeout(600);
await page.mouse.click(hovered.todoTextX + 4, rowMid);
await page.waitForTimeout(700);
const editing = (await measure()) as typeof at;
const focus = await page.evaluate(() => (document.activeElement as HTMLElement)?.className ?? "");
console.log("editing      ", JSON.stringify(editing), "focus:", focus);

const near = (a: number, b: number, tol = 1) => Math.abs(a - b) <= tol;
const checks: Array<[string, boolean]> = [
  ["checkbox sits on the bullet's axis", near(at.todoCheckboxX, at.plainBulletX)],
  ["todo text shares the plain bullet's column", near(at.todoTextX, at.plainTextX)],
  ["dot hidden at rest", at.bulletOpacity === 0],
  ["row shifted left at rest", at.bodyTransform !== "none"],
  ["dot visible on hover", hovered.bulletOpacity === 1],
  ["row slides back on hover", near(hovered.todoTextX, at.plainTextX + 22)],
  ["checkbox rides with the row on hover", near(hovered.todoCheckboxX, at.plainBulletX + 22)],
  ["hovering the box keeps the row compact", onBox.bulletOpacity === 0 && near(onBox.todoTextX, at.plainTextX)],
  ["editing keeps the row compact", editing.bulletOpacity === 0 && near(editing.todoTextX, at.plainTextX)],
];
for (const [label, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
const failed = checks.filter(([, ok]) => !ok).length;
console.log(failed === 0 ? "TODO GUTTER: ALL PASS" : `TODO GUTTER: ${failed} FAILED`);
await browser.close();
process.exit(failed === 0 ? 0 : 1);
