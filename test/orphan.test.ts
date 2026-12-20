import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseEtime, type PidRecord, processStartTime, reapOrphan, runTracked } from '../src/orphan.ts';
import { killTree, sleep } from '../src/proc.ts';
import { makeTempDir, removeDir } from './helpers.ts';

describe('parseEtime', () => {
  it.each<[string, number | undefined]>([
    ['00:07', 7],
    [' 12:05\n', 725],
    ['01:02:03', 3723],
    ['2-00:00:01', 172_801],
    ['', undefined],
    ['ELAPSED', undefined],
  ])('%j', (text, seconds) => {
    expect(parseEtime(text)).toBe(seconds);
  });
});

describe('reapOrphan', () => {
  let dir: string;
  let file: string;
  const record: PidRecord = { pid: 111, startedAt: 5_000_000, ownerPid: 222, ownerStartedAt: 4_000_000 };

  beforeEach(() => {
    dir = makeTempDir('cobbler orphan ');
    file = path.join(dir, 'fixer.pid.json');
    fs.writeFileSync(file, JSON.stringify(record));
  });

  afterEach(() => removeDir(dir));

  const deps = (running: Record<number, number>) => ({
    startTime: async (pid: number) => running[pid],
    kill: vi.fn<(pid: number) => void>(),
  });

  it('kills the child of a dead owner and forgets it', async () => {
    const d = deps({ 111: 5_000_400 });
    expect(await reapOrphan(file, d)).toBe(111);
    expect(d.kill).toHaveBeenCalledWith(111);
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each<[string, Record<number, number>]>([
    ['the child has exited', {}],
    ['its pid now belongs to a newer process', { 111: 9_000_000 }],
  ])('kills nothing when %s', async (_label, running) => {
    const d = deps(running);
    expect(await reapOrphan(file, d)).toBeUndefined();
    expect(d.kill).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('refuses to kill the child of a Cobbler process that is still running', async () => {
    const d = deps({ 111: 5_000_000, 222: 4_000_000 });
    await expect(reapOrphan(file, d)).rejects.toThrow(/pid 222/);
    expect(d.kill).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(true);
  });

  it('does nothing without a pid file', async () => {
    expect(await reapOrphan(path.join(dir, 'none.json'), deps({}))).toBeUndefined();
  });
});

describe('runTracked (real processes)', () => {
  let dir: string;

  beforeEach(() => {
    dir = makeTempDir('cobbler tracked ');
  });

  afterEach(() => removeDir(dir));

  it('saves the pid and start time while the child runs, then removes the file', async () => {
    const pidFile = path.join(dir, 'state', 'fixer.pid.json');
    let pid = 0;
    const done = runTracked(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      pidFile,
      onSpawn: (p) => (pid = p),
    });
    try {
      const record = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as PidRecord;
      expect(record).toMatchObject({ pid, ownerPid: process.pid });
      // The operating system agrees with the saved start times.
      expect(Math.abs((await processStartTime(pid))! - record.startedAt)).toBeLessThan(10_000);
      expect(Math.abs((await processStartTime(process.pid))! - record.ownerStartedAt)).toBeLessThan(10_000);
    } finally {
      killTree(pid);
    }
    await done;
    expect(fs.existsSync(pidFile)).toBe(false);
    await sleep(200);
    expect(await processStartTime(pid)).toBeUndefined();
  }, 30_000);
});
