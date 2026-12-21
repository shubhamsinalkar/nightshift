import { run, type RunResult } from './proc.ts';

export interface PrRef {
  number: number;
  url: string;
}

export interface NewPr {
  base: string;
  head: string;
  title: string;
  body: string;
}

/** The pull request calls the Verifier needs; `Gh` is the real one. */
export interface PrApi {
  find(head: string): Promise<PrRef | undefined>;
  create(pr: NewPr): Promise<PrRef>;
}

export class GhError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly result: RunResult,
  ) {
    super(`gh ${args.slice(0, 2).join(' ')} failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
    this.name = 'GhError';
  }
}

export type GhExec = (args: readonly string[], input?: string) => Promise<RunResult>;

const GH_TIMEOUT_MS = 120_000;

const defaultExec: GhExec = (args, input) => run('gh', args, { timeoutMs: GH_TIMEOUT_MS, ...(input === undefined ? {} : { input }) });

/**
 * `gh pr ...` on the target repo. `--repo` goes on every call: on a fork `gh`
 * can default to the upstream repository.
 */
export class Gh implements PrApi {
  constructor(
    readonly repo: string,
    private readonly exec: GhExec = defaultExec,
  ) {}

  private async ok(args: readonly string[], input?: string): Promise<string> {
    const result = await this.exec(args, input);
    if (result.code !== 0) throw new GhError(args, result);
    return result.stdout;
  }

  /** The open pull request from `head`, if there is one. */
  async find(head: string): Promise<PrRef | undefined> {
    const out = await this.ok(['pr', 'list', '--repo', this.repo, '--head', head, '--json', 'number,url']);
    const list = JSON.parse(out || '[]') as PrRef[];
    return list[0];
  }

  /** Every open pull request, with its head branch. */
  async listOpen(): Promise<{ number: number; headRefName: string }[]> {
    const out = await this.ok(['pr', 'list', '--repo', this.repo, '--state', 'open', '--limit', '200', '--json', 'number,headRefName']);
    return JSON.parse(out || '[]') as { number: number; headRefName: string }[];
  }

  async close(number: number, comment: string): Promise<void> {
    await this.ok(['pr', 'close', String(number), '--repo', this.repo, '--comment', comment]);
  }

  /** Opens a pull request; the body goes in on stdin, so it needs no quoting. */
  async create(pr: NewPr): Promise<PrRef> {
    const out = await this.ok(
      ['pr', 'create', '--repo', this.repo, '--base', pr.base, '--head', pr.head, '--title', pr.title, '--body-file', '-'],
      pr.body,
    );
    const url = out.trim().split(/\r?\n/).pop() ?? '';
    const match = /\/pull\/(\d+)/.exec(url);
    if (!match) throw new Error(`gh pr create printed no pull request URL: ${out.slice(0, 200)}`);
    return { number: Number(match[1]), url };
  }
}
