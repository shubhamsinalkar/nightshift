import { agent, createOmega, createProviderFromModel } from '@future-agi/omega-core';
import { models } from '../config.ts';
import type { Logger } from '../log.ts';
import { fallbackProse, type ReportData, type ReportProse } from '../report.ts';
import { logCalls, type ScoutAsk } from './scout.ts';

export const REPORTER_INSTRUCTIONS = [
  'You are Reporter. You write short prose for the morning report of an overnight run that fixed SonarQube issues.',
  'You get the facts as JSON. Use only those facts and copy no numbers other than the ones given.',
  'Never claim a fix is correct beyond what the facts say. Write plain, honest sentences of at most 3 sentences each.',
  'Answer with JSON only: {"summary": the headline, "incidents": about crashes, restarts, limits and fallbacks,',
  '"decisions": what the human must decide in the morning}.',
].join(' ');

export const proseSchema: Record<string, unknown> = {
  type: 'object',
  properties: { summary: { type: 'string' }, incidents: { type: 'string' }, decisions: { type: 'string' } },
  required: ['summary', 'incidents', 'decisions'],
  additionalProperties: false,
};

/** The facts the Reporter sees: counts and short lists, so the call stays small. */
export function buildReportPrompt(data: ReportData): string {
  const facts = {
    hours: data.hours,
    counts: data.counts,
    keptRules: [...new Set(data.kept.map((k) => k.rule))],
    rejectedReasons: data.rejected.map((r) => r.reason),
    wontFixSuggestions: data.wontFix.length,
    incidentKinds: data.incidents.reduce<Record<string, number>>((n, i) => ({ ...n, [i.kind]: (n[i.kind] ?? 0) + 1 }), {}),
    fixerCalls: data.usage.reduce((n, u) => n + u.calls, 0),
  };
  return `Facts:\n${JSON.stringify(facts)}`;
}

/** Reads the Reporter's answer; throws unless all three parts are non-empty text. */
export function parseProse(value: unknown): ReportProse {
  const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const part = (key: keyof ReportProse): string => {
    const s = v[key];
    if (typeof s !== 'string' || !s.trim()) throw new Error(`Reporter answer has no "${key}"`);
    return s.replace(/\s+/g, ' ').trim().slice(0, 600);
  };
  return { summary: part('summary'), incidents: part('incidents'), decisions: part('decisions') };
}

/** The Reporter as an Omega agent on Groq, with `tools: []`. */
export function createGroqReporter(opts: { apiKey: string; model?: string; timeoutMs?: number }): ScoutAsk {
  const provider = createProviderFromModel(opts.model ?? models.agents, { apiKey: opts.apiKey, timeoutMs: opts.timeoutMs ?? 60_000 });
  const reporter = agent({
    id: 'reporter',
    name: 'Reporter',
    instructions: REPORTER_INSTRUCTIONS,
    model: provider.id,
    tools: [],
    temperature: 0.2,
    reasoningEffort: 'low',
  });
  const app = createOmega({ providers: [provider], agents: [reporter] });
  return async (prompt, schema) => {
    const result = await app.runJson('reporter', prompt, { output: schema as never, maxRepairs: 0 });
    return result.value;
  };
}

/** The Reporter's prose, or plain sentences from the numbers when it is missing or fails. */
export async function writeProse(
  data: ReportData,
  ask: ScoutAsk | undefined,
  logger: Pick<Logger, 'log' | 'warn'>,
): Promise<{ prose: ReportProse; source: 'reporter' | 'fallback' }> {
  if (!ask) return { prose: fallbackProse(data), source: 'fallback' };
  try {
    const answer = await logCalls(ask, logger, { step: 'report' }, models.agents, 'reporter')(buildReportPrompt(data), proseSchema);
    return { prose: parseProse(answer), source: 'reporter' };
  } catch (err) {
    logger.warn('reporter.fallback', { step: 'report', data: { message: (err instanceof Error ? err.message : String(err)).slice(0, 300) } });
    return { prose: fallbackProse(data), source: 'fallback' };
  }
}
