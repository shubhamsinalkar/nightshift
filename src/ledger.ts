import fs from 'node:fs';
import { writeJsonAtomic } from './fsutil.ts';

export type BatchStatus =
  | 'planned'
  | 'skipped'
  | 'branched'
  | 'fixed'
  | 'checked'
  | 'pushed'
  | 'pr_open'
  | 'kept'
  | 'rejected'
  | 'gate_pending';

export type TriageVerdict = 'fix' | 'likely_false_positive' | 'skip';

export interface TriageTag {
  issueKey: string;
  verdict: TriageVerdict;
  reason: string;
}

export interface Counterexample {
  expr: string;
  vars: Record<string, unknown>;
  before: unknown;
  after: unknown;
}

export interface LedgerEntry {
  batchId: string;
  rule: string;
  file: string;
  issueKeys: string[];
  status: BatchStatus;
  attempts: number;
  model?: string;
  prUrl?: string;
  prNumber?: number;
  reason?: string;
  counterexample?: Counterexample;
  triage?: TriageTag[];
  updatedAt: string;
}

export interface LedgerData {
  version: 1;
  batches: Record<string, LedgerEntry>;
}

/** Statuses after which nothing moves (gate_pending is not one of them). */
export const TERMINAL: ReadonlySet<BatchStatus> = new Set(['skipped', 'kept', 'rejected']);

/** Forward order of the batch pipeline. kept/rejected are both final. */
const RANK: Record<BatchStatus, number> = {
  planned: 0,
  skipped: 1,
  branched: 1,
  fixed: 2,
  checked: 3,
  pushed: 4,
  pr_open: 5,
  gate_pending: 6,
  kept: 7,
  rejected: 7,
};

/**
 * Whether a batch may move from `from` to `to`. Statuses only move forward;
 * re-applying the current status is allowed so a re-run step stays
 * idempotent. `skipped` is reachable only from `planned`, and a final status
 * (skipped, kept, rejected) never changes. gate_pending can still become kept
 * or rejected, since those rank after it.
 */
export function canTransition(from: BatchStatus, to: BatchStatus): boolean {
  if (from === to) return true;
  if (TERMINAL.has(from)) return false;
  if (to === 'skipped') return from === 'planned';
  return RANK[to] > RANK[from];
}

export class LedgerTransitionError extends Error {
  constructor(
    readonly batchId: string,
    readonly from: BatchStatus,
    readonly to: BatchStatus,
  ) {
    super(`Illegal ledger transition for ${batchId}: ${from} -> ${to}`);
    this.name = 'LedgerTransitionError';
  }
}

export function emptyLedger(): LedgerData {
  return { version: 1, batches: {} };
}

export function readLedger(file: string): LedgerData {
  if (!fs.existsSync(file)) return emptyLedger();
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LedgerData>;
  if (parsed.version !== 1 || typeof parsed.batches !== 'object' || parsed.batches === null) {
    throw new Error(`Unrecognised ledger format in ${file}`);
  }
  return parsed as LedgerData;
}

/** Atomic write: temp file, then rename. */
export function writeLedger(file: string, data: LedgerData): void {
  writeJsonAtomic(file, data);
}

export type NewBatch = Pick<LedgerEntry, 'batchId' | 'rule' | 'file' | 'issueKeys'>;

export type EntryPatch = Partial<Omit<LedgerEntry, 'batchId' | 'status' | 'updatedAt'>>;

/**
 * File-backed ledger. Every operation re-reads the file and writes it back
 * atomically, so the file on disk is always the source of truth, even across
 * process restarts.
 */
export class Ledger {
  constructor(
    readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  read(): LedgerData {
    return readLedger(this.file);
  }

  get(batchId: string): LedgerEntry | undefined {
    return this.read().batches[batchId];
  }

  all(): LedgerEntry[] {
    return Object.values(this.read().batches);
  }

  /** Adds batches as `planned`. Existing entries are left untouched (idempotent). */
  plan(batches: NewBatch[]): LedgerData {
    const data = this.read();
    let changed = false;
    for (const b of batches) {
      if (data.batches[b.batchId]) continue;
      data.batches[b.batchId] = {
        batchId: b.batchId,
        rule: b.rule,
        file: b.file,
        issueKeys: [...b.issueKeys],
        status: 'planned',
        attempts: 0,
        updatedAt: this.now().toISOString(),
      };
      changed = true;
    }
    if (changed) writeLedger(this.file, data);
    return data;
  }

  /** Moves a batch to `status`, merging `patch`. Throws on a backward move. */
  transition(batchId: string, status: BatchStatus, patch: EntryPatch = {}): LedgerEntry {
    const data = this.read();
    const entry = data.batches[batchId];
    if (!entry) throw new Error(`Unknown batch ${batchId}`);
    if (!canTransition(entry.status, status)) {
      throw new LedgerTransitionError(batchId, entry.status, status);
    }
    const next: LedgerEntry = {
      ...entry,
      ...patch,
      batchId,
      status,
      updatedAt: this.now().toISOString(),
    };
    data.batches[batchId] = next;
    writeLedger(this.file, data);
    return next;
  }

  /** Updates fields without changing the status. */
  update(batchId: string, patch: EntryPatch): LedgerEntry {
    const entry = this.get(batchId);
    if (!entry) throw new Error(`Unknown batch ${batchId}`);
    return this.transition(batchId, entry.status, patch);
  }

  /** The batch started but not finished, if any (not planned, not final, not gate_pending). */
  inProgress(): LedgerEntry | undefined {
    return this.all().find(
      (e) => e.status !== 'planned' && e.status !== 'gate_pending' && !TERMINAL.has(e.status),
    );
  }
}
