import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root (one level above src/). */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export interface Paths {
  root: string;
  state: string;
  ledger: string;
  checkpoints: string;
  batches: string;
  /** The Fixer's child process, while one runs (see orphan.ts). */
  fixerPid: string;
  /** Ledger of manual `npm run fix` runs on batches no shift has planned. */
  manualLedger: string;
  /** The current shift's id, start and end time (see shift.ts). */
  shift: string;
  runs: string;
  work: string;
  target: string;
  base: string;
}

/**
 * All paths below a home folder. The real shift uses the repository root;
 * the crash test points `home` and `target` at temp folders.
 */
export function makePaths(home: string, targetDir?: string): Paths {
  const state = path.join(home, 'state');
  const work = path.join(home, 'work');
  return {
    root: home,
    state,
    ledger: path.join(state, 'ledger.json'),
    checkpoints: path.join(state, 'checkpoints'),
    batches: path.join(state, 'batches.json'),
    fixerPid: path.join(state, 'fixer.pid.json'),
    manualLedger: path.join(state, 'manual', 'ledger.json'),
    shift: path.join(state, 'shift.json'),
    runs: path.join(home, 'runs'),
    work,
    target: targetDir ?? path.join(work, 'expr-eval'),
    base: path.join(work, 'base'),
  };
}

export const paths: Paths = makePaths(ROOT);

export const target = {
  repo: 'shubhamsinalkar/expr-eval',
  defaultBranch: 'master',
  sonarProjectKey: 'shubhamsinalkar_expr-eval',
  sonarOrganization: 'shubhamsinalkar',
  sonarBaseUrl: 'https://sonarcloud.io',
} as const;

const MINUTE = 60_000;

export const timing = {
  heartbeatMs: MINUTE,
  batchSpacingMs: 20 * MINUTE,
  gatePollMs: MINUTE,
  gateTimeoutMs: 15 * MINUTE,
  idleSonarRecheckMs: 15 * MINUTE,
  /** The target's `npm test` (a build plus mocha). */
  testTimeoutMs: 10 * MINUTE,
  fixerTimeoutSec: 900,
  /** How long past its own --timeout Tirion may run before Cobbler kills it. */
  fixerKillGraceMs: 2 * MINUTE,
  fixerRetryDelayMs: MINUTE,
  fixerRetries: 3,
  limitDefaultSleepMs: 30 * MINUTE,
  /** How long a Fixer profile is left alone after its connection stayed lost. */
  connectionSleepMs: 5 * MINUTE,
} as const;

export const batching = {
  maxIssuesPerBatch: 15,
  sourceDir: 'src/',
} as const;

export const diffCheck = {
  inputsPerBatch: 2000,
} as const;

export const models = {
  agents: 'groq:openai/gpt-oss-20b',
  fixer: { profile: 'claude-plan', model: 'claude-sonnet-5-5' },
  fixerBackup: { profile: 'google', model: 'gemini-3.5-flash-lite' },
} as const;

export const chaos = {
  defaultKills: 0,
} as const;

export interface Env {
  GROQ_API_KEY?: string;
  GEMINI_API_KEY?: string;
  SONAR_TOKEN?: string;
}

/** Reads secrets from the environment. Never logs or persists them. */
export function readEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const pick = (key: keyof Env): string | undefined => {
    const value = source[key]?.trim();
    return value || undefined;
  };
  return {
    GROQ_API_KEY: pick('GROQ_API_KEY'),
    GEMINI_API_KEY: pick('GEMINI_API_KEY'),
    SONAR_TOKEN: pick('SONAR_TOKEN'),
  };
}

/** Shift folder name for a date: runs/<YYYY-MM-DD>/ (local date). */
export function runDateFolder(date: Date = new Date(), runsDir: string = paths.runs): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return path.join(runsDir, `${y}-${m}-${d}`);
}
