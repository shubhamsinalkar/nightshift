import { describe, expect, it } from 'vitest';
import { countEvents, currentStep, formatDuration, renderDashboard } from '../src/dashboard.ts';
import type { LedgerEntry } from '../src/ledger.ts';
import type { LogLine } from '../src/log.ts';

const line = (event: string, extra: Partial<LogLine> = {}): LogLine => ({
  ts: '2026-12-21T10:00:00.000Z',
  runId: 's',
  pid: 1,
  event,
  level: 'info',
  ...extra,
});

const entry = (batchId: string, status: LedgerEntry['status'], extra: Partial<LedgerEntry> = {}): LedgerEntry => ({
  batchId,
  rule: 'S1',
  file: 'src/a.js',
  issueKeys: [],
  status,
  attempts: 1,
  retried: false,
  history: [],
  updatedAt: '',
  ...extra,
});

const shift = { runId: 's', startedAt: '2026-12-21T10:00:00.000Z', endsAt: '2026-12-21T16:00:00.000Z', currentBatch: 'b' };
const now = new Date('2026-12-21T11:30:00.000Z');

describe('formatDuration', () => {
  it('formats seconds, minutes and hours', () => {
    expect(formatDuration(5000)).toBe('5s');
    expect(formatDuration(125_000)).toBe('2m 05s');
    expect(formatDuration(4_500_000)).toBe('1h 15m');
    expect(formatDuration(-1)).toBe('0s');
  });
});

describe('currentStep and countEvents', () => {
  it('finds the open step of a batch, none after its step.end', () => {
    const open = [line('step.start', { batch: 'b', step: 'fix' })];
    expect(currentStep(open, 'b')).toBe('fix');
    expect(currentStep([...open, line('step.end', { batch: 'b', step: 'fix' })], 'b')).toBeUndefined();
    expect(currentStep(open, undefined)).toBeUndefined();
  });

  it('counts calls, failures, refusals and crashes', () => {
    const c = countEvents([
      line('fixer.call', { data: { classification: 'success' } }),
      line('fixer.call', { data: { classification: 'failed' } }),
      line('agent.call', { data: { result: 'refused' } }),
      line('agent.call', { data: { result: 'ok' } }),
      line('fixer.limit'),
      line('resume'),
      line('chaos.kill'),
      line('batch.error'),
    ]);
    expect(c).toMatchObject({ fixerCalls: 2, fixerFailed: 1, groqCalls: 2, groqRefused: 1, limits: 1, resumes: 1, chaosKills: 1, errors: 1 });
  });
});

describe('renderDashboard', () => {
  it('shows the shift, the current step, batches, counts and recent events without heartbeats', () => {
    const text = renderDashboard({
      shift,
      entries: [entry('a', 'kept', { prNumber: 2, model: 'claude-sonnet-5-5' }), entry('b', 'fixed'), entry('c', 'planned')],
      log: [line('heartbeat', { ts: '2026-12-21T11:29:00.000Z' }), line('step.start', { batch: 'b', step: 'check' })],
      now,
    });
    expect(text).toContain('[RUNNING]');
    expect(text).toContain('Elapsed:  1h 30m');
    expect(text).toContain('Left: 4h 30m');
    expect(text).toContain('Current:  b / check');
    expect(text).toContain('Heartbeat: 1m 00s ago');
    expect(text).toContain('kept 1  fixed 1  planned 1');
    expect(text).toContain('#2');
    expect(text).toMatch(/>b\s+fixed/);
    expect(text).toContain('step.start');
    expect(text).not.toMatch(/ heartbeat\s+$/m);
  });

  it('marks an ended shift and handles no shift and no data', () => {
    expect(renderDashboard({ shift: { ...shift, endedAt: '2026-12-21T11:00:00.000Z' }, entries: [], log: [], now })).toContain('[ENDED]');
    const empty = renderDashboard({ shift: undefined, entries: [], log: [], now });
    expect(empty).toContain('No shift yet');
    expect(empty).toContain('(none)');
  });
});
