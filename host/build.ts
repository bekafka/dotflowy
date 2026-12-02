/**
 * Bundles one entry point into a runnable file for Bun.
 *
 *   bun host/build.ts                      -> build/server.js  (host/main.ts)
 *   bun host/build.ts tools/cover-txn.ts   -> build/cover-txn.js
 *
 * The only rewrite: `cloudflare:workers` -> host/cf-workers.ts. Everything else
 * (node: builtins, worker source, node_modules) is bundled or externalized by
 * Bun's own `target: "bun"` rules.
 *
 * Tool scripts go through the same pipeline as the server because they import
 * `worker/*` (which imports `cloudflare:workers`) and `bun file.ts` alone cannot
 * resolve that specifier.
 *
 * Inline source maps are not decoration: without them every stack frame in the
 * bundle reads `build/server.js:12345`, which makes the
 * HOST_TRACE_TRANSACTIONS coverage report (and any production stack trace)
 * useless. Bun maps inline source maps back to the original files.
 */

import { basename, extname } from "node:path";

const root = import.meta.dir.replace(/\/host$/, "");

const entry = process.argv[2] ?? "host/main.ts";
const isServer = entry === "host/main.ts";
const naming = isServer ? "server.js" : `${basename(entry, extname(entry))}.js`;
const outdir = isServer ? "build" : "build/tools";

const result = await Bun.build({
  entrypoints: [`${root}/${entry}`],
  outdir: `${root}/${outdir}`,
  naming,
  target: "bun",
  format: "esm",
  sourcemap: "inline",
  plugins: [
    {
      name: "cloudflare-workers-shim",
      setup(build) {
        build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
          path: `${root}/host/cf-workers.ts`,
        }));
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

const outfile = `${outdir}/${naming}`;
const size = (await Bun.file(`${root}/${outfile}`).stat()).size;
console.log(`[build] ${outfile} ${(size / 1024).toFixed(1)} KiB`);
