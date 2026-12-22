/** A thin wrapper over headless Tirion: arguments, result parsing, limit detection. */
import { timing } from './config.ts';
import { isNetworkError } from './network.ts';
import { runTracked } from './orphan.ts';
import type { RunResult } from './proc.ts';

export interface TirionRequest {
  prompt: string;
  /** The working copy Tirion edits. */
  cwd: string;
  profile: string;
  model: string;
}

export interface TirionRun {
  exitCode: number;
  /** `exit_classification` of the JSON result; unset when there was none. */
  classification?: string;
  finalText: string;
  /** The result's `error`, or stderr when Tirion printed no JSON result. */
  error: string;
  usage?: Record<string, number>;
  /** Cobbler killed Tirion because it outran its own --timeout. */
  timedOut: boolean;
}

export type CallTirion = (req: TirionRequest) => Promise<TirionRun>;

export function tirionArgs(req: TirionRequest, timeoutSec: number = timing.fixerTimeoutSec): string[] {
  return [
    '--prompt',
    req.prompt,
    '--format',
    'result-json',
    '--prompt-permission-mode',
    'fail-on-ask',
    '--timeout',
    String(timeoutSec),
    '--cd',
    req.cwd,
    '--build-provider-profile',
    req.profile,
    '--build-base-model',
    req.model,
  ];
}

interface RawResult {
  exit_classification?: string;
  final_text?: string | null;
  error?: unknown;
  usage?: { session?: Record<string, unknown>; turn?: Record<string, unknown> };
}

const USAGE_KEYS = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'estimated_usd_micros'];

function readJson(stdout: string): RawResult | undefined {
  const lastLine = stdout.trim().split('\n').at(-1) ?? '';
  for (const text of [stdout.trim(), lastLine]) {
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value === 'object' && value !== null) return value;
    } catch {
      // not JSON: try the next candidate
    }
  }
  return undefined;
}

function errorText(error: unknown): string {
  if (error === undefined || error === null) return '';
  return typeof error === 'string' ? error : JSON.stringify(error);
}

function pickUsage(usage: RawResult['usage']): Record<string, number> | undefined {
  const source = usage?.session ?? usage?.turn;
  if (!source) return undefined;
  const picked = USAGE_KEYS.filter((k) => typeof source[k] === 'number').map((k) => [k, source[k] as number]);
  return Object.fromEntries(picked);
}

export function parseTirionResult(result: RunResult): TirionRun {
  const raw = readJson(result.stdout);
  const run: TirionRun = {
    exitCode: result.code,
    finalText: raw ? (raw.final_text ?? '') : result.stdout.slice(-2000),
    error: raw ? errorText(raw.error) : result.stderr.slice(-2000),
    timedOut: result.timedOut ?? false,
  };
  if (raw?.exit_classification) run.classification = raw.exit_classification;
  const usage = pickUsage(raw?.usage);
  if (usage) run.usage = usage;
  return run;
}

/** Calls the real CLI, with its pid saved so a later start can reap it. */
export function createTirionCall(opts: { pidFile: string }): CallTirion {
  return async (req) =>
    parseTirionResult(
      await runTracked('tirion', tirionArgs(req), {
        cwd: req.cwd,
        pidFile: opts.pidFile,
        timeoutMs: timing.fixerTimeoutSec * 1000 + timing.fixerKillGraceMs,
        detached: process.platform !== 'win32',
      }),
    );
}

export const LIMIT_PHRASES = [
  'out of quota',
  'weekly limit reached',
  'Extra usage limit reached',
  'at capacity',
  'exceeded your current quota',
  'high demand',
] as const;

const DURATION_PART = /^[\s,]*(?:and\s+)?(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/i;
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

/** The wait named by `resets in <time>`, e.g. `resets in 3h 20m`, in ms. */
export function parseResetsIn(text: string): number | undefined {
  const start = text.toLowerCase().indexOf('resets in');
  if (start === -1) return undefined;
  let rest = text.slice(start + 'resets in'.length);
  let total: number | undefined;
  for (let part = DURATION_PART.exec(rest); part; part = DURATION_PART.exec(rest)) {
    total = (total ?? 0) + Number(part[1]) * UNIT_MS[part[2]![0]!.toLowerCase()]!;
    rest = rest.slice(part[0].length);
  }
  return total;
}

export type Outcome =
  | { kind: 'done' }
  | { kind: 'limit'; detail: string; resetsInMs?: number }
  | { kind: 'connection'; detail: string }
  | { kind: 'failed'; detail: string };

/**
 * What a run means. `edited` says whether it changed files under src/: a
 * successful run that did is never read as a limit, whatever its text says.
 */
export function classifyRun(run: TirionRun, edited: boolean): Outcome {
  const succeeded = run.exitCode === 0 && run.classification === 'success';
  if (succeeded && edited) return { kind: 'done' };

  const text = `${run.error}\n${run.finalText}`;
  const phrase = LIMIT_PHRASES.find((p) => text.toLowerCase().includes(p.toLowerCase()));
  if (phrase) {
    const resetsInMs = parseResetsIn(text);
    return resetsInMs === undefined ? { kind: 'limit', detail: phrase } : { kind: 'limit', detail: phrase, resetsInMs };
  }
  // Tirion can also give up reconnecting with a plain exit 1 `failure`.
  if (run.exitCode === 75 || run.classification === 'connection_lost' || (!succeeded && isNetworkError(run.error))) {
    return { kind: 'connection', detail: run.error.slice(0, 300) };
  }
  // --timeout expiring while Tirion retries the provider is how a limit can look.
  if (run.timedOut || (run.exitCode === 143 && run.classification === 'cancelled')) {
    return { kind: 'limit', detail: 'timed out' };
  }
  if (succeeded) return { kind: 'done' };
  const why = run.error || run.finalText;
  return { kind: 'failed', detail: `exit ${run.exitCode} ${run.classification ?? 'no result'}: ${why}`.slice(0, 500) };
}
