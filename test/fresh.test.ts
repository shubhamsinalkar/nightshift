import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { archiveDir, archiveState, freshShift } from '../src/fresh.ts';
import { Git } from '../src/git.ts';
import { makeTargetRepo } from './fixtures/target.ts';
import { makeTempDir, removeDir } from './helpers.ts';

describe('archiveState', () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir();
  });
  afterEach(() => removeDir(dir));

  it('moves state/ to state-archive/<stamp> and leaves runs/ alone', () => {
    fs.mkdirSync(path.join(dir, 'state'));
    fs.writeFileSync(path.join(dir, 'state', 'ledger.json'), '{}');
    fs.mkdirSync(path.join(dir, 'runs', '2026-12-21'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'runs', '2026-12-21', 'log.jsonl'), 'x');
    const now = new Date('2026-12-21T10:00:00.000Z');

    const dest = archiveState(path.join(dir, 'state'), dir, now);
    expect(dest).toBe(archiveDir(dir, now));
    expect(path.basename(dest as string)).toBe('2026-12-21T10-00-00-000Z');
    expect(fs.existsSync(path.join(dir, 'state'))).toBe(false);
    expect(fs.readFileSync(path.join(dest as string, 'ledger.json'), 'utf8')).toBe('{}');
    expect(fs.existsSync(path.join(dir, 'runs', '2026-12-21', 'log.jsonl'))).toBe(true);
  });

  it('does nothing when there is no state yet', () => {
    expect(archiveState(path.join(dir, 'state'), dir, new Date())).toBeUndefined();
  });
});

describe('freshShift', () => {
  let dir: string;
  let remote: string;
  let git: Git;

  beforeEach(async () => {
    dir = makeTempDir();
    remote = path.join(dir, 'remote.git');
    fs.mkdirSync(remote);
    await new Git(remote).raw(['init', '--bare']);
    git = await makeTargetRepo(path.join(dir, 'clone'));
    await git.raw(['remote', 'add', 'origin', remote]);
    for (const b of ['fix/S1__a', 'fix/S1__b', 'feature/keep']) await git.raw(['branch', b]);
    await git.raw(['push', 'origin', 'master', 'fix/S1__a', 'fix/S1__b', 'feature/keep']);
    await git.raw(['checkout', 'fix/S1__b']);
    fs.mkdirSync(path.join(dir, 'state'));
    fs.writeFileSync(path.join(dir, 'state', 'ledger.json'), '{}');
  });
  afterEach(() => removeDir(dir));

  const remoteBranches = async (): Promise<string[]> =>
    (await new Git(remote).out(['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split(/\r?\n/).sort();

  it('closes open Cobbler PRs only, deletes fix/* branches locally and on the fork, archives state', async () => {
    const gh = {
      listOpen: vi.fn(async () => [
        { number: 2, headRefName: 'fix/S1__a' },
        { number: 3, headRefName: 'feature/keep' },
      ]),
      close: vi.fn(async () => {}),
    };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const result = await freshShift({ root: dir, stateDir: path.join(dir, 'state'), git, gh, baseBranch: 'master', logger });

    expect(gh.close).toHaveBeenCalledExactlyOnceWith(2, expect.stringContaining('--fresh'));
    expect(result.closedPrs).toEqual([2]);
    expect([...result.localBranches].sort()).toEqual(['fix/S1__a', 'fix/S1__b']);
    expect([...result.remoteBranches].sort()).toEqual(['fix/S1__a', 'fix/S1__b']);

    expect(await remoteBranches()).toEqual(['feature/keep', 'master']);
    expect(await git.currentBranch()).toBe('master');
    expect(await git.branchExists('fix/S1__a')).toBe(false);
    expect(await git.branchExists('feature/keep')).toBe(true);
    expect(fs.existsSync(path.join(dir, 'state'))).toBe(false);
    expect(fs.existsSync(path.join(result.archivedTo as string, 'ledger.json'))).toBe(true);
    expect(logger.info).toHaveBeenCalledWith('shift.fresh', expect.anything());
  }, 60_000);

  it('is safe to run twice: the second run finds nothing to do', async () => {
    const gh = { listOpen: vi.fn(async () => []), close: vi.fn(async () => {}) };
    const deps = { root: dir, stateDir: path.join(dir, 'state'), git, gh, baseBranch: 'master', logger: { info: vi.fn(), warn: vi.fn() } };
    await freshShift(deps);
    const second = await freshShift(deps);
    expect(second).toEqual({ archivedTo: undefined, closedPrs: [], localBranches: [], remoteBranches: [] });
  }, 60_000);
});
