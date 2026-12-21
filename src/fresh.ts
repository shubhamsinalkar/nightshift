import fs from 'node:fs';
import path from 'node:path';
import type { Gh } from './gh.ts';
import type { Git } from './git.ts';
import type { Logger } from './log.ts';

export interface FreshResult {
  archivedTo: string | undefined;
  closedPrs: number[];
  localBranches: string[];
  remoteBranches: string[];
}

export const FIX_PREFIX = 'fix/';

/** `<root>/state-archive/<stamp>`; the stamp has no characters Windows rejects. */
export function archiveDir(root: string, now: Date): string {
  return path.join(root, 'state-archive', now.toISOString().replace(/[:.]/g, '-'));
}

/** Moves `state/` aside (never `runs/`). Undefined when there is no state yet. */
export function archiveState(stateDir: string, root: string, now: Date): string | undefined {
  if (!fs.existsSync(stateDir)) return undefined;
  const dest = archiveDir(root, now);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(stateDir, dest);
  return dest;
}

export interface FreshDeps {
  root: string;
  stateDir: string;
  git: Git;
  gh: Pick<Gh, 'listOpen' | 'close'>;
  baseBranch: string;
  logger: Pick<Logger, 'info' | 'warn'>;
  now?: () => Date;
}

/**
 * `--fresh`: starts a new night from nothing. Archives state/ (keeping runs/),
 * closes the open Cobbler PRs and deletes the fix/* branches in the clone and
 * on the fork. Only for a new shift: a resumed shift never calls this.
 */
export async function freshShift(deps: FreshDeps): Promise<FreshResult> {
  const { git, gh } = deps;
  const closedPrs: number[] = [];
  for (const pr of await gh.listOpen()) {
    if (!pr.headRefName.startsWith(FIX_PREFIX)) continue;
    await gh.close(pr.number, 'Closed by Cobbler: a new shift started with --fresh.');
    closedPrs.push(pr.number);
  }

  // Leave any fix branch before deleting it.
  await git.raw(['checkout', '-f', deps.baseBranch]);
  await git.discardChanges();
  const local = (await git.out(['for-each-ref', '--format=%(refname:short)', `refs/heads/${FIX_PREFIX}`]))
    .split(/\r?\n/)
    .filter(Boolean);
  for (const branch of local) await git.raw(['branch', '-D', branch]);

  const heads = await git.out(['ls-remote', '--heads', 'origin', `${FIX_PREFIX}*`]);
  const remote = heads
    .split(/\r?\n/)
    .map((l) => /refs\/heads\/(.+)$/.exec(l)?.[1])
    .filter((b): b is string => b !== undefined && b.startsWith(FIX_PREFIX));
  if (remote.length > 0) await git.raw(['push', 'origin', '--delete', ...remote]);

  const archivedTo = archiveState(deps.stateDir, deps.root, (deps.now ?? (() => new Date()))());
  const result: FreshResult = { archivedTo, closedPrs, localBranches: local, remoteBranches: remote };
  deps.logger.info('shift.fresh', { data: { ...result } });
  return result;
}
