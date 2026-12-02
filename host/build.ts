/**
 * Bundles host/main.ts into one runnable file for Bun.
 *
 * The only rewrite: `cloudflare:workers` -> host/cf-workers.ts. Everything else
 * (node: builtins, worker source, node_modules) is bundled or externalized by
 * Bun's own `target: "bun"` rules.
 */

const root = import.meta.dir.replace(/\/host$/, "");

const result = await Bun.build({
  entrypoints: [`${root}/host/main.ts`],
  outdir: `${root}/build`,
  naming: "server.js",
  target: "bun",
  format: "esm",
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

const size = (await Bun.file(`${root}/build/server.js`).stat()).size;
console.log(`[build] build/server.js ${(size / 1024).toFixed(1)} KiB`);
