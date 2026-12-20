import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root (one level above src/). */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const paths = {
  root: ROOT,
  state: path.join(ROOT, 'state'),
  ledger: path.join(ROOT, 'state', 'ledger.json'),
  checkpoints: path.join(ROOT, 'state', 'checkpoints'),
  batches: path.join(ROOT, 'state', 'batches.json'),
  runs: path.join(ROOT, 'runs'),
  work: path.join(ROOT, 'work'),
  target: path.join(ROOT, 'work', 'expr-eval'),
  base: path.join(ROOT, 'work', 'base'),
} as const;

export const target = {
  repo: 'shubhamsinalkar/expr-eval',
  defaultBranch: 'master',
  sonarProjectKey: 'shubhamsinalkar_expr-eval',
  sonarBaseUrl: 'https://sonarcloud.io',
} as const;

const MINUTE = 60_000;

export const timing = {
  heartbeatMs: MINUTE,
  batchSpacingMs: 20 * MINUTE,
  gatePollMs: MINUTE,
  gateTimeoutMs: 15 * MINUTE,
  idleSonarRecheckMs: 15 * MINUTE,
  fixerTimeoutSec: 900,
  fixerRetryDelayMs: MINUTE,
  fixerRetries: 3,
  limitDefaultSleepMs: 30 * MINUTE,
} as const;

export const batching = {
  maxIssuesPerBatch: 15,
  sourceDir: 'src/',
} as const;

export const check = {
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
    return value ? value : undefined;
  };
  return {
    GROQ_API_KEY: pick('GROQ_API_KEY'),
    GEMINI_API_KEY: pick('GEMINI_API_KEY'),
    SONAR_TOKEN: pick('SONAR_TOKEN'),
  };
}

/** Shift folder name for a date: runs/<YYYY-MM-DD>/ (local date). */
export function runDateFolder(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return path.join(paths.runs, `${y}-${m}-${d}`);
}
