/**
 * Makes `import … from "cloudflare:workers"` resolve outside the host build.
 *
 * `bun host/build.ts` rewrites that specifier to host/cf-workers.ts when it
 * bundles the Worker into build/server.js. A tool that imports Worker or host
 * modules directly (`bun tools/backup-shim-probe.ts`) skips that step and dies
 * with `Cannot find package 'cloudflare:workers'` — preload this file and the
 * same shims are used instead:
 *
 *   bun --preload ./tools/cf-workers-alias.ts tools/backup-shim-probe.ts
 */

import { plugin } from "bun";
import { join } from "node:path";

const shims = join(import.meta.dir, "..", "host", "cf-workers.ts");

plugin({
  name: "cloudflare-workers-alias",
  setup(build) {
    build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: shims }));
  },
});
