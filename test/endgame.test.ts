import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Ledger } from '../src/ledger.ts';
import { Logger, readLog } from '../src/log.ts';
import { settleBatches } from '../src/shift.ts';
import { orderChoices } from '../src/steps/fix.ts';
import { makeTempDir, removeDir } from './helpers.ts';

describe('orderChoices', () => {
  it('tries the primary first, the backup second', () => {
    expect(orderChoices(undefined).map((c) => c.profile)).toEqual(['claude-plan', 'google']);
  });

  it('puts the model that fixed the batch before last, so a retry uses the other one', () => {
    expect(orderChoices('claude-sonnet-5-5').map((c) => c.profile)).toEqual(['google', 'claude-plan']);
    expect(orderChoices('gemini-3.5-flash-lite').map((c) => c.profile)).toEqual(['claude-plan', 'google']);
    expect(orderChoices('stub').map((c) => c.profile)).toEqual(['claude-plan', 'google']);
  });
});

describe('settleBatches (the end-of-shift pass)', () => {
  let dir: string;
  let ledger: Ledger;
  let logger: Logger;

  beforeEach(() => {
    dir = makeTempDir();
    ledger = new Ledger(path.join(dir, 'ledger.json'));
    logger = new Logger({ file: path.join(dir, 'log.jsonl'), runId: 'shift-1' });
    ledger.plan(['a', 'b', 'c', 'd', 'e'].map((n) => ({ batchId: n, rule: 'S1', file: `src/${n}.js`, issues: [{ key: `${n}1` }] })));
  });
  afterEach(() => removeDir(dir));

  const toPending = (id: string): void => {
    for (const s of ['branched', 'fixed', 'checked', 'pushed'] as const) ledger.transition(id, s);
    ledger.transition(id, 'pr_open', { prNumber: 5, prUrl: 'https://x/pull/5' });
    ledger.transition(id, 'gate_pending');
  };

  it('settles a pending gate, and sends only retryable rejected batches back to planned', async () => {
    toPending('a');
    toPending('b');
    ledger.transition('c', 'rejected', { reason: 'tests', model: 'claude-sonnet-5-5' });
    ledger.transition('d', 'rejected', { reason: 'gate' });
    ledger.transition('e', 'rejected', { reason: 'behavior-change' });
    ledger.retry('e'); // already used its retry...
    ledger.transition('e', 'rejected', { reason: 'behavior-change' });

    const gate = { gateStatus: vi.fn(async () => 'OK') };
    const again = await settleBatches(ledger, gate, logger);

    expect(again).toBe(true);
    expect(ledger.get('a')?.status).toBe('kept');
    expect(ledger.get('b')?.status).toBe('kept');
    expect(ledger.get('c')).toMatchObject({ status: 'planned', retried: true, attempts: 0, model: 'claude-sonnet-5-5' });
    expect(ledger.get('d')?.status).toBe('rejected'); // a failed gate is final
    expect(ledger.get('e')?.status).toBe('rejected'); // one retry only
    const events = readLog(logger.file).map((l) => `${l.event}:${l.batch}`);
    expect(events).toEqual(expect.arrayContaining(['gate.recheck:a', 'gate.recheck:b', 'batch.retry:c']));
  });

  it('leaves a gate that is still pending, and plans nothing when there is nothing to retry', async () => {
    toPending('a');
    expect(await settleBatches(ledger, { gateStatus: async () => 'NONE' }, logger)).toBe(false);
    expect(ledger.get('a')?.status).toBe('gate_pending');
  });

  it('does not retry a second time: after the retry is used, a second pass plans nothing', async () => {
    ledger.transition('c', 'rejected', { reason: 'tests' });
    const gate = { gateStatus: async () => 'OK' };
    expect(await settleBatches(ledger, gate, logger)).toBe(true);
    ledger.transition('c', 'rejected', { reason: 'tests' });
    expect(await settleBatches(ledger, gate, logger)).toBe(false);
  });

  it('turns a failed gate of a pending batch into a rejection with reason gate', async () => {
    toPending('a');
    await settleBatches(ledger, { gateStatus: async () => 'ERROR' }, logger);
    expect(ledger.get('a')).toMatchObject({ status: 'rejected', reason: 'gate' });
  });
});
