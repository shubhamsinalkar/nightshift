import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Git, GitError } from '../src/git.ts';
import { makeTargetRepo } from './fixtures/target.ts';
import { makeTempDir, removeDir } from './helpers.ts';

describe('Git', () => {
  let dir: string;
  let git: Git;

  beforeEach(async () => {
    dir = makeTempDir('cobbler git ');
    git = await makeTargetRepo(path.join(dir, 'target'));
  }, 30_000);

  afterEach(() => removeDir(dir));

  const write = (rel: string, text: string) => fs.writeFileSync(path.join(git.cwd, rel), text);

  it('freshBranch switches away from another branch with conflicting local edits', async () => {
    await git.freshBranch('fix/a', 'master');
    write('src/alpha.js', 'committed on a\n');
    await git.stageTracked('src');
    await git.commit('a');
    write('src/alpha.js', 'left over by an interrupted batch\n');
    write('src/untracked.js', 'x\n');

    await git.freshBranch('fix/b', 'master');

    expect(await git.currentBranch()).toBe('fix/b');
    expect(await git.out(['status', '--porcelain'])).toBe('');
    expect(await git.commitsSince('master', 'fix/a')).toEqual(['a']);
  }, 30_000);

  it('removes the lock files a killed git process leaves behind', async () => {
    await git.freshBranch('fix/a', 'master');
    const gitDir = path.join(git.cwd, '.git');
    const locks = ['index.lock', 'HEAD.lock', 'refs/heads/fix/a.lock'];
    for (const f of locks) fs.writeFileSync(path.join(gitDir, f), '');

    expect(git.removeStaleLocks()).toEqual(locks);
    expect(git.removeStaleLocks()).toEqual([]);
    await git.freshBranch('fix/a', 'master');
  }, 30_000);

  it('stages nothing when only untracked files changed, and throws GitError on failure', async () => {
    write('src/untracked.js', 'x\n');
    await git.stageTracked('src');
    expect(await git.hasStagedChanges()).toBe(false);
    await expect(git.checkout('no-such-branch')).rejects.toBeInstanceOf(GitError);
  }, 30_000);
});
