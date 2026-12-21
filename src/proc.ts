import { spawn, spawnSync } from 'node:child_process';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** True when `timeoutMs` passed and the process tree was killed. */
  timedOut?: boolean;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Kill the process tree after this many milliseconds. */
  timeoutMs?: number;
  input?: string;
  /** Give the child its own process group, so it can outlive this process. */
  detached?: boolean;
  /** Called with the child's pid as soon as it has started. */
  onSpawn?: (pid: number) => void;
}

/**
 * Runs a program with its arguments passed separately (`shell: false`), so
 * paths with spaces need no quoting. Resolves with the exit code; never
 * rejects on a non-zero exit.
 */
export function run(cmd: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      shell: false,
      windowsHide: true,
      detached: opts.detached ?? false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (child.pid !== undefined) opts.onSpawn?.(child.pid);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    if (opts.timeoutMs !== undefined && child.pid !== undefined) {
      const pid = child.pid;
      timer = setTimeout(() => {
        timedOut = true;
        killTree(pid);
      }, opts.timeoutMs);
    }
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      const result: RunResult = { code: code ?? (signal ? 143 : 1), stdout, stderr };
      if (timedOut) result.timedOut = true;
      resolve(result);
    });
    child.stdin.end(opts.input ?? '');
  });
}

/**
 * How to run `npm <args>` with `shell: false`: on Windows npm is a `.cmd`
 * file, which only `cmd.exe` can start.
 */
export function npmCommand(args: readonly string[], platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform === 'win32') return ['cmd.exe', ['/d', '/s', '/c', 'npm', ...args]];
  return ['npm', [...args]];
}

/** The command that kills a process tree on this platform. */
export function killTreeCommand(pid: number, platform: NodeJS.Platform = process.platform): [string, string[]] | undefined {
  if (platform === 'win32') return ['taskkill', ['/PID', String(pid), '/T', '/F']];
  return undefined;
}

/**
 * Kills a process and its children: `taskkill /PID <pid> /T /F` on Windows,
 * `process.kill(-pid)` (the process group) elsewhere. Never throws.
 */
export function killTree(pid: number): void {
  const cmd = killTreeCommand(pid);
  try {
    if (cmd) spawnSync(cmd[0], cmd[1], { stdio: 'ignore', windowsHide: true, shell: false });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}
