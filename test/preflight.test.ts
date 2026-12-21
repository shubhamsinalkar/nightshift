import { describe, expect, it, vi } from 'vitest';
import { allPassed, formatPreflight, LAPTOP_CHECKLIST, MIN_FREE_BYTES, type PreflightDeps, runPreflight } from '../src/preflight.ts';

const ok = { code: 0, stdout: 'v1\n', stderr: '' };

function deps(patch: Partial<PreflightDeps> = {}): PreflightDeps {
  return {
    run: vi.fn(async () => ok),
    env: { GROQ_API_KEY: 'k' },
    freeBytes: () => MIN_FREE_BYTES + 1,
    targetTests: vi.fn(async () => ok),
    root: '.',
    ...patch,
  };
}

const outcome = (results: Awaited<ReturnType<typeof runPreflight>>, name: string) => results.find((r) => r.name === name);

describe('runPreflight', () => {
  it('passes when every tool works, the key is set, the disk is big enough and the tests are green', async () => {
    const results = await runPreflight(deps());
    expect(allPassed(results)).toBe(true);
    expect(results.map((r) => r.name)).toEqual(['tirion', 'gh auth', 'claude auth', 'git', 'GROQ_API_KEY', 'disk space', 'target tests on master']);
  });

  it('runs the documented commands', async () => {
    const d = deps();
    await runPreflight(d);
    const calls = (d.run as ReturnType<typeof vi.fn>).mock.calls.map((c) => `${c[0]} ${(c[1] as string[]).join(' ')}`);
    expect(calls).toEqual(['tirion --version', 'gh auth status', 'claude auth status', 'git --version']);
  });

  it('fails a tool that exits non-zero, with its output', async () => {
    const results = await runPreflight(deps({ run: async (cmd) => (cmd === 'gh' ? { code: 1, stdout: '', stderr: 'not logged in' } : ok) }));
    expect(outcome(results, 'gh auth')).toMatchObject({ ok: false, detail: 'exit 1: not logged in' });
    expect(allPassed(results)).toBe(false);
  });

  it('fails a tool that is not installed instead of throwing', async () => {
    const results = await runPreflight(
      deps({
        run: async (cmd) => {
          if (cmd === 'claude') throw new Error('spawn claude ENOENT');
          return ok;
        },
      }),
    );
    expect(outcome(results, 'claude auth')).toMatchObject({ ok: false, detail: 'spawn claude ENOENT' });
  });

  it('fails without GROQ_API_KEY, also when it is blank', async () => {
    expect(outcome(await runPreflight(deps({ env: {} })), 'GROQ_API_KEY')?.ok).toBe(false);
    expect(outcome(await runPreflight(deps({ env: { GROQ_API_KEY: '  ' } })), 'GROQ_API_KEY')?.ok).toBe(false);
  });

  it('fails below 2 GB free and passes at exactly 2 GB', async () => {
    expect(outcome(await runPreflight(deps({ freeBytes: () => MIN_FREE_BYTES - 1 })), 'disk space')?.ok).toBe(false);
    expect(outcome(await runPreflight(deps({ freeBytes: () => MIN_FREE_BYTES })), 'disk space')?.ok).toBe(true);
  });

  it('fails when the target tests are red on master, showing the last lines', async () => {
    const results = await runPreflight(deps({ targetTests: async () => ({ code: 1, stdout: 'a\nb\n3 failing', stderr: '' }) }));
    const tests = outcome(results, 'target tests on master');
    expect(tests?.ok).toBe(false);
    expect(tests?.detail).toContain('3 failing');
  });

  it('fails when the target tests time out or cannot start', async () => {
    expect(outcome(await runPreflight(deps({ targetTests: async () => ({ code: 0, stdout: '', stderr: '', timedOut: true }) })), 'target tests on master')?.ok).toBe(false);
    const broken = await runPreflight(deps({ targetTests: async () => Promise.reject(new Error('checkout failed')) }));
    expect(outcome(broken, 'target tests on master')).toMatchObject({ ok: false, detail: 'checkout failed' });
  });

  it('skips the target tests while a shift is using the clone', async () => {
    const d = deps({ skipTargetTests: true });
    const results = await runPreflight(d);
    expect(d.targetTests).not.toHaveBeenCalled();
    expect(outcome(results, 'target tests on master')?.detail).toContain('skipped');
    expect(allPassed(results)).toBe(true);
  });
});

describe('formatPreflight', () => {
  it('marks each check and prints the laptop checklist', () => {
    const text = formatPreflight([
      { name: 'git', ok: true, detail: 'git version 2' },
      { name: 'gh auth', ok: false, detail: 'exit 1' },
    ]);
    expect(text).toContain('PASS  git: git version 2');
    expect(text).toContain('FAIL  gh auth: exit 1');
    for (const item of LAPTOP_CHECKLIST) expect(text).toContain(item);
    expect(LAPTOP_CHECKLIST.join(' ')).toMatch(/Sleep.*never.*Windows Update.*paused.*lid.*do nothing/i);
  });
});
