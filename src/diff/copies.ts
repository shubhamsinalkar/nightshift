import fs from 'node:fs';
import path from 'node:path';
import { Git } from '../git.ts';
import { run } from '../proc.ts';

/**
 * Makes `baseDir` a detached git worktree of `baseBranch` (the old code),
 * created on first use and moved to the branch's current commit after that.
 * Detached, so it never blocks `git checkout <baseBranch>` in the clone.
 */
export async function ensureBaseWorktree(target: Git, baseDir: string, baseBranch: string): Promise<void> {
  await target.raw(['worktree', 'prune']);
  if (fs.existsSync(path.join(baseDir, '.git'))) {
    const base = new Git(baseDir);
    await base.raw(['checkout', '-f', '--detach', baseBranch]);
    await base.discardChanges();
    return;
  }
  fs.mkdirSync(path.dirname(baseDir), { recursive: true });
  await target.raw(['worktree', 'add', '--detach', baseDir, baseBranch]);
}

export class BuildError extends Error {
  constructor(dir: string, output: string) {
    super(`Building ${dir} failed: ${output.trim().slice(0, 500)}`);
    this.name = 'BuildError';
  }
}

/**
 * Builds the CommonJS bundle of one copy (`rollup -c rollup.config.js`, the
 * first step of the target's `npm run build`). `rollupBin` may come from
 * another copy: the config has no plugins, so the base worktree needs no
 * `npm install` of its own.
 */
export async function buildCopy(dir: string, rollupBin: string, config = 'rollup.config.js'): Promise<void> {
  const result = await run(process.execPath, [rollupBin, '-c', config], { cwd: dir, timeoutMs: 120_000 });
  if (result.code !== 0) throw new BuildError(dir, result.stderr || result.stdout);
}
