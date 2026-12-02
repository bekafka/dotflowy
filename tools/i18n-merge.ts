/**
 * Merge translated batches into zh/dict.json.
 *
 *   bun tools/i18n-merge.ts /tmp/i18n-out-*.json
 *
 * Keeps existing entries unless a batch provides a new one, refuses keys that
 * are not in the candidate lists (typos would silently never match), and
 * reports how many entries were passed through untranslated.
 */
import { readFileSync, writeFileSync } from "node:fs";

const dictPath = "zh/dict.json";
const dict = JSON.parse(readFileSync(dictPath, "utf8")) as {
  lang: string;
  phrases: Record<string, string>;
  patterns: { pattern: string; replace: string }[];
};

const normalize = (s: string) => s.replace(/\u2026/g, "...").replace(/\s+/g, " ").trim();

const candidates = new Set<string>();
for (const file of [
  "/tmp/i18n-group-menu.json",
  "/tmp/i18n-group-settings.json",
  "/tmp/i18n-group-admin.json",
  "/tmp/i18n-group-misc.json",
  "/tmp/i18n-new-long.json",
  "/tmp/i18n-out-ui2.json",
]) {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as string[] | Record<string, string>;
  for (const key of Array.isArray(parsed) ? parsed : Object.keys(parsed)) candidates.add(normalize(key));
}
// Everything the extractor currently reports as missing is fair game too.
for (const row of (JSON.parse(readFileSync("/tmp/cand3.json", "utf8")).missing ?? []) as { text: string }[]) {
  candidates.add(normalize(row.text));
}

let added = 0;
let replaced = 0;
let passthrough = 0;
let unknown = 0;
const unknownSample: string[] = [];

for (const path of process.argv.slice(2)) {
  const batch = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
  for (const [rawKey, value] of Object.entries(batch)) {
    const key = normalize(rawKey);
    if (typeof value !== "string" || !value.trim()) continue;
    if (!candidates.has(key)) {
      unknown++;
      if (unknownSample.length < 10) unknownSample.push(key);
      continue;
    }
    if (value === rawKey) passthrough++;
    if (dict.phrases[key] === undefined) added++;
    else if (dict.phrases[key] !== value) replaced++;
    dict.phrases[key] = value;
  }
}

dict.phrases = Object.fromEntries(Object.entries(dict.phrases).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(dictPath, `${JSON.stringify(dict, null, 2)}\n`);

console.log(
  JSON.stringify(
    { added, replaced, passthrough, unknown, total: Object.keys(dict.phrases).length, unknownSample },
    null,
    2,
  ),
);
