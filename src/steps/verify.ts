import type { Ledger, LedgerEntry } from '../ledger.ts';

export interface VerifyRequest {
  entry: LedgerEntry;
  cwd: string;
  /** Inputs the differential check ran, for the PR body. */
  inputs: number;
  /** For recording the intermediate statuses (`pushed`, `pr_open`). */
  ledger: Ledger;
}

export type VerifyOutcome =
  | { status: 'kept'; prUrl?: string; prNumber?: number }
  | { status: 'gate_pending'; prUrl?: string; prNumber?: number }
  | { status: 'rejected'; reason: string; prUrl?: string; prNumber?: number };

/** npm test, push, PR, PR quality gate. The real one comes in M6. */
export type Verifier = (req: VerifyRequest) => Promise<VerifyOutcome>;

/** Stub verifier: keeps every batch without pushing anything. */
export const stubVerifier: Verifier = async () => ({ status: 'kept' });
