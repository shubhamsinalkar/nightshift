import path from 'node:path';
import { writeProse } from './agents/reporter.ts';
import type { ScoutAsk } from './agents/scout.ts';
import type { BatchesFile } from './batches.ts';
import { type Paths, runDateFolder } from './config.ts';
import type { Ledger } from './ledger.ts';
import { type Logger, readLog } from './log.ts';
import { computeReport, renderReport, writeReport } from './report.ts';
import type { ShiftState } from './shift.ts';

/**
 * Writes runs/<date>/morning-report.md for a finished shift: the numbers come
 * from the ledger and the shift's log lines, the prose from the Reporter
 * (or plain sentences when it is unavailable). Returns the file's path.
 */
export async function writeMorningReport(
  ctx: { state: ShiftState; ledger: Ledger; logger: Logger; batches: BatchesFile },
  p: Pick<Paths, 'runs'>,
  ask: ScoutAsk | undefined,
): Promise<string> {
  const { state } = ctx;
  const dir = runDateFolder(new Date(state.startedAt), p.runs);
  const log = readLog(path.join(dir, 'log.jsonl')).filter((l) => l.runId === state.runId);
  const data = computeReport({
    runId: state.runId,
    startedAt: state.startedAt,
    endedAt: state.endedAt ?? new Date().toISOString(),
    entries: ctx.ledger.all(),
    log,
    ...(ctx.batches.orderedBy === 'fallback' && ctx.batches.fallbackReason ? { batchesFallback: ctx.batches.fallbackReason } : {}),
  });
  const { prose, source } = await writeProse(data, ask, ctx.logger);
  const file = writeReport(dir, renderReport(data, prose));
  ctx.logger.info('report.written', { step: 'report', data: { file, prose: source } });
  return file;
}
