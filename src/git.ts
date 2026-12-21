import fs from 'node:fs';
import path from 'node:path';
import { run, type RunResult } from './proc.ts';

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly result: RunResult,
  ) {
    super(`git ${args.join(' ')} failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
    this.name = 'GitError';
  }
}

/** A thin wrapper over the git CLI in one working copy. */
export class Git {
  constructor(readonly cwd: string) {}

  async raw(args: readonly string[], okCodes: readonly number[] = [0]): Promise<RunResult> {
    const result = await run('git', args, { cwd: this.cwd });
    if (!okCodes.includes(result.code)) throw new GitError(args, result);
    return result;
  }

  async out(args: readonly string[]): Promise<string> {
    return (await this.raw(args)).stdout.trim();
  }

  async branchExists(branch: string): Promise<boolean> {
    const r = await this.raw(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], [0, 1]);
    return r.code === 0;
  }

  async currentBranch(): Promise<string> {
    return this.out(['rev-parse', '--abbrev-ref', 'HEAD']);
  }

  /**
   * `git checkout -B <branch> <base>`, then drop every local change. `-f`
   * because an interrupted batch can leave edits that would block the switch.
   */
  async freshBranch(branch: string, base: string): Promise<void> {
    await this.raw(['checkout', '-f', '-B', branch, base]);
    await this.discardChanges();
  }

  async checkout(branch: string): Promise<void> {
    await this.raw(['checkout', branch]);
  }

  /**
   * Deletes the lock files a killed git process leaves behind, which would
   * make every later git command fail. Only for a working copy that no other
   * process is using, such as Cobbler's clone when a shift starts.
   */
  removeStaleLocks(): string[] {
    const gitDir = path.join(this.cwd, '.git');
    const locks = ['index.lock', 'HEAD.lock'];
    const heads = path.join(gitDir, 'refs', 'heads');
    if (fs.existsSync(heads)) {
      for (const f of fs.readdirSync(heads, { recursive: true, encoding: 'utf8' })) {
        if (f.endsWith('.lock')) locks.push(path.posix.join('refs/heads', f.replaceAll('\\', '/')));
      }
    }
    const found = locks.filter((f) => fs.existsSync(path.join(gitDir, f)));
    for (const f of found) fs.rmSync(path.join(gitDir, f), { force: true });
    return found;
  }

  /** `git clean -fd` and `git reset --hard`. */
  async discardChanges(): Promise<void> {
    await this.raw(['clean', '-fd']);
    await this.raw(['reset', '--hard']);
  }

  /** Subjects of the commits on `branch` that are not on `base`, newest first. */
  async commitsSince(base: string, branch: string): Promise<string[]> {
    const text = await this.out(['log', '--format=%s', `${base}..${branch}`]);
    return text ? text.split(/\r?\n/) : [];
  }

  /** Stages changes to tracked files under `dir` only (`git add -u -- <dir>`). */
  async stageTracked(dir: string): Promise<void> {
    await this.raw(['add', '-u', '--', dir]);
  }

  async hasStagedChanges(): Promise<boolean> {
    const r = await this.raw(['diff', '--cached', '--quiet'], [0, 1]);
    return r.code === 1;
  }

  /**
   * `git push -u origin <branch>`; pushing a branch that is already up to date
   * is a no-op. `force` (the end-of-shift retry rewrote the branch) uses
   * `--force-with-lease`.
   */
  async push(branch: string, force = false): Promise<void> {
    await this.raw(['push', '-u', ...(force ? ['--force-with-lease'] : []), 'origin', branch]);
  }

  async commit(message: string): Promise<void> {
    await this.raw(['commit', '-m', message]);
  }
}
