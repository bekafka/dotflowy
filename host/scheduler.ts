/**
 * The cron trigger that Cloudflare would run for us (`triggers.crons` in
 * wrangler.jsonc: `0 9 * * *` UTC). The Worker's `scheduled()` handler is the
 * only thing that ever writes a backup (`worker/index.ts:1655`), so without
 * this the backup UI has nothing to list.
 *
 * Deliberately dumb: one timer for the next 09:00 UTC, re-armed after each run.
 * A timer cannot fire while the machine is asleep, so a missed day is skipped
 * rather than replayed — the backup key is the date itself
 * (`backups/<doName>/<YYYY-MM-DD>.json`), and rewriting yesterday's file at
 * 03:00 would be worse than the gap.
 */

export interface CronTarget {
  scheduled(
    event: { scheduledTime: number; cron: string },
    env: unknown,
    ctx: unknown,
  ): void | Promise<void>;
}

const DAY_MS = 86_400_000;

/** "0 9 * * *" is all this app uses; anything else falls back to 09:00 UTC. */
export function cronHourUtc(cron: string | undefined): number {
  const hour = Number(cron?.split(" ")[1]);
  return Number.isInteger(hour) && hour >= 0 && hour < 24 ? hour : 9;
}

/** Next occurrence of `hourUtc:00` strictly after `now`. */
export function nextRunAt(now: number, hourUtc: number): number {
  const at = new Date(now);
  at.setUTCMinutes(0, 0, 0);
  at.setUTCHours(hourUtc);
  let next = at.getTime();
  if (next <= now) next += DAY_MS;
  return next;
}

export interface SchedulerOptions {
  cron?: string;
  /** Run once shortly after boot — used by tools/verify-p4.sh. */
  runOnStart?: boolean;
  /** Force a run every N ms instead of the daily schedule (soak testing). */
  intervalMs?: number;
  /** Runs after every sweep, success or failure — the daily sweep is also the
   *  scheduling tick for work Cloudflare would do outside the Worker, like the
   *  backup window (host/backup-retention.ts). */
  afterRun?: () => Promise<void>;
  ctx: unknown;
  log?: (message: string) => void;
}

export function startScheduler(
  target: CronTarget,
  env: unknown,
  options: SchedulerOptions,
): {
  stop(): void;
  runNow(): Promise<void>;
  /** When the next backup sweep is due (ms epoch); undefined in interval mode. */
  nextRunAt(): number | undefined;
  lastRunAt(): number | null;
} {
  const log = options.log ?? ((message: string) => console.log(message));
  const cron = options.cron ?? "0 9 * * *";
  const hourUtc = cronHourUtc(cron);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let lastRun: number | null = null;

  async function run(): Promise<void> {
    if (stopped) return;
    const startedAt = Date.now();
    lastRun = startedAt;
    try {
      await target.scheduled(
        { scheduledTime: startedAt, cron },
        env,
        options.ctx,
      );
      log(`[cron] scheduled() finished in ${Date.now() - startedAt}ms`);
    } catch (err) {
      // A failed backup must not kill the timer: tomorrow still needs to run.
      console.error("[cron] scheduled() failed:", err);
    }
    // Best effort and never fatal: retention is not worth the daily timer.
    if (options.afterRun) {
      try {
        await options.afterRun();
      } catch (err) {
        console.error("[cron] afterRun failed:", err);
      }
    }
  }

  function arm(delayMs: number): void {
    if (stopped) return;
    timer = setTimeout(async () => {
      await run();
      arm(Math.max(0, nextRunAt(Date.now(), hourUtc) - Date.now()));
    }, delayMs);
    // Never hold the process open just for the timer.
    timer.unref?.();
  }

  if (options.intervalMs) {
    log(`[cron] running scheduled() every ${options.intervalMs}ms`);
    timer = setInterval(run, options.intervalMs);
    timer.unref?.();
  } else {
    const next = nextRunAt(Date.now(), hourUtc);
    if (options.runOnStart) {
      log("[cron] HOST_RUN_SCHEDULED_ON_START: running scheduled() now");
      arm(1_000);
    } else {
      log(
        `[cron] next scheduled() at ${new Date(next).toISOString()} (cron "${cron}")`,
      );
      arm(next - Date.now());
    }
  }

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer as ReturnType<typeof setTimeout>);
    },
    runNow: run,
    nextRunAt: () =>
      options.intervalMs ? undefined : nextRunAt(Date.now(), hourUtc),
    lastRunAt: () => lastRun,
  };
}
