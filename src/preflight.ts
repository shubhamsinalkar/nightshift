/**
 * Checks before a shift starts. Any failure refuses the shift.
 *
 *   npm run preflight
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths, readEnv, ROOT, target } from './config.ts';
import { Git } from './git.ts';
import { npmCommand, run, type RunResult } from './proc.ts';

export interface CheckOutcome {
  name: string;
  ok: boolean;
  detail: string;
}

export const MIN_FREE_BYTES = 2 * 1024 ** 3;

export const LAPTOP_CHECKLIST: readonly string[] = [
  'Sleep is set to "never" while plugged in (Settings > System > Power).',
  'Windows Update is paused (Settings > Windows Update > Pause updates).',
  'The lid is set to "do nothing" when closed (Control Panel > Power Options > Lid close action).',
  'The charger is connected.',
];

export interface PreflightDeps {
  run: (cmd: string, args: readonly string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<RunResult>;
  env: Record<string, string | undefined>;
  freeBytes: (dir: string) => number;
  /** Runs `npm test` on the target's default branch. */
  targetTests: () => Promise<RunResult>;
  /** Skipped when a shift is already in progress: the clone is in use. */
  skipTargetTests?: boolean;
  root: string;
}

const first = (text: string): string => text.trim().split(/\r?\n/)[0]?.slice(0, 120) ?? '';

/** A CLI check: the program starts and exits 0. */
async function cliCheck(deps: PreflightDeps, name: string, cmd: string, args: string[]): Promise<CheckOutcome> {
  try {
    const r = await deps.run(cmd, args, { timeoutMs: 60_000 });
    const detail = first(r.stdout) || first(r.stderr) || `exit ${r.code}`;
    return { name, ok: r.code === 0, detail: r.code === 0 ? detail : `exit ${r.code}: ${detail}` };
  } catch (err) {
    return { name, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function runPreflight(deps: PreflightDeps): Promise<CheckOutcome[]> {
  const results: CheckOutcome[] = [];
  results.push(await cliCheck(deps, 'tirion', 'tirion', ['--version']));
  results.push(await cliCheck(deps, 'gh auth', 'gh', ['auth', 'status']));
  results.push(await cliCheck(deps, 'claude auth', 'claude', ['auth', 'status']));
  results.push(await cliCheck(deps, 'git', 'git', ['--version']));

  const groq = deps.env.GROQ_API_KEY?.trim();
  results.push({ name: 'GROQ_API_KEY', ok: Boolean(groq), detail: groq ? 'set' : 'not set (see .env.example)' });

  const free = deps.freeBytes(deps.root);
  const gb = (free / 1024 ** 3).toFixed(1);
  results.push({ name: 'disk space', ok: free >= MIN_FREE_BYTES, detail: `${gb} GB free, need at least 2 GB` });

  if (deps.skipTargetTests) {
    results.push({ name: `target tests on ${target.defaultBranch}`, ok: true, detail: 'skipped: a shift is in progress and uses the clone' });
  } else {
    try {
      const r = await deps.targetTests();
      const tail = `${r.stdout}\n${r.stderr}`.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 200);
      results.push({ name: `target tests on ${target.defaultBranch}`, ok: r.code === 0 && !r.timedOut, detail: r.code === 0 ? 'green' : tail });
    } catch (err) {
      results.push({ name: `target tests on ${target.defaultBranch}`, ok: false, detail: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

export function formatPreflight(results: readonly CheckOutcome[]): string {
  const lines = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}: ${r.detail}`);
  return [...lines, '', 'Before you leave the laptop:', ...LAPTOP_CHECKLIST.map((c) => `  [ ] ${c}`)].join('\n');
}

export const allPassed = (results: readonly CheckOutcome[]): boolean => results.every((r) => r.ok);

/** Real dependencies: the CLIs, the disk of `root`, and `npm test` on master in the target clone. */
export function realDeps(opts: { skipTargetTests?: boolean } = {}): PreflightDeps {
  return {
    run,
    env: { ...readEnv() },
    freeBytes: (dir) => {
      const s = fs.statfsSync(dir);
      return s.bavail * s.bsize;
    },
    targetTests: async () => {
      const git = new Git(paths.target);
      await git.raw(['checkout', '-f', target.defaultBranch]);
      await git.discardChanges();
      const [cmd, args] = npmCommand(['test']);
      return run(cmd, args, { cwd: paths.target, timeoutMs: 10 * 60_000 });
    },
    ...(opts.skipTargetTests ? { skipTargetTests: true } : {}),
    root: ROOT,
  };
}

async function main(): Promise<void> {
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const results = await runPreflight(realDeps());
  console.log(formatPreflight(results));
  if (!allPassed(results)) process.exitCode = 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : err);
    process.exitCode = 1;
  });
}
