import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { issueKeys } from '../src/batches.ts';
import { makePaths, type Paths, runDateFolder } from '../src/config.ts';
import { writeJsonAtomic } from '../src/fsutil.ts';
import { Ledger } from '../src/ledger.ts';
import { readLog } from '../src/log.ts';
import { killTreeCommand } from '../src/proc.ts';
import { nextBatch, openShift, readShiftState, runShift, type ShiftOptions, type ShiftState, spacingWait } from '../src/shift.ts';
import { stubChecker } from '../src/steps/check.ts';
import { createStubFixer, FixerUnavailableError } from '../src/steps/fix.ts';
import { stubVerifier } from '../src/steps/verify.ts';
import { branchName } from '../src/workflow.ts';
import { fixtureBatch, fixtureBatchesFile, makeTargetRepo } from './fixtures/target.ts';
import { makeTempDir, removeDir } from './helpers.ts';

const at = (iso: string) => new Date(iso);

describe('openShift', () => {
  const saved: ShiftState = { runId: 'shift-1', startedAt: '2026-12-20T22:00:00.000Z', endsAt: '2026-12-21T04:00:00.000Z' };

  it('continues an unfinished shift whose end time is ahead', () => {
    expect(openShift(saved, at('2026-12-21T01:00:00Z'), 6)).toEqual({ state: saved, resumed: true });
  });

  it('starts a new shift when none is saved, it ended, or its time is up', () => {
    for (const s of [undefined, { ...saved, endedAt: '2026-12-21T04:00:00.000Z' }]) {
      const { state, resumed } = openShift(s, at('2026-12-21T01:00:00.000Z'), 0.5);
      expect(resumed).toBe(false);
      expect(state).toEqual({
        runId: 'shift-2026-12-21T01-00-00-000Z',
        startedAt: '2026-12-21T01:00:00.000Z',
        endsAt: '2026-12-21T01:30:00.000Z',
      });
    }
    expect(openShift(saved, at('2026-12-21T05:00:00Z'), 6).resumed).toBe(false);
  });
});

describe('spacingWait', () => {
  it('waits until the spacing since the last batch start has passed', () => {
    const now = at('2026-12-20T22:10:00Z');
    expect(spacingWait(undefined, now, 20 * 60_000)).toBe(0);
    expect(spacingWait('2026-12-20T22:00:00Z', now, 20 * 60_000)).toBe(10 * 60_000);
    expect(spacingWait('2026-12-20T21:00:00Z', now, 20 * 60_000)).toBe(0);
  });
});

describe('nextBatch', () => {
  let dir: string;
  let ledger: Ledger;
  const order = [fixtureBatch('a', 1), fixtureBatch('b', 1), fixtureBatch('c', 1)];

  beforeEach(() => {
    dir = makeTempDir();
    ledger = new Ledger(path.join(dir, 'ledger.json'));
    ledger.plan(order);
  });

  afterEach(() => removeDir(dir));

  it('takes the current batch, then a started one, then the first planned in order', () => {
    expect(nextBatch(order, ledger, undefined)?.batchId).toBe('S7773__a');
    ledger.transition('S7773__a', 'kept');
    expect(nextBatch(order, ledger, undefined)?.batchId).toBe('S7773__b');
    ledger.transition('S7773__c', 'fixed');
    expect(nextBatch(order, ledger, undefined)?.batchId).toBe('S7773__c');
    expect(nextBatch(order, ledger, 'S7773__b')?.batchId).toBe('S7773__b');
    ledger.transition('S7773__b', 'skipped');
    ledger.transition('S7773__c', 'kept');
    expect(nextBatch(order, ledger, undefined)).toBeUndefined();
  });
});

describe('killTreeCommand', () => {
  it('uses taskkill /T /F on Windows and the process group elsewhere', () => {
    expect(killTreeCommand(42, 'win32')).toEqual(['taskkill', ['/PID', '42', '/T', '/F']]);
    expect(killTreeCommand(42, 'linux')).toBeUndefined();
  });
});

describe('runShift (in process, stub fixer)', () => {
  let dir: string;
  let p: Paths;

  beforeEach(() => {
    dir = makeTempDir('cobbler shift ');
    p = makePaths(path.join(dir, 'home'), path.join(dir, 'target'));
  });

  afterEach(() => removeDir(dir));

  const options = (): ShiftOptions => ({
    paths: p,
    hours: 1,
    exitWhenDone: true,
    heartbeatMs: 60_000,
    batchSpacingMs: 0,
    buildBatches: async () => fixtureBatchesFile(),
    deps: (ctx) => ({
      ...ctx,
      baseBranch: 'master',
      triage: async (b) => ({
        tags: issueKeys(b).map((issueKey) => ({ issueKey, verdict: 'fix' as const, reason: 'r' })),
        source: 'fallback',
        calls: 0,
      }),
      fixer: createStubFixer(),
      checker: stubChecker,
      verifier: stubVerifier,
    }),
  });

  const shiftLog = () => {
    const started = new Date(readShiftState(p.shift)!.startedAt);
    return readLog(path.join(runDateFolder(started, p.runs), 'log.jsonl'));
  };

  it('runs every batch, logs shift.start and shift.end, and marks the shift ended', async () => {
    const git = await makeTargetRepo(p.target);
    // Left by an earlier shift: it must be rebuilt, not reused.
    writeJsonAtomic(p.batches, { ...fixtureBatchesFile(), runId: 'shift-old', batches: [] });

    await runShift(options());

    const ledger = new Ledger(p.ledger);
    expect(ledger.all().map((e) => e.status)).toEqual(['kept', 'kept', 'kept']);
    for (const b of fixtureBatchesFile().batches) {
      expect(await git.commitsSince('master', branchName(b.batchId))).toHaveLength(1);
    }
    const state = readShiftState(p.shift)!;
    expect(state.endedAt).toBeDefined();
    expect(state.currentBatch).toBeUndefined();
    const events = shiftLog().map((l) => l.event);
    expect(events[0]).toBe('shift.start');
    expect(events.at(-1)).toBe('shift.end');
    expect(events.filter((e) => e === 'batch.end')).toHaveLength(3);
  }, 60_000);

  it('does not reject a batch when no Fixer becomes available, and ends the shift', async () => {
    await makeTargetRepo(p.target);
    const base = options();

    await runShift({
      ...base,
      deps: (ctx) => ({
        ...base.deps(ctx),
        fixer: async () => {
          throw new FixerUnavailableError(ctx.endsAt);
        },
      }),
    });

    expect(new Ledger(p.ledger).all().map((e) => e.status)).toEqual(['branched', 'planned', 'planned']);
    const events = shiftLog().map((l) => l.event);
    expect(events).toContain('fixer.unavailable');
    expect(events).not.toContain('batch.error');
    expect(events.at(-1)).toBe('shift.end');
  }, 60_000);

  it('waits out a lost connection and finishes the same batch, but rejects other errors', async () => {
    await makeTargetRepo(p.target);
    const base = options();
    const failures: Record<string, string[]> = {
      'S7773__alpha': ['git push failed (128): Could not resolve host: github.com', 'gh pr create failed (1): error connecting to api.github.com'],
      'S7773__beta': ['permission denied'],
    };

    await runShift({
      ...base,
      networkRetryMs: 10,
      deps: (ctx) => ({
        ...base.deps(ctx),
        verifier: async ({ entry }) => {
          const message = failures[entry.batchId]?.shift();
          if (message) throw new Error(message);
          return { status: 'kept' };
        },
      }),
    });

    const entries = new Ledger(p.ledger).all();
    expect(entries.map((e) => e.status)).toEqual(['kept', 'rejected', 'kept']);
    expect(entries[1]?.reason).toBe('error');
    const lines = shiftLog();
    expect(lines.filter((l) => l.event === 'network.wait')).toHaveLength(1);
    expect(lines.filter((l) => l.event === 'batch.error').map((l) => l.batch)).toEqual(['S7773__beta']);
    // The finished steps of the waiting batch did not run again.
    expect(lines.filter((l) => l.event === 'step.start' && l.batch === 'S7773__alpha' && l.step === 'fix')).toHaveLength(1);
  }, 60_000);

  it('on resume, does not run a batch again that finished just before the kill', async () => {
    await makeTargetRepo(p.target);
    writeJsonAtomic(p.batches, { ...fixtureBatchesFile(), runId: 'shift-x' });
    const ledger = new Ledger(p.ledger);
    ledger.plan(fixtureBatchesFile().batches);
    ledger.transition('S7773__alpha', 'kept');
    const started = new Date();
    writeJsonAtomic(p.shift, {
      runId: 'shift-x',
      startedAt: started.toISOString(),
      endsAt: new Date(started.getTime() + 3_600_000).toISOString(),
      currentBatch: 'S7773__alpha',
    } satisfies ShiftState);
    fs.writeFileSync(path.join(p.target, '.git', 'index.lock'), '');

    await runShift({
      ...options(),
      buildBatches: async () => {
        throw new Error("batches.json is this shift's, so this is not called");
      },
    });

    const lines = shiftLog();
    const resume = lines.find((l) => l.event === 'resume')!;
    expect(resume.batch).toBe('S7773__beta');
    expect(resume.data).toMatchObject({ skipped: ['S7773__alpha'] });
    expect(lines.filter((l) => l.event === 'step.start' && l.batch === 'S7773__alpha')).toEqual([]);
    expect(lines.find((l) => l.event === 'git.stale_lock')?.data).toEqual({ removed: ['index.lock'] });
    expect(new Ledger(p.ledger).all().map((e) => e.status)).toEqual(['kept', 'kept', 'kept']);
  }, 60_000);
});
