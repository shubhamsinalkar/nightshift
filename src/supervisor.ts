/**
 * Starts the shift as a child process and restarts it when it dies before the
 * shift's end time.
 *
 *   npm run shift -- [--hours 6] [--chaos 0] [--fresh] [--seed <n>] [--skip-preflight]
 *
 * Order: preflight (any failure refuses the shift), `--fresh` (new shifts
 * only), then the shift. With `--chaos <n>` the child is killed at `n` random
 * moments (seeded, logged as `chaos.kill`) and the restart resumes the batch.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { mulberry32 } from './diff/inputs.ts';
import { chaos as chaosConfig, paths, readEnv, ROOT, runDateFolder, target } from './config.ts';
import { freshShift } from './fresh.ts';
import { Gh } from './gh.ts';
import { Git } from './git.ts';
import { Logger } from './log.ts';
import { allPassed, formatPreflight, realDeps, runPreflight } from './preflight.ts';
import { killTree, sleep } from './proc.ts';
import { openShift, readShiftState } from './shift.ts';

/**
 * Kill moments, as offsets in ms from the start of the window: `kills` of them,
 * sorted, drawn from the 15%..75% part of the window (so the restart still has
 * time to resume and finish a batch). The same seed gives the same moments.
 */
export function chaosOffsets(kills: number, windowMs: number, seed: number): number[] {
  const rng = mulberry32(seed);
  return Array.from({ length: kills }, () => Math.round(windowMs * (0.15 + 0.6 * rng()))).sort((a, b) => a - b);
}

export interface SupervisorOptions {
  /** Starts the shift process. */
  start: () => ChildProcess;
  /** Epoch ms the shift ends at; no restart after it. */
  endsAt: () => number;
  /** Offsets in ms after the start of the supervisor. */
  kills: number[];
  killTree: (pid: number) => void;
  onKill: (pid: number, n: number) => void;
  log: (message: string) => void;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  restartDelayMs?: number;
  /** Give up after this many quick failures in a row (a crash loop). */
  maxQuickFailures?: number;
}

const QUICK_MS = 30_000;

/** Runs the shift to its end. Resolves with the last exit code (0 when it ended). */
export async function supervise(opts: SupervisorOptions): Promise<number> {
  const now = opts.now ?? Date.now;
  const wait = opts.wait ?? ((ms: number) => sleep(ms));
  const startedAt = now();
  const pending = [...opts.kills];
  let killed = 0;
  let quickFailures = 0;
  const maxQuick = opts.maxQuickFailures ?? 5;

  for (;;) {
    const launched = now();
    const child = opts.start();
    let chaosKill = false;
    const timers: NodeJS.Timeout[] = [];
    const next = pending.shift();
    if (next !== undefined && child.pid !== undefined) {
      const pid = child.pid;
      timers.push(
        setTimeout(() => {
          chaosKill = true;
          killed++;
          opts.onKill(pid, killed);
          opts.killTree(pid);
        }, Math.max(0, startedAt + next - now())),
      );
    }
    const code = await new Promise<number>((resolve) => {
      child.once('error', () => resolve(1));
      child.once('exit', (c, signal) => resolve(c ?? (signal ? 143 : 1)));
    });
    for (const t of timers) clearTimeout(t);
    // A chaos kill that did not land (the child exited first) is not spent.
    if (!chaosKill && next !== undefined) pending.unshift(next);

    if (code === 0) return 0;
    if (now() >= opts.endsAt()) {
      opts.log(`Shift process exited with ${code} after the end time; not restarting.`);
      return code;
    }
    quickFailures = !chaosKill && now() - launched < QUICK_MS ? quickFailures + 1 : 0;
    if (quickFailures >= maxQuick) {
      opts.log(`Shift process failed ${quickFailures} times in a row within ${QUICK_MS / 1000} s; giving up.`);
      return code;
    }
    opts.log(`Shift process exited with ${code}${chaosKill ? ' (chaos kill)' : ''}; restarting.`);
    await wait(opts.restartDelayMs ?? 3000);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      hours: { type: 'string', default: '6' },
      chaos: { type: 'string', default: String(chaosConfig.defaultKills) },
      fresh: { type: 'boolean', default: false },
      seed: { type: 'string' },
      'skip-preflight': { type: 'boolean', default: false },
    },
  });
  const hours = Number(values.hours);
  const kills = Number(values.chaos);
  if (!Number.isFinite(hours) || hours <= 0) throw new Error('--hours must be a number > 0');
  if (!Number.isInteger(kills) || kills < 0) throw new Error('--chaos must be a whole number >= 0');
  const seed = values.seed === undefined ? Date.now() % 2 ** 32 : Number(values.seed);

  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

  const saved = readShiftState(paths.shift);
  const resuming = openShift(saved, new Date(), hours).resumed;
  if (resuming && values.fresh) throw new Error('--fresh starts a new shift, but a shift is in progress: let it end, or delete state/shift.json.');

  if (!values['skip-preflight']) {
    const results = await runPreflight(realDeps({ skipTargetTests: resuming }));
    console.log(formatPreflight(results));
    if (!allPassed(results)) throw new Error('Preflight failed: the shift was not started.');
  }

  const now = new Date();
  const supervisorLog = new Logger({ file: path.join(runDateFolder(now), 'log.jsonl'), runId: `supervisor-${now.toISOString().replace(/[:.]/g, '-')}` });
  if (values.fresh) {
    const result = await freshShift({
      root: paths.root,
      stateDir: paths.state,
      git: new Git(paths.target),
      gh: new Gh(target.repo),
      baseBranch: target.defaultBranch,
      logger: supervisorLog,
    });
    console.log(`Fresh shift: closed PRs [${result.closedPrs.join(', ')}], deleted ${result.localBranches.length} local and ${result.remoteBranches.length} remote fix branches, state archived to ${result.archivedTo ?? '(none)'}.`);
  }

  const windowMs = hours * 3_600_000;
  const offsets = chaosOffsets(kills, windowMs, seed);
  if (kills > 0) console.log(`Chaos: ${kills} kill(s) at +${offsets.map((o) => `${Math.round(o / 60_000)} min`).join(', +')} (seed ${seed}).`);

  const shiftScript = path.join(ROOT, 'src', 'shift.ts');
  const code = await supervise({
    start: () =>
      spawn(process.execPath, ['--import', 'tsx', shiftScript, '--hours', String(hours)], {
        cwd: ROOT,
        shell: false,
        windowsHide: true,
        stdio: 'inherit',
      }),
    // The shift process writes the shift's end time; before it exists, the window from now.
    endsAt: () => {
      const s = readShiftState(paths.shift);
      return s && !s.endedAt ? Date.parse(s.endsAt) : now.getTime() + windowMs;
    },
    kills: offsets,
    killTree,
    onKill: (pid, n) => {
      const s = readShiftState(paths.shift);
      const logger = s
        ? new Logger({ file: path.join(runDateFolder(new Date(s.startedAt)), 'log.jsonl'), runId: s.runId })
        : supervisorLog;
      logger.warn('chaos.kill', { ...(s?.currentBatch ? { batch: s.currentBatch } : {}), data: { pid, n, of: kills, seed } });
      console.log(`Chaos kill ${n}/${kills}: shift pid ${pid}${s?.currentBatch ? ` during ${s.currentBatch}` : ''}`);
    },
    log: (message) => console.log(message),
  });
  process.exitCode = code;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : err);
    process.exitCode = 1;
  });
}
