import path from 'node:path';
import { diffCheck, paths as defaultPaths, target } from '../config.ts';
import { buildCopy, ensureBaseWorktree } from '../diff/copies.ts';
import { differentialCheck } from '../diff/run.ts';
import { Git } from '../git.ts';
import type { Counterexample } from '../ledger.ts';

export interface CheckRequest {
  batchId: string;
  /** Working copy on the batch branch (new code). */
  cwd: string;
}

export interface CheckResult {
  inputs: number;
  differences: number;
  counterexample?: Counterexample;
}

/** The differential check (old code vs. new code). */
export type DiffChecker = (req: CheckRequest) => Promise<CheckResult>;

/** Stub check: always 0 differences. */
export const stubChecker: DiffChecker = async () => ({ inputs: 0, differences: 0 });

export interface DiffCheckerOptions {
  /** `work/base`: a worktree of the default branch (the old code). */
  baseDir?: string;
  baseBranch?: string;
  /** The Rollup binary used to build both copies; defaults to the clone's own. */
  rollupBin?: string;
  /** Entry point of the built target, relative to each copy. */
  entry?: string;
  inputs?: number;
  /** Builds a copy; replaced in tests whose fixture target needs no build. */
  build?: (dir: string) => Promise<void>;
}

/**
 * The real differential check: `work/base` (old) against the copy in
 * `req.cwd` (new), 2,000 seeded inputs, one child process per copy. Both
 * copies are rebuilt first, so a changed branch is never compared by its old bundle.
 */
export function createDiffChecker(options: DiffCheckerOptions = {}): DiffChecker {
  const baseDir = options.baseDir ?? defaultPaths.base;
  const baseBranch = options.baseBranch ?? target.defaultBranch;
  const entry = options.entry ?? path.join('dist', 'bundle.js');
  return async ({ batchId, cwd }) => {
    const rollupBin = options.rollupBin ?? path.join(cwd, 'node_modules', 'rollup', 'dist', 'bin', 'rollup');
    const build = options.build ?? ((dir: string) => buildCopy(dir, rollupBin));
    await ensureBaseWorktree(new Git(cwd), baseDir, baseBranch);
    await Promise.all([build(baseDir), build(cwd)]);
    return differentialCheck({ batchId, baseDir, newDir: cwd, entry, count: options.inputs ?? diffCheck.inputsPerBatch });
  };
}
