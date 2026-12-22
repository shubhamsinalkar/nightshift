import path from 'node:path';
import { writeFileAtomic } from './fsutil.ts';
import type { Counterexample, LedgerEntry } from './ledger.ts';
import type { LogLine } from './log.ts';

/** Everything the report says, computed from the ledger and the log. No agent touches these numbers. */
export interface ReportData {
  runId: string;
  startedAt: string;
  endedAt: string;
  hours: number;
  counts: { kept: number; rejected: number; gatePending: number; skipped: number; unfinished: number; total: number };
  kept: { batchId: string; rule: string; file: string; issues: number; inputs: number; prUrl?: string; gate: string }[];
  rejected: { batchId: string; rule: string; file: string; reason: string; prUrl?: string; counterexample?: Counterexample }[];
  gatePending: { batchId: string; prUrl?: string }[];
  wontFix: { batchId: string; file: string; issueKey: string; reason: string }[];
  incidents: Incident[];
  usage: UsageRow[];
}

export interface Incident {
  at: string;
  kind: string;
  text: string;
}

export interface UsageRow {
  profile: string;
  model: string;
  calls: number;
  failedCalls: number;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

/** What the Reporter writes: a few sentences, never numbers of its own. */
export interface ReportProse {
  summary: string;
  incidents: string;
  decisions: string;
}

const fixCount = (e: LedgerEntry): number => {
  const n = (e.triage ?? []).filter((t) => t.verdict === 'fix').length;
  return n > 0 ? n : e.issueKeys.length;
};

const asRecord = (data: unknown): Record<string, unknown> =>
  typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};

const text = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

/** The things that went wrong or changed course, in time order, from the log. */
export function collectIncidents(lines: readonly LogLine[], opts: { batchesFallback?: string } = {}): Incident[] {
  const out: Incident[] = [];
  const add = (l: LogLine, kind: string, msg: string): void => {
    out.push({ at: l.ts, kind, text: msg });
  };
  for (const l of lines) {
    const d = asRecord(l.data);
    const where = l.batch ? ` (${l.batch}${l.step ? `/${l.step}` : ''})` : '';
    switch (l.event) {
      case 'resume':
        add(l, 'resume', `Shift restarted and resumed${where}; ${Array.isArray(d.skipped) ? d.skipped.length : 0} finished batch(es) skipped`);
        break;
      case 'chaos.kill':
        add(l, 'chaos', `Chaos kill of the shift process (pid ${text(d.pid)})`);
        break;
      case 'fixer.orphan_killed':
        add(l, 'orphan', `Killed an orphaned Fixer process (pid ${text(d.pid)})`);
        break;
      case 'fixer.limit':
        add(l, 'limit', `Fixer limit on ${text(d.profile)}${where}: ${text(d.detail)}`.slice(0, 300));
        break;
      case 'fixer.fallback':
        add(l, 'fallback', `Fixer fell back to ${text(d.profile)} / ${text(d.model)}${where}`);
        break;
      case 'fixer.sleep':
        add(l, 'sleep', `Fixer slept until ${text(d.until)}${where}`);
        break;
      case 'fixer.connection_lost':
        add(l, 'connection', `Fixer lost its connection on ${text(d.profile)}${where}`);
        break;
      case 'fixer.error':
        add(l, 'error', `Fixer error on ${text(d.profile)}${where}: ${text(d.detail)}`.slice(0, 300));
        break;
      case 'fixer.unavailable':
        add(l, 'error', `No Fixer available${where}: ${text(d.message)}`.slice(0, 300));
        break;
      case 'network.wait':
        add(l, 'connection', `Network unreachable${where}; waited and tried again: ${text(d.message)}`.slice(0, 300));
        break;
      case 'batch.error':
        add(l, 'error', `Batch error${where}: ${text(d.message)}`.slice(0, 300));
        break;
      case 'git.stale_lock':
        add(l, 'git', `Removed stale git lock files: ${text(d.removed)}`);
        break;
      case 'triage':
        if (d.source === 'fallback') add(l, 'scout', `Scout fallback in triage${where}: ${text(d.fallbackReason)}`.slice(0, 300));
        break;
      case 'agent.call':
        if (d.result === 'refused') add(l, 'agent', `${text(d.agent)} call refused by ${text(d.model)}${where}`);
        break;
      default:
    }
  }
  if (opts.batchesFallback) {
    out.unshift({ at: lines[0]?.ts ?? '', kind: 'scout', text: `Scout fallback in batch ordering: ${opts.batchesFallback}` });
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** Fixer calls, tokens and cost per profile, from `fixer.call` events. */
export function collectUsage(lines: readonly LogLine[]): UsageRow[] {
  const rows = new Map<string, UsageRow>();
  for (const l of lines) {
    if (l.event !== 'fixer.call') continue;
    const d = asRecord(l.data);
    const profile = text(d.profile);
    const model = text(d.model);
    const row = rows.get(`${profile}\u0000${model}`) ?? { profile, model, calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0, usd: 0 };
    row.calls++;
    if (d.classification !== 'success') row.failedCalls++;
    const usage = asRecord(d.usage);
    row.inputTokens += Number(usage.input_tokens) || 0;
    row.outputTokens += Number(usage.output_tokens) || 0;
    row.usd += (Number(usage.estimated_usd_micros) || 0) / 1_000_000;
    rows.set(`${profile}\u0000${model}`, row);
  }
  return [...rows.values()].sort((a, b) => b.calls - a.calls);
}

export interface ReportInput {
  runId: string;
  startedAt: string;
  endedAt: string;
  entries: readonly LedgerEntry[];
  /** Log lines of the shift. */
  log: readonly LogLine[];
  batchesFallback?: string;
}

export function computeReport(input: ReportInput): ReportData {
  const { entries } = input;
  const by = (status: LedgerEntry['status']) => entries.filter((e) => e.status === status);
  const kept = by('kept');
  const rejected = by('rejected');
  const pending = by('gate_pending');
  const skipped = by('skipped');
  const unfinished = entries.length - kept.length - rejected.length - pending.length - skipped.length;
  const hours = (Date.parse(input.endedAt) - Date.parse(input.startedAt)) / 3_600_000;

  return {
    runId: input.runId,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    hours: Math.round(hours * 100) / 100,
    counts: { kept: kept.length, rejected: rejected.length, gatePending: pending.length, skipped: skipped.length, unfinished, total: entries.length },
    kept: kept.map((e) => ({
      batchId: e.batchId,
      rule: e.rule,
      file: e.file,
      issues: fixCount(e),
      inputs: e.inputs ?? 0,
      ...(e.prUrl ? { prUrl: e.prUrl } : {}),
      gate: 'OK',
    })),
    rejected: rejected.map((e) => ({
      batchId: e.batchId,
      rule: e.rule,
      file: e.file,
      reason: e.reason ?? 'unknown',
      ...(e.prUrl ? { prUrl: e.prUrl } : {}),
      ...(e.counterexample ? { counterexample: e.counterexample } : {}),
    })),
    gatePending: pending.map((e) => ({ batchId: e.batchId, ...(e.prUrl ? { prUrl: e.prUrl } : {}) })),
    wontFix: entries.flatMap((e) =>
      (e.triage ?? [])
        .filter((t) => t.verdict === 'likely_false_positive')
        .map((t) => ({ batchId: e.batchId, file: e.file, issueKey: t.issueKey, reason: t.reason })),
    ),
    incidents: collectIncidents(input.log, input.batchesFallback ? { batchesFallback: input.batchesFallback } : {}),
    usage: collectUsage(input.log),
  };
}

/** Prose used when the Reporter is unavailable: plain sentences built from the numbers. */
export function fallbackProse(data: ReportData): ReportProse {
  const c = data.counts;
  return {
    summary: `The shift ran ${data.hours} hours: ${c.kept} batch(es) kept, ${c.rejected} rejected, ${c.gatePending} waiting for the quality gate, ${c.skipped} skipped.`,
    incidents:
      data.incidents.length === 0
        ? 'Nothing went wrong during this shift.'
        : `${data.incidents.length} event(s) are listed below, from crashes and restarts to Fixer limits.`,
    decisions: `${c.kept} pull request(s) are waiting for your merge decision, and ${data.wontFix.length} issue(s) are suggested as won't-fix.`,
  };
}

const cell = (value: string): string => value.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
const json = (value: unknown): string => JSON.stringify(value);

/** The morning report as Markdown. Numbers come from `data`; sentences from `prose`. */
export function renderReport(data: ReportData, prose: ReportProse): string {
  const c = data.counts;
  const out: string[] = [];
  out.push('# Cobbler morning report', '');
  out.push('## 1. Headline', '', prose.summary, '');
  out.push('| Kept | Rejected | Gate pending | Skipped | Unfinished |', '|---|---|---|---|---|');
  out.push(`| ${c.kept} | ${c.rejected} | ${c.gatePending} | ${c.skipped} | ${c.unfinished} |`, '');
  out.push(`- Started: ${data.startedAt}`, `- Ended: ${data.endedAt}`, `- Total: ${data.hours} hours`, `- Shift: \`${data.runId}\``, '');

  out.push('## 2. Kept PRs', '');
  if (data.kept.length === 0) out.push('None.');
  else {
    out.push('| PR | Rule | File | Issues | Differential check | Gate |', '|---|---|---|---|---|---|');
    for (const k of data.kept) {
      out.push(`| ${k.prUrl ?? k.batchId} | ${k.rule} | \`${k.file}\` | ${k.issues} | 0 differences across ${k.inputs} inputs | ${k.gate} |`);
    }
  }
  if (data.gatePending.length > 0) {
    out.push('', 'Still waiting for the quality gate:');
    for (const p of data.gatePending) out.push(`- \`${p.batchId}\` ${p.prUrl ?? ''}`.trimEnd());
  }
  out.push('');

  out.push('## 3. Rejected', '');
  if (data.rejected.length === 0) out.push('None.');
  for (const r of data.rejected) {
    out.push(`- \`${r.batchId}\` (${r.rule}, \`${r.file}\`): **${r.reason}**${r.prUrl ? `, ${r.prUrl}` : ''}`);
    if (r.counterexample) {
      const x = r.counterexample;
      out.push(`  - Counterexample: \`${x.expr}\` with variables ${json(x.vars)}: before ${json(x.before)}, after ${json(x.after)}`);
    }
  }
  out.push('');

  out.push("## 4. Suggested won't-fix", '');
  if (data.wontFix.length === 0) out.push('None.');
  for (const w of data.wontFix) out.push(`- \`${w.issueKey}\` in \`${w.file}\` (${w.batchId}): ${cell(w.reason)}`);
  out.push('');

  out.push('## 5. What went wrong', '', prose.incidents, '');
  if (data.incidents.length > 0) {
    for (const i of data.incidents) out.push(`- ${i.at} [${i.kind}] ${cell(i.text)}`);
    out.push('');
  }

  out.push('## 6. Model usage', '');
  if (data.usage.length === 0) out.push('No Fixer calls.');
  else {
    out.push('| Profile | Model | Calls | Failed | Input tokens | Output tokens | Cost (USD) |', '|---|---|---|---|---|---|---|');
    for (const u of data.usage) {
      out.push(`| ${u.profile} | ${u.model} | ${u.calls} | ${u.failedCalls} | ${u.inputTokens} | ${u.outputTokens} | ${u.usd.toFixed(2)} |`);
    }
  }
  out.push('');

  out.push('## 7. Needs your decision', '', prose.decisions, '');
  if (data.kept.length > 0) {
    out.push('Pull requests to merge:');
    for (const k of data.kept) out.push(`- ${k.prUrl ?? k.batchId}`);
  }
  if (data.wontFix.length > 0) out.push('', `Won't-fix items to confirm: ${data.wontFix.length} (see section 4).`);
  out.push('');
  return out.join('\n');
}

export function reportPath(runDir: string): string {
  return path.join(runDir, 'morning-report.md');
}

export function writeReport(runDir: string, markdown: string): string {
  const file = reportPath(runDir);
  writeFileAtomic(file, markdown);
  return file;
}
