import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './fsutil.ts';

/** What Cobbler stores per batch: Omega's checkpoint plus who it belongs to. */
export interface SavedCheckpoint<C = unknown> {
  batchId: string;
  workflowId: string;
  workflowRunId: string;
  savedAt: string;
  checkpoint: C;
}

/** state/checkpoints/<batchId>.json, written atomically on every checkpoint. */
export class CheckpointStore {
  constructor(readonly dir: string) {}

  file(batchId: string): string {
    return path.join(this.dir, `${batchId}.json`);
  }

  save<C>(saved: SavedCheckpoint<C>): void {
    writeJsonAtomic(this.file(saved.batchId), saved);
  }

  load<C = unknown>(batchId: string): SavedCheckpoint<C> | undefined {
    const file = this.file(batchId);
    if (!fs.existsSync(file)) return undefined;
    return JSON.parse(fs.readFileSync(file, 'utf8')) as SavedCheckpoint<C>;
  }

  remove(batchId: string): void {
    fs.rmSync(this.file(batchId), { force: true });
  }
}
