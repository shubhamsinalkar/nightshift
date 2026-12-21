import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildReportPrompt, parseProse, writeProse } from '../src/agents/reporter.ts';
import type { ScoutAsk } from '../src/agents/scout.ts';
import { Ledger, type LedgerEntry } from '../src/ledger.ts';
import { Logger, type LogLine, readLog } from '../src/log.ts';
import { writeMorningReport } from '../src/morning.ts';
import { collectIncidents, collectUsage, computeReport, fallbackProse, renderReport, type ReportData } from '../src/report.ts';
import { fixtureBatchesFile } from './fixtures/target.ts';
import { makeTempDir, removeDir } from './helpers.ts';

const line = (event: string, data?: unknown, extra: Partial<LogLine> = {}): LogLine => ({
  ts: '2026-12-21T01:00:00.000Z',
  runId: 'shift-1',
  pid: 1,
  event,
  level: 'info',
  ...(data === undefined ? {} : { data }),
  ...extra,
});

const entry = (patch: Partial<LedgerEntry> & Pick<LedgerEntry, 'batchId' | 'status'>): LedgerEntry => ({
  rule: 'S7773',
  file: 'src/a.js',
  issueKeys: ['k1', 'k2'],
  attempts: 1,
  retried: false,
  history: [],
  updatedAt: '2026-12-21T00:00:00.000Z',
  ...patch,
});

const ENTRIES: LedgerEntry[] = [
  entry({
    batchId: 'S7773__a',
    status: 'kept',
    inputs: 2000,
    prUrl: 'https://github.com/x/y/pull/2',
    triage: [
      { issueKey: 'k1', verdict: 'fix', reason: 'ok' },
      { issueKey: 'k2', verdict: 'likely_false_positive', reason: 'intentional | on purpose' },
    ],
  }),
  entry({
    batchId: 'S7773__b',
    status: 'rejected',
    reason: 'behavior-change',
    counterexample: { expr: 'isnan(p0)', vars: { p0: '12' }, before: true, after: false },
  }),
  entry({ batchId: 'S7773__c', status: 'rejected', reason: 'gate', prUrl: 'https://github.com/x/y/pull/3' }),
  entry({ batchId: 'S7773__d', status: 'gate_pending', prUrl: 'https://github.com/x/y/pull/4' }),
  entry({ batchId: 'S7773__e', status: 'skipped', reason: 'no-fix' }),
  entry({ batchId: 'S7773__f', status: 'fixed' }),
];

const LOG: LogLine[] = [
  line('shift.start'),
  line('resume', { skipped: ['S7773__a'], pid: 5 }, { ts: '2026-12-21T01:10:00.000Z', batch: 'S7773__b', step: 'fix' }),
  line('chaos.kill', { pid: 4, n: 1, of: 1 }, { ts: '2026-12-21T01:09:00.000Z' }),
  line('fixer.limit', { profile: 'claude-plan', detail: 'weekly limit reached' }, { ts: '2026-12-21T01:20:00.000Z', batch: 'S7773__b' }),
  line('fixer.fallback', { profile: 'google', model: 'gemini-3.5-flash-lite' }, { ts: '2026-12-21T01:21:00.000Z' }),
  line('fixer.sleep', { until: '2026-12-21T02:00:00.000Z' }, { ts: '2026-12-21T01:22:00.000Z' }),
  line('triage', { source: 'fallback', fallbackReason: 'Scout failed: 429' }, { ts: '2026-12-21T01:30:00.000Z', batch: 'S7773__c' }),
  line('agent.call', { agent: 'scout', model: 'groq:x', result: 'refused' }, { ts: '2026-12-21T01:31:00.000Z' }),
  line('batch.error', { message: 'boom' }, { ts: '2026-12-21T01:40:00.000Z', batch: 'S7773__c' }),
  line('heartbeat'),
  line('fixer.call', { profile: 'claude-plan', model: 'claude-sonnet-5-5', classification: 'success', usage: { input_tokens: 100, output_tokens: 10, estimated_usd_micros: 500_000 } }),
  line('fixer.call', { profile: 'claude-plan', model: 'claude-sonnet-5-5', classification: 'failed', usage: { input_tokens: 50, output_tokens: 5, estimated_usd_micros: 250_000 } }),
  line('fixer.call', { profile: 'google', model: 'gemini-3.5-flash-lite', classification: 'success' }),
];

const compute = (): ReportData =>
  computeReport({
    runId: 'shift-1',
    startedAt: '2026-12-21T00:00:00.000Z',
    endedAt: '2026-12-21T06:30:00.000Z',
    entries: ENTRIES,
    log: LOG,
    batchesFallback: 'Scout failed: 429',
  });

describe('computeReport', () => {
  it('counts every status and the hours', () => {
    const d = compute();
    expect(d.counts).toEqual({ kept: 1, rejected: 2, gatePending: 1, skipped: 1, unfinished: 1, total: 6 });
    expect(d.hours).toBe(6.5);
  });

  it('lists kept PRs with issue count (fix tags), inputs and gate', () => {
    expect(compute().kept).toEqual([
      { batchId: 'S7773__a', rule: 'S7773', file: 'src/a.js', issues: 1, inputs: 2000, prUrl: 'https://github.com/x/y/pull/2', gate: 'OK' },
    ]);
  });

  it('lists rejected batches with the reason and the counterexample', () => {
    const [b, c] = compute().rejected;
    expect(b).toMatchObject({ batchId: 'S7773__b', reason: 'behavior-change', counterexample: { expr: 'isnan(p0)' } });
    expect(c).toMatchObject({ reason: 'gate', prUrl: 'https://github.com/x/y/pull/3' });
  });

  it("collects likely_false_positive issues as won't-fix", () => {
    expect(compute().wontFix).toEqual([{ batchId: 'S7773__a', file: 'src/a.js', issueKey: 'k2', reason: 'intentional | on purpose' }]);
  });
});

describe('collectIncidents and collectUsage', () => {
  it('turns the log into time-ordered incidents', () => {
    const kinds = collectIncidents(LOG, { batchesFallback: 'x' }).map((i) => i.kind);
    expect(kinds).toEqual(['scout', 'chaos', 'resume', 'limit', 'fallback', 'sleep', 'scout', 'agent', 'error']);
  });

  it('names the batch and step of a resume, and the skipped count', () => {
    const resume = collectIncidents(LOG).find((i) => i.kind === 'resume');
    expect(resume?.at).toBe('2026-12-21T01:10:00.000Z');
    expect(resume?.text).toContain('S7773__b/fix');
    expect(resume?.text).toContain('1 finished batch');
  });

  it('ignores heartbeats and normal events', () => {
    expect(collectIncidents([line('heartbeat'), line('step.start'), line('shift.start')])).toEqual([]);
  });

  it('sums Fixer calls, failures, tokens and cost per profile', () => {
    const [claude, google] = collectUsage(LOG);
    expect(claude).toEqual({ profile: 'claude-plan', model: 'claude-sonnet-5-5', calls: 2, failedCalls: 1, inputTokens: 150, outputTokens: 15, usd: 0.75 });
    expect(google).toMatchObject({ profile: 'google', calls: 1, failedCalls: 0, inputTokens: 0 });
  });
});

describe('renderReport', () => {
  const md = renderReport(compute(), fallbackProse(compute()));

  it('has all seven sections', () => {
    for (const heading of ['## 1. Headline', '## 2. Kept PRs', '## 3. Rejected', "## 4. Suggested won't-fix", '## 5. What went wrong', '## 6. Model usage', '## 7. Needs your decision']) {
      expect(md).toContain(heading);
    }
  });

  it('shows the numbers, the PR link, the differential result and the counterexample', () => {
    expect(md).toContain('| 1 | 2 | 1 | 1 | 1 |');
    expect(md).toContain('https://github.com/x/y/pull/2');
    expect(md).toContain('0 differences across 2000 inputs');
    expect(md).toContain('**behavior-change**');
    expect(md).toContain('Counterexample: `isnan(p0)`');
    expect(md).toContain('| claude-plan | claude-sonnet-5-5 | 2 | 1 | 150 | 15 | 0.75 |');
  });

  it('keeps a table cell with a pipe in one piece', () => {
    expect(md).toContain('intentional \\| on purpose');
  });

  it('says None for empty sections', () => {
    const empty = computeReport({ runId: 'r', startedAt: '2026-12-21T00:00:00.000Z', endedAt: '2026-12-21T01:00:00.000Z', entries: [], log: [] });
    const text = renderReport(empty, fallbackProse(empty));
    expect(text.match(/\nNone\./g)).toHaveLength(3);
    expect(text).toContain('No Fixer calls.');
    expect(text).toContain('Nothing went wrong');
  });
});

describe('the Reporter', () => {
  const data = compute();
  const prose = { summary: 'S.', incidents: 'I.', decisions: 'D.' };

  it('sends counts only, not file names or PR links', () => {
    const prompt = buildReportPrompt(data);
    expect(prompt).toContain('"kept":1');
    expect(prompt).not.toContain('pull/2');
    expect(prompt).not.toContain('src/a.js');
  });

  it('parses a complete answer and refuses a partial or non-object one', () => {
    expect(parseProse({ summary: ' a  b ', incidents: 'c', decisions: 'd' })).toEqual({ summary: 'a b', incidents: 'c', decisions: 'd' });
    expect(() => parseProse({ summary: 'a', incidents: '', decisions: 'd' })).toThrow(/incidents/);
    expect(() => parseProse(null)).toThrow(/summary/);
  });

  it('uses the Reporter prose and logs an agent.call named reporter', async () => {
    const lines: unknown[] = [];
    const logger = {
      log: vi.fn((...a: unknown[]) => {
        lines.push(a);
        return {} as LogLine;
      }),
      warn: vi.fn(),
    };
    const ask = vi.fn<ScoutAsk>(async () => prose);
    expect(await writeProse(data, ask, logger)).toEqual({ prose, source: 'reporter' });
    expect(lines[0]).toEqual(['info', 'agent.call', { step: 'report', data: { agent: 'reporter', model: 'groq:openai/gpt-oss-20b', result: 'ok' } }]);
  });

  it('falls back to plain sentences when there is no Reporter, it is refused, or it answers badly', async () => {
    const logger = { log: vi.fn(), warn: vi.fn() };
    expect((await writeProse(data, undefined, logger)).source).toBe('fallback');
    const refused = await writeProse(data, async () => Promise.reject(new Error('429')), logger);
    expect(refused).toEqual({ prose: fallbackProse(data), source: 'fallback' });
    expect(logger.warn).toHaveBeenCalledWith('reporter.fallback', expect.anything());
    expect((await writeProse(data, async () => ({ summary: 'x' }), logger)).source).toBe('fallback');
  });
});

describe('writeMorningReport', () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir();
  });
  afterEach(() => removeDir(dir));

  it("writes runs/<date>/morning-report.md from this shift's ledger and log lines only", async () => {
    const runs = path.join(dir, 'runs');
    const state = { runId: 'shift-1', startedAt: '2026-12-21T10:00:00.000Z', endsAt: '2026-12-21T11:00:00.000Z', endedAt: '2026-12-21T11:00:00.000Z' };
    const logger = new Logger({ file: path.join(runs, '2026-12-21', 'log.jsonl'), runId: 'shift-1' });
    logger.warn('chaos.kill', { data: { pid: 9 } });
    new Logger({ file: path.join(runs, '2026-12-21', 'log.jsonl'), runId: 'other-run' }).warn('chaos.kill', { data: { pid: 10 } });
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    ledger.plan([{ batchId: 'S7773__a', rule: 'S7773', file: 'src/a.js', issues: [{ key: 'k1' }] }]);

    const file = await writeMorningReport({ state, ledger, logger, batches: fixtureBatchesFile() }, { runs }, undefined);
    expect(file).toBe(path.join(runs, '2026-12-21', 'morning-report.md'));
    const md = fs.readFileSync(file, 'utf8');
    expect(md).toContain('## 7. Needs your decision');
    expect(md).toContain('pid 9');
    expect(md).not.toContain('pid 10');
    expect(readLog(logger.file).some((l) => l.event === 'report.written')).toBe(true);
  });
});
