/**
 * Live terminal dashboard. Read-only: it reads state/shift.json,
 * state/ledger.json and the shift's log, and changes nothing.
 *
 *   npm run dashboard [-- --once] [--interval-ms 2000]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { paths, runDateFolder } from './config.ts';
import { type LedgerEntry, readLedger } from './ledger.ts';
import { type LogLine, readLog } from './log.ts';
import type { ShiftState } from './shift.ts';

export interface DashboardInput {
  shift: ShiftState | undefined;
  entries: readonly LedgerEntry[];
  /** Log lines of the shift. */
  log: readonly LogLine[];
  now: Date;
}

const IGNORED_EVENTS = new Set(['heartbeat']);

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

const STATUS_ORDER = ['kept', 'rejected', 'gate_pending', 'skipped', 'pr_open', 'pushed', 'checked', 'fixed', 'branched', 'planned'];

/** Counts of the events the dashboard reports. */
export function countEvents(log: readonly LogLine[]) {
  const d = (l: LogLine): Record<string, unknown> => (typeof l.data === 'object' && l.data !== null ? (l.data as Record<string, unknown>) : {});
  const n = (pred: (l: LogLine) => boolean): number => log.filter(pred).length;
  return {
    fixerCalls: n((l) => l.event === 'fixer.call'),
    fixerFailed: n((l) => l.event === 'fixer.call' && d(l).classification !== 'success'),
    groqCalls: n((l) => l.event === 'agent.call'),
    groqRefused: n((l) => l.event === 'agent.call' && d(l).result === 'refused'),
    limits: n((l) => l.event === 'fixer.limit'),
    fallbacks: n((l) => l.event === 'fixer.fallback'),
    resumes: n((l) => l.event === 'resume'),
    chaosKills: n((l) => l.event === 'chaos.kill'),
    errors: n((l) => l.event === 'batch.error' || l.level === 'error'),
  };
}

/** The step a batch is in: its latest `step.start` with no `step.end` after it. */
export function currentStep(log: readonly LogLine[], batch: string | undefined): string | undefined {
  if (!batch) return undefined;
  for (let i = log.length - 1; i >= 0; i--) {
    const l = log[i] as LogLine;
    if (l.batch !== batch) continue;
    if (l.event === 'step.end') return undefined;
    if (l.event === 'step.start') return l.step;
  }
  return undefined;
}

const pad = (text: string, width: number): string => (text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width));

export function renderDashboard(input: DashboardInput): string {
  const { shift, entries, log, now } = input;
  const out: string[] = [];
  out.push('COBBLER DASHBOARD', '='.repeat(60));
  if (!shift) {
    out.push('No shift yet (state/shift.json is missing).');
  } else {
    const start = Date.parse(shift.startedAt);
    const end = Date.parse(shift.endsAt);
    const state = shift.endedAt ? 'ENDED' : now.getTime() >= end ? 'PAST END TIME' : 'RUNNING';
    out.push(`Shift:    ${shift.runId}  [${state}]`);
    out.push(`Elapsed:  ${formatDuration(now.getTime() - start)}   Left: ${shift.endedAt ? '-' : formatDuration(end - now.getTime())}   Ends: ${shift.endsAt}`);
    const step = currentStep(log, shift.currentBatch);
    out.push(`Current:  ${shift.currentBatch ? `${shift.currentBatch}${step ? ` / ${step}` : ''}` : '(idle)'}`);
    const beat = [...log].reverse().find((l) => l.event === 'heartbeat');
    out.push(`Heartbeat: ${beat ? `${formatDuration(now.getTime() - Date.parse(beat.ts))} ago` : 'none yet'}`);
  }

  const by: Record<string, number> = {};
  for (const e of entries) by[e.status] = (by[e.status] ?? 0) + 1;
  out.push('', `Batches (${entries.length}): ${STATUS_ORDER.filter((s) => by[s]).map((s) => `${s} ${by[s]}`).join('  ') || 'none'}`);
  out.push(`${pad('BATCH', 30)} ${pad('STATUS', 13)} ${pad('REASON', 16)} ${pad('TRY', 3)} ${pad('MODEL', 20)} PR`);
  const rank = (s: string): number => STATUS_ORDER.indexOf(s);
  for (const e of [...entries].sort((a, b) => rank(a.status) - rank(b.status) || a.batchId.localeCompare(b.batchId))) {
    const marker = e.batchId === shift?.currentBatch ? '>' : ' ';
    out.push(`${marker}${pad(e.batchId, 29)} ${pad(e.status, 13)} ${pad(e.reason ?? '', 16)} ${pad(String(e.attempts), 3)} ${pad(e.model ?? '', 20)} ${e.prNumber !== undefined ? `#${e.prNumber}` : ''}`);
  }

  const c = countEvents(log);
  out.push('', 'Calls and events');
  out.push(`  Fixer (Tirion): ${c.fixerCalls} calls, ${c.fixerFailed} not successful, ${c.limits} limits, ${c.fallbacks} fallbacks`);
  out.push(`  Groq agents:    ${c.groqCalls} calls, ${c.groqRefused} refused`);
  out.push(`  Crashes:        ${c.chaosKills} chaos kills, ${c.resumes} resumes, ${c.errors} errors`);

  out.push('', 'Recent events');
  const recent = log.filter((l) => !IGNORED_EVENTS.has(l.event)).slice(-10);
  if (recent.length === 0) out.push('  (none)');
  for (const l of recent) out.push(`  ${l.ts.slice(11, 19)} ${pad(l.event, 18)} ${l.batch ?? ''}${l.step ? ` / ${l.step}` : ''}`);
  return out.join('\n');
}

/** Reads the files; a missing or half-written file shows as empty. */
export function loadDashboardInput(now: Date = new Date()): DashboardInput {
  let shift: ShiftState | undefined;
  try {
    shift = fs.existsSync(paths.shift) ? (JSON.parse(fs.readFileSync(paths.shift, 'utf8')) as ShiftState) : undefined;
  } catch {
    shift = undefined;
  }
  let entries: LedgerEntry[] = [];
  try {
    entries = Object.values(readLedger(paths.ledger).batches);
  } catch {
    entries = [];
  }
  let log: LogLine[] = [];
  if (shift) {
    try {
      const file = path.join(runDateFolder(new Date(shift.startedAt), paths.runs), 'log.jsonl');
      log = readLog(file).filter((l) => l.runId === shift.runId);
    } catch {
      log = [];
    }
  }
  return { shift, entries, log, now };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { once: { type: 'boolean', default: false }, 'interval-ms': { type: 'string', default: '2000' } } });
  const interval = Math.max(500, Number(values['interval-ms']) || 2000);
  const draw = (): void => {
    const text = renderDashboard(loadDashboardInput());
    process.stdout.write(values.once ? `${text}\n` : `\x1b[2J\x1b[H${text}\n\n(refreshes every ${interval / 1000}s, Ctrl+C to quit)\n`);
  };
  draw();
  if (values.once) return;
  setInterval(draw, interval);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : err);
    process.exitCode = 1;
  });
}
