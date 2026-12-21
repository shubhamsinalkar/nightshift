import { agent, createOmega, createProviderFromModel, OmegaStructuredOutputError } from '@future-agi/omega-core';
import { applyOrder, type Batch, fallbackOrder, issueKeys, type OrderSource } from '../batches.ts';
import { models } from '../config.ts';
import type { TriageTag, TriageVerdict } from '../ledger.ts';
import type { Logger } from '../log.ts';

/**
 * Sends one prompt to the Scout with an output JSON schema and returns the
 * parsed JSON. One call = one model request (repairs are turned off).
 */
export type ScoutAsk = (prompt: string, schema: Record<string, unknown>) => Promise<unknown>;

/**
 * Logs every call of `ask` as an `agent.call` event. `refused` means no answer
 * came back (rate limit, network, auth). An answer that does not match the
 * schema is `ok`: the model was called and replied.
 */
export function logCalls(
  ask: ScoutAsk,
  logger: Pick<Logger, 'log'>,
  fields: { batch?: string; step?: string } = {},
  model: string = models.agents,
  agentName = 'scout',
): ScoutAsk {
  const record = (result: 'ok' | 'refused'): void => {
    logger.log(result === 'ok' ? 'info' : 'warn', 'agent.call', { ...fields, data: { agent: agentName, model, result } });
  };
  return async (prompt, schema) => {
    let answer: unknown;
    try {
      answer = await ask(prompt, schema);
    } catch (err) {
      record(err instanceof OmegaStructuredOutputError ? 'ok' : 'refused');
      throw err;
    }
    record('ok');
    return answer;
  };
}

export const ORDER_INSTRUCTIONS = [
  'You are Scout. You plan overnight work that fixes SonarQube issues in a JavaScript library.',
  'Each batch is all issues of one rule in one file. An automated fixer edits the code, and a fix is',
  'kept only if every input gives exactly the same result as before.',
  'Order the batches safest first: mechanical, behavior-preserving changes (syntax modernisation,',
  'renames, redundant code) before changes that can alter results (number checks, equality, regex,',
  'control flow, type coercion). Among equally safe batches, put smaller ones first.',
  'Answer with JSON only: {"order": [every batch id exactly once]}.',
].join(' ');

const MAX_MESSAGES_PER_BATCH = 2;
const MAX_MESSAGE_CHARS = 120;

/** A compact prompt: one line per batch, so the call stays well under Groq's token limits. */
export function buildOrderPrompt(batches: readonly Batch[]): string {
  const lines = batches.map((b) => {
    const messages = [...new Set(b.issues.map((i) => i.message))]
      .slice(0, MAX_MESSAGES_PER_BATCH)
      .map((m) => (m.length > MAX_MESSAGE_CHARS ? `${m.slice(0, MAX_MESSAGE_CHARS - 1)}…` : m));
    return `- ${b.batchId} | rule ${b.ruleKey} | ${b.file} | ${b.issues.length} issues | ${messages.join(' / ')}`;
  });
  return `Batches (${batches.length}):\n${lines.join('\n')}`;
}

export function orderSchema(batches: readonly Batch[]): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      order: {
        type: 'array',
        items: { type: 'string', enum: batches.map((b) => b.batchId) },
        minItems: batches.length,
        maxItems: batches.length,
      },
    },
    required: ['order'],
    additionalProperties: false,
  };
}

/** Reads `{ order: string[] }` from the Scout's answer; throws on any other shape. */
export function parseOrderAnswer(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Scout answer is not a JSON object');
  }
  const order = (value as { order?: unknown }).order;
  if (!Array.isArray(order) || !order.every((id): id is string => typeof id === 'string')) {
    throw new Error('Scout answer has no "order" array of strings');
  }
  return order;
}

export interface OrderResult {
  batches: Batch[];
  orderedBy: OrderSource;
  fallbackReason?: string;
  /** Model requests made (counts toward Groq's daily limit). */
  calls: number;
}

/**
 * Orders batches safest first with the Scout. The Scout's answer is advice:
 * it is used only if it names every batch exactly once. Without a Scout, or
 * on any failure, the fixed order applies: fewest issues first.
 */
export async function orderBatches(batches: readonly Batch[], ask: ScoutAsk | undefined): Promise<OrderResult> {
  if (batches.length <= 1) {
    return { batches: [...batches], orderedBy: 'fallback', fallbackReason: 'nothing to order', calls: 0 };
  }
  if (!ask) {
    return { batches: fallbackOrder(batches), orderedBy: 'fallback', fallbackReason: 'no Scout (GROQ_API_KEY unset)', calls: 0 };
  }
  try {
    const answer = await ask(buildOrderPrompt(batches), orderSchema(batches));
    return { batches: applyOrder(batches, parseOrderAnswer(answer)), orderedBy: 'scout', calls: 1 };
  } catch (err) {
    const reason = `Scout failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
    return { batches: fallbackOrder(batches), orderedBy: 'fallback', fallbackReason: reason, calls: 1 };
  }
}

export const TRIAGE_INSTRUCTIONS = [
  'You are Scout. You triage SonarQube issues in a JavaScript library before an automated fixer edits it.',
  'A fix is kept only if every input gives exactly the same result as before.',
  'For each issue answer one verdict: "fix" when a behavior-preserving fix is clear,',
  '"likely_false_positive" when the code is intentional or the rule does not apply,',
  '"skip" when any fix would risk changing results. Give a one-line reason for each.',
  'Answer with JSON only: {"tags": [{"issueKey", "verdict", "reason"} for every issue exactly once]}.',
].join(' ');

const VERDICTS: readonly TriageVerdict[] = ['fix', 'likely_false_positive', 'skip'];
const MAX_TRIAGE_PROMPT_CHARS = 12_000;
const MAX_RULE_CHARS = 800;
const MAX_CODE_LINE_CHARS = 160;
const MAX_REASON_CHARS = 200;

/** Lines `line - radius` .. `line + radius` of `text` (1-based), numbered, long lines cut. */
export function codeAround(text: string, line: number | undefined, radius: number): string {
  if (line === undefined) return '(file-level issue)';
  const lines = text.split(/\r?\n/);
  const from = Math.max(1, line - radius);
  const to = Math.min(lines.length, line + radius);
  const out: string[] = [];
  for (let n = from; n <= to; n++) {
    const raw = lines[n - 1] ?? '';
    const cut = raw.length > MAX_CODE_LINE_CHARS ? `${raw.slice(0, MAX_CODE_LINE_CHARS - 1)}…` : raw;
    out.push(`${n === line ? '>' : ' '}${String(n).padStart(5)}| ${cut}`);
  }
  return out.join('\n');
}

/** Plain text from a rule's HTML description, shortened. */
export function plainRuleText(html: string): string {
  const text = html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX_RULE_CHARS ? `${text.slice(0, MAX_RULE_CHARS - 1)}…` : text;
}

export interface TriageInput {
  batch: Batch;
  /** Plain-text rule description (see plainRuleText). */
  ruleText: string;
  /** Content of the batch's file on master. */
  source: string;
}

/** One prompt per batch, with ±5 lines around each issue (±2 when that is too long). */
export function buildTriagePrompt(input: TriageInput): string {
  const build = (radius: number): string => {
    const parts = [`Rule ${input.batch.ruleKey}: ${input.ruleText}`, `File: ${input.batch.file}`, ''];
    for (const issue of input.batch.issues) {
      parts.push(`Issue ${issue.key} (line ${issue.line ?? '-'}): ${issue.message}`);
      parts.push(codeAround(input.source, issue.line, radius), '');
    }
    return parts.join('\n');
  };
  const wide = build(5);
  if (wide.length <= MAX_TRIAGE_PROMPT_CHARS) return wide;
  return build(2).slice(0, MAX_TRIAGE_PROMPT_CHARS);
}

export function triageSchema(batch: Batch): Record<string, unknown> {
  const keys = issueKeys(batch);
  return {
    type: 'object',
    properties: {
      tags: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            issueKey: { type: 'string', enum: keys },
            verdict: { type: 'string', enum: [...VERDICTS] },
            reason: { type: 'string' },
          },
          required: ['issueKey', 'verdict', 'reason'],
          additionalProperties: false,
        },
        minItems: keys.length,
        maxItems: keys.length,
      },
    },
    required: ['tags'],
    additionalProperties: false,
  };
}

/** Reads the Scout's tags; they must cover every issue of the batch exactly once. */
export function parseTriageAnswer(value: unknown, batch: Batch): TriageTag[] {
  const tags = (value as { tags?: unknown } | null)?.tags;
  if (!Array.isArray(tags)) throw new Error('Scout answer has no "tags" array');
  const keys = issueKeys(batch);
  const byKey = new Map<string, TriageTag>();
  for (const raw of tags as unknown[]) {
    const t = raw as Partial<TriageTag> | null;
    if (!t || typeof t.issueKey !== 'string' || !keys.includes(t.issueKey)) {
      throw new Error(`Scout tagged an unknown issue: ${String(t?.issueKey)}`);
    }
    if (!VERDICTS.includes(t.verdict as TriageVerdict)) throw new Error(`Bad verdict for ${t.issueKey}: ${String(t.verdict)}`);
    if (byKey.has(t.issueKey)) throw new Error(`Scout tagged ${t.issueKey} twice`);
    const reason = typeof t.reason === 'string' ? t.reason.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_CHARS) : '';
    byKey.set(t.issueKey, { issueKey: t.issueKey, verdict: t.verdict as TriageVerdict, reason });
  }
  const missing = keys.filter((k) => !byKey.has(k));
  if (missing.length > 0) throw new Error(`Scout left out ${missing.length} issue(s)`);
  return keys.map((k) => byKey.get(k)!);
}

export interface TriageResult {
  tags: TriageTag[];
  source: 'scout' | 'fallback';
  fallbackReason?: string;
  calls: number;
}

/**
 * Tags each issue of a batch. The Scout's answer is advice; without a Scout,
 * or on any failure, every issue is tagged `fix` so the differential check
 * and the tests decide.
 */
export async function triageBatch(
  input: () => Promise<TriageInput>,
  batch: Batch,
  ask: ScoutAsk | undefined,
): Promise<TriageResult> {
  const fallback = (reason: string, calls: number): TriageResult => ({
    tags: issueKeys(batch).map((issueKey) => ({ issueKey, verdict: 'fix', reason: `No Scout verdict (${reason})` })),
    source: 'fallback',
    fallbackReason: reason.slice(0, 300),
    calls,
  });
  if (!ask) return fallback('no Scout', 0);
  let prompt: string;
  try {
    prompt = buildTriagePrompt(await input());
  } catch (err) {
    return fallback(`context failed: ${err instanceof Error ? err.message : String(err)}`, 0);
  }
  try {
    const answer = await ask(prompt, triageSchema(batch));
    return { tags: parseTriageAnswer(answer, batch), source: 'scout', calls: 1 };
  } catch (err) {
    return fallback(`Scout failed: ${err instanceof Error ? err.message : String(err)}`, 1);
  }
}

export interface GroqScoutOptions {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  /** Agent instructions; ORDER_INSTRUCTIONS by default, TRIAGE_INSTRUCTIONS for triage. */
  instructions?: string;
}

/** The Scout as an Omega agent on Groq, with no tools. */
export function createGroqScout(opts: GroqScoutOptions): ScoutAsk {
  const provider = createProviderFromModel(opts.model ?? models.agents, {
    apiKey: opts.apiKey,
    timeoutMs: opts.timeoutMs ?? 60_000,
  });
  const scout = agent({
    id: 'scout',
    name: 'Scout',
    instructions: opts.instructions ?? ORDER_INSTRUCTIONS,
    model: provider.id,
    tools: [],
    temperature: 0,
    reasoningEffort: 'low',
  });
  const app = createOmega({ providers: [provider], agents: [scout] });
  return async (prompt, schema) => {
    const result = await app.runJson('scout', prompt, { output: schema as never, maxRepairs: 0 });
    return result.value;
  };
}
