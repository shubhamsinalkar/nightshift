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
  /** Fixer calls in the current pass: 1 = first fix, 2 = the counterexample retry. */
  attempts: number;
  /** Whether the one end-of-shift retry has been used. */
  retried: boolean;
  model?: string;
  prUrl?: string;
  prNumber?: number;
  reason?: string;
  counterexample?: Counterexample;
  /** Inputs the differential check ran (for the PR body and the report). */
  inputs?: number;
  triage?: TriageTag[];
  /** One item per change of status or reason, oldest first. */
  history: HistoryItem[];
  updatedAt: string;
}

export interface HistoryItem {
  status: BatchStatus;
  reason?: string;
  at: string;
}

export interface LedgerData {
  version: 1;
  batches: Record<string, LedgerEntry>;
}

/**
 * Statuses after which nothing moves (gate_pending is not one of them).
 * The one exception is the retry, `rejected` -> `planned` (see canRetry).
 */
export const TERMINAL: ReadonlySet<BatchStatus> = new Set(['skipped', 'kept', 'rejected']);

/** Statuses of a batch that started and has not finished its workflow run. */
export const IN_PROGRESS: ReadonlySet<BatchStatus> = new Set([
  'branched',
  'fixed',
  'checked',
  'pushed',
  'pr_open',
]);

/** Rejection reasons that the end-of-shift retry may retry. */
export const RETRYABLE_REASONS: ReadonlySet<string> = new Set(['tests', 'behavior-change', 'error']);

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
 * or rejected, since those rank after it. The only backward move is the
 * retry, `rejected` -> `planned`, allowed when canRetry(entry) holds.
 */
export function canTransition(entry: TransitionSubject, to: BatchStatus): boolean {
  const from = entry.status;
  if (from === to) return true;
  if (from === 'rejected' && to === 'planned') return canRetry(entry);
  if (TERMINAL.has(from)) return false;
  if (to === 'skipped') return from === 'planned';
  return RANK[to] > RANK[from];
}

export type TransitionSubject = Pick<LedgerEntry, 'status' | 'reason' | 'retried'>;

/**
 * Whether a rejected batch may go back to `planned` for the end-of-shift retry
 * with the other Fixer model: only for reason tests, behavior-change or error,
 * and only while `retried` is false.
 */
export function canRetry(entry: TransitionSubject): boolean {
  return (
    entry.status === 'rejected' &&
    entry.reason !== undefined &&
    RETRYABLE_REASONS.has(entry.reason) &&
    !entry.retried
  );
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

export type NewBatch = Pick<LedgerEntry, 'batchId' | 'rule' | 'file'> & { issues: readonly { key: string }[] };

export type EntryPatch = Partial<Omit<LedgerEntry, 'batchId' | 'status' | 'retried' | 'history' | 'updatedAt'>>;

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
      const at = this.now().toISOString();
      data.batches[b.batchId] = {
        batchId: b.batchId,
        rule: b.rule,
        file: b.file,
        issueKeys: b.issues.map((i) => i.key),
        status: 'planned',
        attempts: 0,
        retried: false,
        history: [{ status: 'planned', at }],
        updatedAt: at,
      };
      changed = true;
    }
    if (changed) writeLedger(this.file, data);
    return data;
  }

  /**
   * Moves a batch to `status`, merging `patch`. Throws on a backward move,
   * except the retry (`rejected` -> `planned`, see canRetry), which sets
   * `retried`, resets `attempts` to 0 and clears the pass's `reason`,
   * `counterexample` and `inputs`; the old reason stays in `history`. A change
   * of status or reason appends one history item.
   */
  transition(batchId: string, status: BatchStatus, patch: EntryPatch = {}): LedgerEntry {
    const data = this.read();
    const entry = data.batches[batchId];
    if (!entry) throw new Error(`Unknown batch ${batchId}`);
    if (!canTransition(entry, status)) {
      throw new LedgerTransitionError(batchId, entry.status, status);
    }
    const at = this.now().toISOString();
    const next: LedgerEntry = { ...entry, ...patch, batchId, status, updatedAt: at };
    if (entry.status === 'rejected' && status === 'planned') {
      next.attempts = 0;
      next.retried = true;
      delete next.reason;
      delete next.counterexample;
      delete next.inputs;
    }
    const history = [...(entry.history ?? [])];
    if (status !== entry.status || next.reason !== entry.reason) {
      const item: HistoryItem = { status, at };
      if (next.reason !== undefined) item.reason = next.reason;
      history.push(item);
    }
    next.history = history;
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

  /** Sends a rejected batch back to `planned` for the end-of-shift retry. */
  retry(batchId: string, patch: EntryPatch = {}): LedgerEntry {
    return this.transition(batchId, 'planned', patch);
  }

  /** The batch started but not finished, if any (see IN_PROGRESS). */
  inProgress(): LedgerEntry | undefined {
    return this.all().find((e) => IN_PROGRESS.has(e.status));
  }
}
