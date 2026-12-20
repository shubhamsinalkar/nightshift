import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type BatchStatus,
  canRetry,
  canTransition,
  IN_PROGRESS,
  Ledger,
  type LedgerEntry,
  LedgerTransitionError,
  readLedger,
  writeLedger,
} from '../src/ledger.ts';
import { writeFileAtomic } from '../src/fsutil.ts';
import { makeTempDir, removeDir } from './helpers.ts';

const batch = (id: string) => ({
  batchId: id,
  rule: 'S7773',
  file: 'src/functions.js',
  issues: [{ key: `${id}-k1` }, { key: `${id}-k2` }],
});

describe('atomic writes', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = makeTempDir('cobbler ledger ');
    file = path.join(dir, 'state', 'ledger.json');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    removeDir(dir);
  });

  it('writes through a temp file in the same folder, then renames it into place', () => {
    const rename = vi.spyOn(fs, 'renameSync');
    writeLedger(file, { version: 1, batches: {} });

    expect(rename).toHaveBeenCalledTimes(1);
    const [from, to] = rename.mock.calls[0]!;
    expect(to).toBe(file);
    expect(path.dirname(String(from))).toBe(path.dirname(file));
    expect(String(from)).toMatch(/\.tmp$/);
    expect(readLedger(file)).toEqual({ version: 1, batches: {} });
  });

  it('leaves no temp files behind', () => {
    const ledger = new Ledger(file);
    ledger.plan([batch('a'), batch('b')]);
    ledger.transition('a', 'branched');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['ledger.json']);
  });

  it('keeps the old file intact and cleans up when the rename fails', () => {
    const ledger = new Ledger(file);
    ledger.plan([batch('a')]);
    const before = fs.readFileSync(file, 'utf8');

    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('disk gone'), { code: 'EIO' });
    });
    expect(() => ledger.transition('a', 'branched')).toThrow('disk gone');

    vi.restoreAllMocks();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['ledger.json']);
  });

  it('keeps the old file intact when the process dies mid-write (write throws)', () => {
    writeFileAtomic(file, 'old');
    vi.spyOn(fs, 'writeSync').mockImplementation(() => {
      throw new Error('killed');
    });
    expect(() => writeFileAtomic(file, 'new content')).toThrow('killed');

    vi.restoreAllMocks();
    expect(fs.readFileSync(file, 'utf8')).toBe('old');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['ledger.json']);
  });

  it('retries a transient Windows EPERM on rename', () => {
    const real = fs.renameSync;
    let calls = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      calls++;
      if (calls < 3) throw Object.assign(new Error('locked'), { code: 'EPERM' });
      real(from, to);
    });
    writeFileAtomic(file, 'ok');
    expect(calls).toBe(3);
    expect(fs.readFileSync(file, 'utf8')).toBe('ok');
  });

  it('rejects a file that is not a ledger', () => {
    writeFileAtomic(file, '{"foo":1}');
    expect(() => readLedger(file)).toThrow(/Unrecognised ledger format/);
  });
});

describe('Ledger', () => {
  let dir: string;
  let file: string;
  let clock: number;
  const now = () => new Date(Date.UTC(2026, 11, 20, 22, 0, clock++));

  beforeEach(() => {
    dir = makeTempDir();
    file = path.join(dir, 'ledger.json');
    clock = 0;
  });

  afterEach(() => removeDir(dir));

  it('starts empty when the file does not exist', () => {
    const ledger = new Ledger(file, now);
    expect(ledger.all()).toEqual([]);
    expect(ledger.inProgress()).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('plans batches once; planning again keeps existing entries untouched', () => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a')]);
    ledger.transition('a', 'branched');
    ledger.plan([batch('a'), batch('b')]);

    expect(ledger.get('a')!.status).toBe('branched');
    expect(ledger.get('b')).toMatchObject({ status: 'planned', attempts: 0, issueKeys: ['b-k1', 'b-k2'] });
  });

  it('persists across instances (the file is the source of truth)', () => {
    new Ledger(file, now).plan([batch('a')]);
    new Ledger(file, now).transition('a', 'fixed', { attempts: 1, model: 'claude-sonnet-5-5' });
    expect(new Ledger(file, now).get('a')).toMatchObject({
      status: 'fixed',
      attempts: 1,
      model: 'claude-sonnet-5-5',
    });
  });

  it('stamps updatedAt on every change', () => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a')]);
    const t0 = ledger.get('a')!.updatedAt;
    const t1 = ledger.transition('a', 'branched').updatedAt;
    expect(t1 > t0).toBe(true);
  });

  it('walks the full happy path', () => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a')]);
    const path_: BatchStatus[] = ['branched', 'fixed', 'checked', 'pushed', 'pr_open', 'kept'];
    for (const s of path_) ledger.transition('a', s);
    expect(ledger.get('a')!.status).toBe('kept');
  });

  it('refuses backward moves and leaves the file unchanged', () => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a')]);
    ledger.transition('a', 'checked');
    const before = fs.readFileSync(file, 'utf8');

    expect(() => ledger.transition('a', 'fixed')).toThrow(LedgerTransitionError);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('allows re-applying the current status (idempotent re-run of a step)', () => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a')]);
    ledger.transition('a', 'fixed');
    expect(ledger.transition('a', 'fixed', { attempts: 2 })).toMatchObject({ status: 'fixed', attempts: 2 });
  });

  it('update() changes fields without changing the status', () => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a')]);
    const triage = [{ issueKey: 'a-k1', verdict: 'fix' as const, reason: 'safe' }];
    expect(ledger.update('a', { triage })).toMatchObject({ status: 'planned', triage });
  });

  it('rejects with a reason and counterexample', () => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a')]);
    ledger.transition('a', 'fixed');
    const counterexample = { expr: 'isNaN(x)', vars: { x: 'abc' }, before: true, after: false };
    ledger.transition('a', 'rejected', { reason: 'behavior-change', counterexample });
    expect(readLedger(file).batches.a).toMatchObject({ status: 'rejected', reason: 'behavior-change', counterexample });
  });

  it('throws on an unknown batch', () => {
    const ledger = new Ledger(file, now);
    expect(() => ledger.transition('nope', 'fixed')).toThrow(/Unknown batch nope/);
    expect(() => ledger.update('nope', {})).toThrow(/Unknown batch nope/);
  });

  it('appends to history when the reason changes without a status change', () => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a')]);
    ledger.transition('a', 'rejected', { reason: 'tests' });
    ledger.update('a', { reason: 'gate' });
    ledger.update('a', { reason: 'gate' });
    expect(ledger.get('a')!.history.map((h) => [h.status, h.reason])).toEqual([
      ['planned', undefined],
      ['rejected', 'tests'],
      ['rejected', 'gate'],
    ]);
  });

  it('records every status change in history, with the reason, but not re-applied statuses', () => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a')]);
    ledger.transition('a', 'branched');
    ledger.transition('a', 'fixed');
    ledger.transition('a', 'fixed', { attempts: 1 });
    ledger.transition('a', 'rejected', { reason: 'tests' });
    expect(ledger.get('a')!.history).toEqual([
      { status: 'planned', at: '2026-12-20T22:00:00.000Z' },
      { status: 'branched', at: '2026-12-20T22:00:01.000Z' },
      { status: 'fixed', at: '2026-12-20T22:00:02.000Z' },
      { status: 'rejected', reason: 'tests', at: '2026-12-20T22:00:04.000Z' },
    ]);
  });

  it('lets a batch rejected with attempts 2 retry once, never twice', () => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a')]);
    const counterexample = { expr: 'isNaN(x)', vars: { x: 'abc' }, before: true, after: false };
    ledger.transition('a', 'fixed', { attempts: 2 });
    ledger.transition('a', 'rejected', { reason: 'behavior-change', counterexample });
    expect(ledger.get('a')!.retried).toBe(false);

    const retried = ledger.retry('a', { model: 'gemini-3.5-flash-lite' });
    expect(retried).toMatchObject({ status: 'planned', attempts: 0, retried: true, model: 'gemini-3.5-flash-lite' });
    expect(retried).not.toHaveProperty('reason');
    expect(retried).not.toHaveProperty('counterexample');
    expect(retried.history.map((h) => [h.status, h.reason])).toEqual([
      ['planned', undefined],
      ['fixed', undefined],
      ['rejected', 'behavior-change'],
      ['planned', undefined],
    ]);

    // Second rejection: the one retry is used up, so the batch stays rejected.
    ledger.transition('a', 'fixed', { attempts: 2 });
    ledger.transition('a', 'rejected', { reason: 'tests' });
    expect(() => ledger.retry('a')).toThrow(LedgerTransitionError);
    expect(ledger.get('a')).toMatchObject({ status: 'rejected', attempts: 2, retried: true });
  });

  it.each(['gate', 'no-change', undefined])('refuses to retry a batch rejected for reason %s', (reason) => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a')]);
    ledger.transition('a', 'rejected', reason === undefined ? {} : { reason });
    expect(() => ledger.retry('a')).toThrow(LedgerTransitionError);
  });

  it('finds the batch in progress', () => {
    const ledger = new Ledger(file, now);
    ledger.plan([batch('a'), batch('b'), batch('c'), batch('d')]);
    ledger.transition('a', 'skipped');
    ledger.transition('b', 'pr_open');
    ledger.transition('b', 'gate_pending');
    ledger.transition('c', 'fixed');
    expect(ledger.inProgress()?.batchId).toBe('c');
  });
});

describe('IN_PROGRESS', () => {
  it('holds exactly the started, unfinished statuses', () => {
    expect([...IN_PROGRESS].sort()).toEqual(['branched', 'checked', 'fixed', 'pr_open', 'pushed']);
  });
});

describe('canRetry', () => {
  const rejected = (reason: string | undefined, retried: boolean): Pick<LedgerEntry, 'status' | 'reason' | 'retried'> =>
    reason === undefined ? { status: 'rejected', retried } : { status: 'rejected', reason, retried };

  it.each<[string | undefined, boolean, boolean]>([
    ['tests', false, true],
    ['behavior-change', false, true],
    ['error', false, true],
    ['error', true, false],
    ['tests', true, false],
    ['behavior-change', true, false],
    ['gate', false, false],
    ['no-change', false, false],
    [undefined, false, false],
  ])('reason %s with retried %s -> %s', (reason, retried, ok) => {
    expect(canRetry(rejected(reason, retried))).toBe(ok);
    expect(canTransition(rejected(reason, retried), 'planned')).toBe(ok);
  });

  it('only applies to rejected batches', () => {
    expect(canRetry({ status: 'kept', reason: 'tests', retried: false })).toBe(false);
    expect(canTransition({ status: 'skipped', reason: 'tests', retried: false }, 'planned')).toBe(false);
  });

  it('allows no other move out of rejected', () => {
    expect(canTransition(rejected('tests', false), 'branched')).toBe(false);
  });
});

describe('canTransition', () => {
  it.each<[BatchStatus, BatchStatus, boolean]>([
    ['planned', 'branched', true],
    ['planned', 'skipped', true],
    ['branched', 'skipped', false],
    ['fixed', 'branched', false],
    ['checked', 'rejected', true],
    ['pr_open', 'gate_pending', true],
    ['gate_pending', 'kept', true],
    ['gate_pending', 'rejected', true],
    ['gate_pending', 'pr_open', false],
    ['kept', 'rejected', false],
    ['rejected', 'planned', false],
    ['skipped', 'branched', false],
    ['kept', 'kept', true],
  ])('%s -> %s is %s', (from, to, ok) => {
    expect(canTransition({ status: from, retried: false }, to)).toBe(ok);
  });
});
