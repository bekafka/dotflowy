/**
 * Collect English UI strings the overlay might need to translate.
 *
 * Scans JSX text nodes and label-ish props/keys (label, menuLabel, title,
 * placeholder, aria-label, description, hint, name) and reports the strings
 * that are NOT yet in zh/dict.json, so dictionary work is exhaustive instead
 * of screenshot-driven.
 *
 *   bun tools/i18n-candidates.ts > /tmp/candidates.json
 */
import { Glob } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const dictPath = join(root, "zh/dict.json");
const known = new Set(
  existsSync(dictPath)
    ? Object.keys(JSON.parse(readFileSync(dictPath, "utf8")).phrases).map((k) =>
        k.replace(/\u2026/g, "...").replace(/\s+/g, " ").trim(),
      )
    : [],
);

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
const HAS_WORD = /[A-Za-z]{2}/;
// Code, urls, css, interpolations, file paths: not UI copy. A bare "$" is
// price copy, not an interpolation — only "${" is code.
const NOISE = /\$\{|[={}<>|\\]|\b(?:px|rem|vh|vw|rgba?)\b|https?:\/\//;
const ATTRS = [
  "label",
  "menuLabel",
  "title",
  "placeholder",
  "aria-label",
  "aria-description",
  "aria-placeholder",
  "description",
  "hint",
  "name",
  "emptyText",
];

function normalize(s: string): string {
  return s.replace(/\u2026/g, "...").replace(/\s+/g, " ").trim();
}

function usable(raw: string): boolean {
  const core = normalize(raw);
  if (!core || core.length > 400) return false;
  if (CJK.test(core) || !HAS_WORD.test(core) || NOISE.test(core)) return false;
  if (/^[a-z]+[A-Z]\w*$/.test(core) || /^[A-Z0-9_]+$/.test(core)) return false;
  if (/^[a-z][a-z0-9-]*$/.test(core)) return false; // identifiers, css tokens
  return true;
}

const found = new Map<string, Set<string>>();
function add(raw: string, file: string) {
  const core = normalize(raw);
  if (!usable(core)) return;
  if (!found.has(core)) found.set(core, new Set());
  found.get(core)!.add(file);
}

// One alternative per quote style: an apostrophe inside a double-quoted
// string ("don't") must not terminate the match, which is how earlier passes
// truncated sentences like "…hidden by an active filter or by you're".
const propRe = new RegExp(
  "\\b(?:" +
    ATTRS.join("|") +
    ")\\s*[:=]\\s*\\{?\\s*(?:\"([^\"\\n]{2,240})\"|'([^'\\n]{2,240})'|`([^`\\n]{2,240})`)",
  "g",
);
const tplRe = new RegExp("\\b(?:" + ATTRS.join("|") + ")\\s*:\\s*`([^`\\n]{2,160})`", "g");

const glob = new Glob("{src,worker}/**/*.{ts,tsx}");
for await (const path of glob.scan({ cwd: root })) {
  if (path.includes(".test.")) continue;
  const text = readFileSync(join(root, path), "utf8");
  if (text.includes("data-i18n-skip")) continue;

  // JSX text: >Some words<
  for (const m of text.matchAll(/>\s*([A-Z][^<>{};]{1,400}?)\s*</g)) add(m[1], path);
  // Prop / key literals.
  for (const m of text.matchAll(propRe)) add(m[1] ?? m[2] ?? m[3], path);
  // Template literals in labels carry interpolation; keep the static parts.
  for (const m of text.matchAll(tplRe)) {
    for (const part of m[1].split(/\$\{[^}]*\}/)) add(part, path);
  }
}

const missing = [...found.keys()].filter((k) => !known.has(k)).sort();
const present = [...found.keys()].length - missing.length;
console.log(
  JSON.stringify(
    {
      stats: { total: found.size, present, missing: missing.length },
      missing: missing.map((k) => ({ text: k, files: [...found.get(k)!].slice(0, 3) })),
    },
    null,
    2,
  ),
);
