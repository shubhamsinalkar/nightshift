import fs from 'node:fs';
import path from 'node:path';
import { batching } from './config.ts';
import { writeJsonAtomic } from './fsutil.ts';
import { componentPath, type SonarIssue } from './sonar.ts';

export interface BatchIssue {
  key: string;
  line?: number;
  message: string;
}

export interface Batch {
  /** `<rule>__<file-slug>[__p<n>]`, e.g. `S7773__functions__p1`. */
  batchId: string;
  /** Short rule key, e.g. `S7773`. */
  rule: string;
  /** Full rule key, e.g. `javascript:S7773` (what `api/rules/show` takes). */
  ruleKey: string;
  /** Repository path, e.g. `src/functions.js`. */
  file: string;
  issues: BatchIssue[];
}

export const issueKeys = (batch: Pick<Batch, 'issues'>): string[] => batch.issues.map((i) => i.key);

export type OrderSource = 'scout' | 'fallback';

export interface BatchesFile {
  version: 1;
  createdAt: string;
  /** The shift the file belongs to; unset when `npm run scout` wrote it between shifts. */
  runId?: string;
  orderedBy: OrderSource;
  /** Why the Scout's order was not used (set when orderedBy is `fallback`). */
  fallbackReason?: string;
  /** Open issues outside `src/`, left out of every batch. */
  ignoredIssues: number;
  batches: Batch[];
}

/** `javascript:S7773` -> `S7773`. */
export function shortRule(ruleKey: string): string {
  const i = ruleKey.lastIndexOf(':');
  return i === -1 ? ruleKey : ruleKey.slice(i + 1);
}

/**
 * Slug of a file under src/: the path below src/ without its extension, with
 * every run of other characters than letters and digits turned into `-`.
 * `src/functions.js` -> `functions`, `src/a/token-stream.js` -> `a-token-stream`.
 */
export function fileSlug(file: string, keepExtension = false): string {
  let rel = file.startsWith(batching.sourceDir) ? file.slice(batching.sourceDir.length) : file;
  if (!keepExtension) {
    const ext = path.posix.extname(rel);
    if (ext) rel = rel.slice(0, -ext.length);
  }
  return rel.replace(/[^A-Za-z0-9]+/g, '-').replace(/(^-+)|(-+$)/g, '') || 'root';
}

function isUnderSource(file: string): boolean {
  return file.startsWith(batching.sourceDir) && !file.includes('..');
}

const byLineThenKey = (a: BatchIssue, b: BatchIssue): number =>
  (a.line ?? 0) - (b.line ?? 0) || a.key.localeCompare(b.key);

const compareText = (a: string, b: string): number => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

/**
 * Groups issues into batches: all issues of one rule in one file under src/.
 * A group with more than `maxPerBatch` issues is split, in line order, into
 * parts of at most `maxPerBatch`, named `__p1`, `__p2`, ... Issues outside src/
 * are left out. The result is sorted by batch id, so it does not depend on
 * the order the API returned the issues in.
 */
export function groupIssues(
  issues: readonly SonarIssue[],
  opts: { projectKey?: string; maxPerBatch?: number } = {},
): Batch[] {
  const maxPerBatch = opts.maxPerBatch ?? batching.maxIssuesPerBatch;
  if (!Number.isInteger(maxPerBatch) || maxPerBatch < 1) {
    throw new RangeError(`maxPerBatch must be a positive integer, got ${maxPerBatch}`);
  }

  const groups = groupByRuleAndFile(issues, opts.projectKey);
  const slugs = uniqueSlugs([...new Set(groups.map((g) => g.file))]);
  const batches = groups.flatMap((g) => splitGroup(g, slugs.get(g.file)!, maxPerBatch));
  assertUniqueIds(batches);
  return batches.sort((a, b) => compareText(a.batchId, b.batchId));
}

interface IssueGroup {
  ruleKey: string;
  file: string;
  issues: BatchIssue[];
}

function toBatchIssue({ key, line, message }: SonarIssue): BatchIssue {
  return line === undefined ? { key, message } : { key, line, message };
}

/** One group per rule and file under src/; a repeated issue key counts once. */
function groupByRuleAndFile(issues: readonly SonarIssue[], projectKey: string | undefined): IssueGroup[] {
  const groups = new Map<string, IssueGroup>();
  const seen = new Set<string>();
  for (const issue of issues) {
    if (seen.has(issue.key)) continue;
    seen.add(issue.key);
    const file = componentPath(issue.component, projectKey);
    if (!isUnderSource(file)) continue;
    const id = `${issue.rule}\u0000${file}`;
    const group = groups.get(id) ?? { ruleKey: issue.rule, file, issues: [] };
    group.issues.push(toBatchIssue(issue));
    groups.set(id, group);
  }
  return [...groups.values()];
}

/** The batches of one group: its issues in line order, at most `maxPerBatch` each. */
function splitGroup(group: IssueGroup, slug: string, maxPerBatch: number): Batch[] {
  const rule = shortRule(group.ruleKey);
  const base = `${rule}__${slug}`;
  const sorted = [...group.issues].sort(byLineThenKey);
  const parts = Math.ceil(sorted.length / maxPerBatch);
  return Array.from({ length: parts }, (_, p) => ({
    batchId: parts > 1 ? `${base}__p${p + 1}` : base,
    rule,
    ruleKey: group.ruleKey,
    file: group.file,
    issues: sorted.slice(p * maxPerBatch, (p + 1) * maxPerBatch),
  }));
}

function assertUniqueIds(batches: readonly Batch[]): void {
  const ids = new Set<string>();
  for (const b of batches) {
    if (ids.has(b.batchId)) throw new Error(`Duplicate batch id ${b.batchId}`);
    ids.add(b.batchId);
  }
}

/**
 * File slugs, unique per file. Files whose plain slugs collide (e.g.
 * `src/a.js` and `src/a.ts`) keep their extension in the slug.
 */
function uniqueSlugs(files: readonly string[]): Map<string, string> {
  const plain = new Map(files.map((f) => [f, fileSlug(f)]));
  const count = new Map<string, number>();
  for (const slug of plain.values()) count.set(slug, (count.get(slug) ?? 0) + 1);
  return new Map([...plain].map(([file, slug]) => [file, count.get(slug)! > 1 ? fileSlug(file, true) : slug]));
}

/** Fixed order when the Scout fails: fewest issues first, then by batch id. */
export function fallbackOrder(batches: readonly Batch[]): Batch[] {
  return [...batches].sort(
    (a, b) => a.issues.length - b.issues.length || compareText(a.batchId, b.batchId),
  );
}

/**
 * Puts `batches` in the order of `ids`. `ids` must name every batch exactly
 * once and nothing else; otherwise this throws, and the caller falls back.
 */
export function applyOrder(batches: readonly Batch[], ids: readonly string[]): Batch[] {
  const byId = new Map(batches.map((b) => [b.batchId, b]));
  const used = new Set<string>();
  const out: Batch[] = [];
  for (const id of ids) {
    const batch = byId.get(id);
    if (!batch) throw new Error(`Order names an unknown batch: ${id}`);
    if (used.has(id)) throw new Error(`Order names a batch twice: ${id}`);
    used.add(id);
    out.push(batch);
  }
  const missing = batches.filter((b) => !used.has(b.batchId)).map((b) => b.batchId);
  if (missing.length > 0) throw new Error(`Order leaves out ${missing.length} batch(es): ${missing.join(', ')}`);
  return out;
}

export function readBatchesFile(file: string): BatchesFile | undefined {
  if (!fs.existsSync(file)) return undefined;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<BatchesFile>;
  if (parsed.version !== 1 || !Array.isArray(parsed.batches)) {
    throw new Error(`Unrecognised batches file format in ${file}`);
  }
  return parsed as BatchesFile;
}

/** Atomic write: temp file, then rename. */
export function writeBatchesFile(file: string, data: BatchesFile): void {
  writeJsonAtomic(file, data);
}

export interface LoadOrBuildResult {
  data: BatchesFile;
  /** True when an existing file was reused and nothing was fetched or asked. */
  reused: boolean;
}

/**
 * Returns the batches file if it exists (it is written once per shift and
 * reused afterwards); otherwise builds it with `build` and writes it. With a
 * `runId`, a file of another shift is rebuilt and the result is stamped.
 */
export async function loadOrBuildBatches(
  file: string,
  build: () => Promise<BatchesFile>,
  opts: { refresh?: boolean; runId?: string | undefined } = {},
): Promise<LoadOrBuildResult> {
  if (!opts.refresh) {
    const existing = readBatchesFile(file);
    if (existing && (!opts.runId || existing.runId === opts.runId)) return { data: existing, reused: true };
  }
  const built = await build();
  const data = opts.runId ? { ...built, runId: opts.runId } : built;
  writeBatchesFile(file, data);
  return { data, reused: false };
}

/** A plain-text summary of a batches file, for the console. */
export function summarizeBatches(data: BatchesFile, reused: boolean): string {
  const issues = data.batches.reduce((n, b) => n + b.issues.length, 0);
  const lines = [
    `${reused ? 'Reused' : 'Wrote'} batches file (created ${data.createdAt})`,
    `${data.batches.length} batches, ${issues} issues under ${batching.sourceDir}` +
      `, ${data.ignoredIssues} open issues outside it ignored`,
    `Order: ${data.orderedBy}${data.fallbackReason ? ` (${data.fallbackReason})` : ''}`,
    '',
  ];
  const width = Math.max(8, ...data.batches.map((b) => b.batchId.length));
  for (const [i, b] of data.batches.entries()) {
    const n = String(i + 1).padStart(3);
    lines.push(`${n}. ${b.batchId.padEnd(width)}  ${String(b.issues.length).padStart(2)} issues  ${b.file}`);
  }
  return lines.join('\n');
}
