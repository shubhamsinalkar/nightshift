import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Creates a fresh temp dir (its path may contain spaces on Windows). */
export function makeTempDir(prefix = 'cobbler-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}
