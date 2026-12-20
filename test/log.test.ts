import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger, readLog } from '../src/log.ts';
import { makeTempDir, removeDir } from './helpers.ts';

describe('Logger', () => {
  let dir: string;
  let file: string;
  const fixed = new Date('2026-12-20T22:00:00.000Z');

  beforeEach(() => {
    dir = makeTempDir('cobbler log ');
    file = path.join(dir, 'runs', '2026-12-20', 'log.jsonl');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    removeDir(dir);
  });

  it('creates the folder and writes one JSON object per line with the required fields', () => {
    const logger = new Logger({ file, runId: 'run-1', now: () => fixed, pid: 42 });
    logger.info('shift.start');
    logger.warn('fixer.limit', { batch: 'S1__a', step: 'fix', data: { resetsIn: '2h' } });

    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({
      ts: '2026-12-20T22:00:00.000Z',
      runId: 'run-1',
      pid: 42,
      event: 'shift.start',
      level: 'info',
    });
    expect(JSON.parse(lines[1]!)).toEqual({
      ts: '2026-12-20T22:00:00.000Z',
      runId: 'run-1',
      pid: 42,
      event: 'fixer.limit',
      batch: 'S1__a',
      step: 'fix',
      level: 'warn',
      data: { resetsIn: '2h' },
    });
  });

  it('omits optional fields that are not given', () => {
    const logger = new Logger({ file, runId: 'r' });
    const line = logger.error('boom');
    expect(line).not.toHaveProperty('batch');
    expect(line).not.toHaveProperty('step');
    expect(line).not.toHaveProperty('data');
    expect(line.pid).toBe(process.pid);
    expect(line.level).toBe('error');
  });

  it('appends and never truncates, even across logger instances (restarts)', () => {
    new Logger({ file, runId: 'r1' }).info('shift.start');
    new Logger({ file, runId: 'r1' }).info('resume', { batch: 'b', step: 'check' });
    new Logger({ file, runId: 'r1' }).info('shift.end');

    expect(readLog(file).map((l) => l.event)).toEqual(['shift.start', 'resume', 'shift.end']);
  });

  it('flushes every line to disk before returning', () => {
    const fsync = vi.spyOn(fs, 'fsyncSync');
    const logger = new Logger({ file, runId: 'r' });
    logger.info('heartbeat');
    logger.info('heartbeat');
    expect(fsync).toHaveBeenCalledTimes(2);
    expect(readLog(file)).toHaveLength(2);
  });

  it('keeps each line valid JSON when data contains newlines', () => {
    const logger = new Logger({ file, runId: 'r' });
    logger.info('step.end', { data: { text: 'a\nb\r\nc' } });
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect(readLog(file)[0]!.data).toEqual({ text: 'a\nb\r\nc' });
  });
});

describe('readLog', () => {
  let dir: string;

  beforeEach(() => {
    dir = makeTempDir();
  });

  afterEach(() => removeDir(dir));

  it('returns [] for a missing file', () => {
    expect(readLog(path.join(dir, 'none.jsonl'))).toEqual([]);
  });

  it('skips a torn final line left by a crash mid-write', () => {
    const file = path.join(dir, 'log.jsonl');
    fs.writeFileSync(file, '{"event":"a","level":"info"}\n{"event":"b","lev');
    expect(readLog(file).map((l) => l.event)).toEqual(['a']);
  });

  it('throws on a malformed line that is not the last one', () => {
    const file = path.join(dir, 'log.jsonl');
    fs.writeFileSync(file, 'not json\n{"event":"b","level":"info"}\n');
    expect(() => readLog(file)).toThrow(/Malformed log line 1/);
  });
});
