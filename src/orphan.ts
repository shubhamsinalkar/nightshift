/**
 * No orphan Fixer. Killing only the shift process can leave its Fixer child
 * editing the target clone. The child's pid is saved while it runs, and the
 * next start kills that process tree before touching the clone.
 */
import fs from 'node:fs';
import { writeJsonAtomic } from './fsutil.ts';
import { killTree, run, type RunOptions, type RunResult } from './proc.ts';

export interface PidRecord {
  pid: number;
  /** Epoch ms. With the pid it identifies the process, as pids get reused. */
  startedAt: number;
  /** The Cobbler process that started the child. */
  ownerPid: number;
  ownerStartedAt: number;
}

const START_TOLERANCE_MS = 10_000;

/** `ps -o etime=` output, `[[dd-]hh:]mm:ss`, in seconds. */
export function parseEtime(text: string): number | undefined {
  const match = /^(?:(\d+)-)?(\d+(?::\d+){1,2})$/.exec(text.trim());
  if (!match) return undefined;
  const clock = match[2]!.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  return Number(match[1] ?? 0) * 86_400 + clock;
}

/** When process `pid` started (epoch ms); undefined when it is not running. */
export async function processStartTime(pid: number): Promise<number | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (process.platform === 'win32') {
    const script =
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; ` +
      'if ($p) { ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() }';
    const result = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script]);
    const ms = Number(result.stdout.trim());
    return ms > 0 ? ms : undefined;
  }
  const result = await run('ps', ['-o', 'etime=', '-p', String(pid)]);
  const elapsed = parseEtime(result.stdout);
  return elapsed === undefined ? undefined : Date.now() - elapsed * 1000;
}

/** `run`, with the child's pid saved in `pidFile` for as long as it runs. */
export async function runTracked(
  cmd: string,
  args: readonly string[],
  opts: RunOptions & { pidFile: string },
): Promise<RunResult> {
  const { pidFile, onSpawn, ...rest } = opts;
  try {
    return await run(cmd, args, {
      ...rest,
      onSpawn: (pid) => {
        const record: PidRecord = {
          pid,
          startedAt: Date.now(),
          ownerPid: process.pid,
          ownerStartedAt: Math.round(Date.now() - process.uptime() * 1000),
        };
        writeJsonAtomic(pidFile, record);
        onSpawn?.(pid);
      },
    });
  } finally {
    fs.rmSync(pidFile, { force: true });
  }
}

export interface ReapDeps {
  startTime: (pid: number) => Promise<number | undefined>;
  kill: (pid: number) => void;
}

/**
 * Kills the process tree a dead Cobbler process left behind, and returns its
 * pid. Returns undefined when there is nothing to kill. Throws when the
 * process that started the child is still running: that child is no orphan.
 */
export async function reapOrphan(
  pidFile: string,
  deps: ReapDeps = { startTime: processStartTime, kill: killTree },
): Promise<number | undefined> {
  if (!fs.existsSync(pidFile)) return undefined;
  const record = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as PidRecord;
  const isRunning = async (pid: number, startedAt: number): Promise<boolean> => {
    const actual = await deps.startTime(pid);
    return actual !== undefined && Math.abs(actual - startedAt) <= START_TOLERANCE_MS;
  };
  if (record.ownerPid !== process.pid && (await isRunning(record.ownerPid, record.ownerStartedAt))) {
    throw new Error(`Another Cobbler process (pid ${record.ownerPid}) is running the Fixer on the target clone.`);
  }
  const alive = await isRunning(record.pid, record.startedAt);
  if (alive) deps.kill(record.pid);
  fs.rmSync(pidFile, { force: true });
  return alive ? record.pid : undefined;
}
