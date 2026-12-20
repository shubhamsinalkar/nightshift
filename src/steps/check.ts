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

/** The differential check (old code vs. new code). The real one comes in M5. */
export type DiffChecker = (req: CheckRequest) => Promise<CheckResult>;

/** Stub check: always 0 differences. */
export const stubChecker: DiffChecker = async () => ({ inputs: 0, differences: 0 });
