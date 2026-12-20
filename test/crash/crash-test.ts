/**
 * npm run test:crash — the pull-the-plug test.
 *
 * Starts a shift with the stub fixer against a throwaway target repo, kills
 * only the shift process while the second batch is in its fix step (leaving
 * the fixer's long-running child behind), starts it again, and asserts:
 *   - the restart kills that orphaned child,
 *   - the log has a `resume` line naming that batch and the `fix` step,
 *   - every batch finished before the kill is listed as skipped and never
 *     runs a step again,
 *   - each batch ends with exactly one `[cobbler <id>]` commit on its branch.
 * The temp folder is removed on success and kept (path printed) on failure.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from '../../src/fsutil.ts';
import { Git } from '../../src/git.ts';
import { type PidRecord, processStartTime } from '../../src/orphan.ts';
import { Ledger } from '../../src/ledger.ts';
import { type LogLine, readLog } from '../../src/log.ts';
import { killTree, sleep } from '../../src/proc.ts';
import { branchName, commitMarker } from '../../src/workflow.ts';
import { fixtureBatchesFile, makeTargetRepo } from '../fixtures/target.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHIFT = path.join(ROOT, 'src', 'shift.ts');
const STUB_DELAY_MS = 2000;
const RUN_TIMEOUT_MS = 120_000;

function startShift(home: string, targetDir: string, out: fs.WriteStream): ChildProcess {
  const args = [
    '--import',
    'tsx',
    SHIFT,
    '--stub',
    '--stub-child',
    '--exit-when-done',
    '--hours',
    '1',
    '--home',
    home,
    '--target',
    targetDir,
    '--batches',
    path.join(home, '..', 'batches-input.json'),
    '--heartbeat-ms',
    '500',
    '--batch-spacing-ms',
    '0',
    '--stub-delay-ms',
    String(STUB_DELAY_MS),
  ];
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.pipe(out, { end: false });
  child.stderr?.pipe(out, { end: false });
  return child;
}

function exited(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    const timer = setTimeout(() => reject(new Error(`shift did not exit within ${timeoutMs} ms`)), timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function logLines(home: string): LogLine[] {
  const runs = path.join(home, 'runs');
  if (!fs.existsSync(runs)) return [];
  return fs.readdirSync(runs).flatMap((d) => readLog(path.join(runs, d, 'log.jsonl')));
}

async function main(): Promise<number> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cobbler crash '));
  const home = path.join(tmp, 'home');
  const targetDir = path.join(tmp, 'target');
  const out = fs.createWriteStream(path.join(tmp, 'shift-output.txt'));
  const failures: string[] = [];
  const check = (ok: boolean, what: string): void => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
    if (!ok) failures.push(what);
  };

  let orphanPid: number | undefined;
  try {
    await makeTargetRepo(targetDir);
    const batches = fixtureBatchesFile().batches;
    // The shift builds its own batches.json from this, stamped with its runId.
    writeJsonAtomic(path.join(tmp, 'batches-input.json'), fixtureBatchesFile());
    const victim = batches[1]!.batchId;
    console.log(`Temp folder: ${tmp}`);

    // Run 1: kill during the fix step of the second batch.
    const first = startShift(home, targetDir, out);
    const deadline = Date.now() + RUN_TIMEOUT_MS;
    const pidFile = path.join(home, 'state', 'fixer.pid.json');
    const fixing = (): boolean =>
      logLines(home).some((l) => l.event === 'step.start' && l.batch === victim && l.step === 'fix') &&
      fs.existsSync(pidFile);
    while (!fixing()) {
      if (hasExited(first)) throw new Error('shift exited before reaching the kill point');
      if (Date.now() > deadline) throw new Error('timed out waiting for the kill point');
      await sleep(50);
    }
    await sleep(STUB_DELAY_MS / 4);
    orphanPid = (JSON.parse(fs.readFileSync(pidFile, 'utf8')) as PidRecord).pid;
    console.log(`Killing shift pid ${first.pid} during ${victim}/fix, leaving its child ${orphanPid}`);
    process.kill(first.pid!, 'SIGKILL'); // the shift process only, not its tree
    await exited(first, 15_000);
    check((await processStartTime(orphanPid)) !== undefined, "the fixer's child outlives the killed shift");

    const ledger = new Ledger(path.join(home, 'state', 'ledger.json'));
    const finishedBeforeKill = ledger.all().filter((e) => e.status === 'kept').map((e) => e.batchId);
    const linesBefore = logLines(home).length;

    // Run 2: the restart.
    const second = startShift(home, targetDir, out);
    const code = await exited(second, RUN_TIMEOUT_MS);
    check(code === 0, `restarted shift exits 0 (got ${code})`);

    const lines = logLines(home);
    const after = lines.slice(linesBefore);
    const reaped = after.find((l) => l.event === 'fixer.orphan_killed');
    check((reaped?.data as { pid?: number } | undefined)?.pid === orphanPid, 'the restart logs that it killed the orphan');
    check((await processStartTime(orphanPid)) === undefined, 'the orphaned child is gone');
    const resume = after.find((l) => l.event === 'resume');
    const resumeData = (resume?.data ?? {}) as { skipped?: string[]; fromCheckpoint?: boolean };
    const skipped = (resumeData.skipped ?? []).slice().sort();
    check(resume !== undefined, 'log has a resume line');
    check(resumeData.fromCheckpoint === true, 'the restart resumed from the saved Omega checkpoint');
    check(resume?.batch === victim, `resume names batch ${victim} (got ${resume?.batch})`);
    check(resume?.step === 'fix', `resume names step fix (got ${resume?.step})`);
    check(finishedBeforeKill.length > 0, `at least one batch finished before the kill (${finishedBeforeKill.join(', ')})`);
    check(
      JSON.stringify(skipped) === JSON.stringify([...finishedBeforeKill].sort()),
      `resume lists every finished batch as skipped (${skipped.join(', ')})`,
    );
    const rerun = after.filter((l) => l.event === 'step.start' && finishedBeforeKill.includes(l.batch ?? ''));
    check(rerun.length === 0, 'no finished batch runs a step after the restart');
    check(lines.some((l) => l.event === 'heartbeat'), 'heartbeats were logged');
    check(lines.filter((l) => l.event === 'shift.start').length === 1, 'exactly one shift.start');
    check(after.some((l) => l.event === 'shift.end'), 'shift.end logged after the restart');

    const stateFile = (name: string) => JSON.parse(fs.readFileSync(path.join(home, 'state', name), 'utf8')) as { runId?: string };
    check(stateFile('batches.json').runId === stateFile('shift.json').runId, "batches.json carries the shift's runId");

    const git = new Git(targetDir);
    for (const b of batches) {
      const entry = ledger.get(b.batchId);
      const status = entry?.status;
      check(status === 'kept', `${b.batchId} ends kept (got ${status})`);
      check(entry?.attempts === 1, `${b.batchId} counts one Fixer attempt (got ${entry?.attempts})`);
      const subjects = await git.commitsSince('master', branchName(b.batchId));
      const stub = subjects.filter((s) => s.includes(commitMarker(b.batchId)));
      check(stub.length === 1 && subjects.length === 1, `${b.batchId} has exactly one stub commit (got ${subjects.length})`);
    }
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
    console.log(`FAIL  ${failures.at(-1)}`);
  } finally {
    out.end();
    if (orphanPid !== undefined && (await processStartTime(orphanPid)) !== undefined) killTree(orphanPid);
  }

  if (failures.length === 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('\nCrash test passed.');
    return 0;
  }
  console.log(`\nCrash test FAILED (${failures.length}). Kept ${tmp} (see shift-output.txt and home/runs).`);
  return 1;
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
