import fs from 'node:fs';
import path from 'node:path';
import type { BatchIssue } from '../batches.ts';
import type { Counterexample } from '../ledger.ts';
import { sleep } from '../proc.ts';

export interface FixRequest {
  batchId: string;
  rule: string;
  ruleKey: string;
  file: string;
  /** The issues the Scout tagged `fix`. */
  issues: BatchIssue[];
  /** Working copy of the target, already on `fix/<batchId>`. */
  cwd: string;
  /** Set on the second try after a differential check found a difference. */
  counterexample?: Counterexample;
}

export interface FixResult {
  /** The model that made the edit, for the ledger and the report. */
  model: string;
}

/**
 * Edits the working copy to fix the batch's issues. It must not commit:
 * Cobbler commits the diff itself. The real Fixer (Tirion) comes in M4.
 */
export type Fixer = (req: FixRequest) => Promise<FixResult>;

export const STUB_MODEL = 'stub';

/**
 * Stub fixer for tests and the crash test: appends one comment line to the
 * batch's file after an optional delay (so a kill can land mid-fix).
 */
export function createStubFixer(opts: { delayMs?: number } = {}): Fixer {
  return async (req) => {
    if (opts.delayMs) await sleep(opts.delayMs);
    const file = path.join(req.cwd, req.file);
    const note = req.counterexample ? ' (retry)' : '';
    fs.appendFileSync(file, `// cobbler stub fix for ${req.batchId}${note}\n`);
    return { model: STUB_MODEL };
  };
}
