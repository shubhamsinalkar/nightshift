import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { chaosOffsets, supervise, type SupervisorOptions } from '../src/supervisor.ts';

/** A stand-in child that exits with `code` after `after` ms, or never (`after` undefined) until `die` is called. */
function fakeChild(pid: number, exit?: { code: number; after?: number }) {
  const child = Object.assign(new EventEmitter(), { pid }) as unknown as ChildProcess;
  const die = (code: number): void => void setImmediate(() => child.emit('exit', code, null));
  // The exit timer starts when the supervisor starts listening, as for a real child.
  let scheduled = false;
  child.on('newListener', (event) => {
    if (event !== 'exit' || !exit || scheduled) return;
    scheduled = true;
    setTimeout(() => die(exit.code), exit.after ?? 0);
  });
  return { child, die };
}

function options(children: ReturnType<typeof fakeChild>[], extra: Partial<SupervisorOptions> = {}) {
  const started: number[] = [];
  const opts: SupervisorOptions = {
    start: () => {
      const next = children[started.length];
      if (!next) throw new Error('more starts than children');
      started.push(started.length);
      return next.child;
    },
    endsAt: () => Date.now() + 3_600_000,
    kills: [],
    killTree: vi.fn(),
    onKill: vi.fn(),
    log: vi.fn(),
    wait: async () => {},
    ...extra,
  };
  return { opts, started };
}

describe('chaosOffsets', () => {
  it('gives the same moments for the same seed, sorted, inside the 15%..75% window', () => {
    const a = chaosOffsets(5, 1_800_000, 7);
    expect(a).toEqual(chaosOffsets(5, 1_800_000, 7));
    expect(a).not.toEqual(chaosOffsets(5, 1_800_000, 8));
    expect(a).toEqual([...a].sort((x, y) => x - y));
    expect(a.every((o) => o >= 270_000 && o <= 1_350_000)).toBe(true);
  });

  it('gives no moments for --chaos 0', () => {
    expect(chaosOffsets(0, 1000, 1)).toEqual([]);
  });
});

describe('supervise', () => {
  it('stops when the shift exits 0, the shift having ended', async () => {
    const { opts, started } = options([fakeChild(1, { code: 0 })]);
    expect(await supervise(opts)).toBe(0);
    expect(started).toHaveLength(1);
  });

  it('restarts a shift that exits non-zero before the end time', async () => {
    const { opts, started } = options([fakeChild(1, { code: 1, after: 40 }), fakeChild(2, { code: 0 })]);
    expect(await supervise(opts)).toBe(0);
    expect(started).toHaveLength(2);
    expect(opts.log).toHaveBeenCalledWith(expect.stringContaining('restarting'));
  });

  it('does not restart after the end time', async () => {
    const { opts, started } = options([fakeChild(1, { code: 3 })], { endsAt: () => Date.now() - 1 });
    expect(await supervise(opts)).toBe(3);
    expect(started).toHaveLength(1);
  });

  it('kills the child at the chaos moment, logs it, and restarts it once', async () => {
    const first = fakeChild(11);
    const { opts, started } = options([first, fakeChild(12, { code: 0 })], {
      kills: [20],
      killTree: vi.fn(() => first.die(1)),
    });
    expect(await supervise(opts)).toBe(0);
    expect(opts.killTree).toHaveBeenCalledExactlyOnceWith(11);
    expect(opts.onKill).toHaveBeenCalledExactlyOnceWith(11, 1);
    expect(started).toHaveLength(2);
  });

  it('keeps a chaos kill that did not land because the child exited first', async () => {
    // The first child exits at once; the kill, still due, lands on the second.
    const children = [fakeChild(1, { code: 1 }), fakeChild(2), fakeChild(3, { code: 0 })];
    const kill = vi.fn(() => (children[1] as ReturnType<typeof fakeChild>).die(1));
    const { opts, started } = options(children, { kills: [150], killTree: kill });
    expect(await supervise(opts)).toBe(0);
    expect(kill).toHaveBeenCalledExactlyOnceWith(2);
    expect(started).toHaveLength(3);
  });

  it('gives up on a crash loop of quick failures', async () => {
    const children = Array.from({ length: 5 }, (_, i) => fakeChild(i + 1, { code: 1 }));
    const { opts, started } = options(children, { maxQuickFailures: 3 });
    expect(await supervise(opts)).toBe(1);
    expect(started).toHaveLength(3);
    expect(opts.log).toHaveBeenCalledWith(expect.stringContaining('giving up'));
  });
});
