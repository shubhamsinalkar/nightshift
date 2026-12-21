import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Counterexample } from '../ledger.ts';
import { run } from '../proc.ts';
import { type DiffInput, type Encoded, generateInputs, type HarvestedExpr, harvestExpressions, hashSeed, type ParserNames } from './inputs.ts';

export const WORKER_PATH = fileURLToPath(new URL('./worker.mjs', import.meta.url));

export interface DiffResult {
  inputs: number;
  differences: number;
  counterexample?: Counterexample;
}

export interface Described extends ParserNames {
  exprs: HarvestedExpr[];
}

export interface WorkerCall {
  /** Folder of the copy of the target to load. */
  dir: string;
  /** Entry point relative to `dir`, e.g. `dist/bundle.js`. */
  entry: string;
  timeoutMs?: number;
}

/** Sends one request to a worker process loaded with one copy of the target. */
async function callWorker<T>(call: WorkerCall, request: object): Promise<T> {
  const result = await run(process.execPath, [WORKER_PATH, call.dir, call.entry], {
    input: JSON.stringify(request),
    timeoutMs: call.timeoutMs ?? 300_000,
  });
  if (result.code !== 0 || result.timedOut) {
    const why = result.timedOut ? 'timed out' : `exited ${result.code}`;
    throw new Error(`Check worker for ${call.dir} ${why}: ${result.stderr.trim().slice(0, 500)}`);
  }
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new Error(`Check worker for ${call.dir} gave no JSON: ${result.stdout.slice(0, 200)}`);
  }
}

export const describeParser = (call: WorkerCall, exprs: string[]): Promise<Described> => callWorker<Described>(call, { mode: 'describe', exprs });

export async function evaluateAll(call: WorkerCall, inputs: DiffInput[], inputTimeoutMs?: number): Promise<Encoded[]> {
  const { results } = await callWorker<{ results: Encoded[] }>(call, { mode: 'eval', inputs, timeoutMs: inputTimeoutMs });
  if (results.length !== inputs.length) throw new Error(`Check worker for ${call.dir} answered ${results.length} of ${inputs.length} inputs`);
  return results;
}

/**
 * The first input where the two result lists differ, as a counterexample, and
 * how many inputs differ. Results are compared as their encoded JSON: it keeps
 * -0, NaN and undefined apart, and compares arrays deeply.
 */
export function compareResults(
  inputs: readonly DiffInput[],
  before: readonly Encoded[],
  after: readonly Encoded[],
): { differences: number; counterexample?: Counterexample } {
  let differences = 0;
  let counterexample: Counterexample | undefined;
  inputs.forEach((input, i) => {
    if (JSON.stringify(before[i]) === JSON.stringify(after[i])) return;
    differences++;
    counterexample ??= { expr: input.expr, vars: input.vars, before: before[i], after: after[i] };
  });
  return counterexample ? { differences, counterexample } : { differences };
}

export interface DifferentialOptions {
  batchId: string;
  /** The old code (`master`) and the new code (the batch branch), both built. */
  baseDir: string;
  newDir: string;
  entry: string;
  count: number;
  /** Folder of the target's test files, where expressions are harvested. */
  testDir?: string;
}

/** Runs the differential check on two built copies of the target. */
export async function differentialCheck(opts: DifferentialOptions): Promise<DiffResult> {
  const base = { dir: opts.baseDir, entry: opts.entry };
  const harvested = harvestExpressions(opts.testDir ?? path.join(opts.baseDir, 'test'));
  const described = await describeParser(base, harvested);
  const inputs = generateInputs({ seed: hashSeed(opts.batchId), count: opts.count, harvested: described.exprs, names: described });

  const [before, after] = await Promise.all([evaluateAll(base, inputs), evaluateAll({ dir: opts.newDir, entry: opts.entry }, inputs)]);
  return { inputs: inputs.length, ...compareResults(inputs, before, after) };
}
