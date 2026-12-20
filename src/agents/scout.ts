import { agent, createOmega, createProviderFromModel } from '@future-agi/omega-core';
import { applyOrder, type Batch, fallbackOrder, type OrderSource } from '../batches.ts';
import { models } from '../config.ts';

/**
 * Sends one prompt to the Scout with an output JSON schema and returns the
 * parsed JSON. One call = one model request (repairs are turned off).
 */
export type ScoutAsk = (prompt: string, schema: Record<string, unknown>) => Promise<unknown>;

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
    return `- ${b.batchId} | rule ${b.ruleKey} | ${b.file} | ${b.issueKeys.length} issues | ${messages.join(' / ')}`;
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

export interface GroqScoutOptions {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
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
    instructions: ORDER_INSTRUCTIONS,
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
