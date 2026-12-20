import fs from 'node:fs';
import path from 'node:path';

/**
 * Writes `data` to `file` atomically: write a temp file in the same directory,
 * fsync it, then rename it into place. Readers see either the old or the new
 * content, never a partial file.
 */
export function writeFileAtomic(file: string, data: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetry(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Appends `data` to `file` and fsyncs it before returning, so a crash right
 * after the call never loses the appended bytes. Creates the file if needed.
 */
export function appendFileDurable(file: string, data: string): void {
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Writes JSON atomically, pretty-printed with a trailing newline. */
export function writeJsonAtomic(file: string, value: unknown): void {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * On Windows, rename can fail briefly with EPERM/EBUSY while another process
 * (antivirus, indexer, a reader) holds the target open. Retry a few times.
 */
function renameWithRetry(from: string, to: string, attempts = 10): void {
  for (let i = 1; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (i >= attempts || !code || !RETRYABLE.has(code)) throw err;
      sleepSync(10 * i);
    }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
