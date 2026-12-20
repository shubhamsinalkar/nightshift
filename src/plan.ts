import { orderBatches, type ScoutAsk } from './agents/scout.ts';
import { type BatchesFile, groupIssues } from './batches.ts';
import type { SonarClient } from './sonar.ts';

export interface BuildBatchesOptions {
  sonar: Pick<SonarClient, 'openIssues' | 'projectKey'>;
  /** The Scout; undefined means the fixed fallback order. */
  ask: ScoutAsk | undefined;
  now?: () => Date;
}

/** Fetches the open issues, groups them into batches and orders them. */
export async function buildBatchesFile(
  opts: BuildBatchesOptions,
): Promise<{ data: BatchesFile; calls: number }> {
  const issues = await opts.sonar.openIssues();
  const grouped = groupIssues(issues, { projectKey: opts.sonar.projectKey });
  const inBatches = grouped.reduce((n, b) => n + b.issueKeys.length, 0);
  const ordered = await orderBatches(grouped, opts.ask);
  const data: BatchesFile = {
    version: 1,
    createdAt: (opts.now ?? (() => new Date()))().toISOString(),
    orderedBy: ordered.orderedBy,
    ignoredIssues: new Set(issues.map((i) => i.key)).size - inBatches,
    batches: ordered.batches,
  };
  if (ordered.fallbackReason) data.fallbackReason = ordered.fallbackReason;
  return { data, calls: ordered.calls };
}
