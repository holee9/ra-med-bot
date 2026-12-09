// @MX:ANCHOR [AUTO] generateStructuredBlocks — Phase 3 follow-up LLM pipeline.
// @MX:REASON Entry point called by /api/ra/consult after prose completion.
// fan_in >= 3: route handler, tests, future scheduled tasks.
// @MX:WARN Complex async generator with multiple LLM calls and Zod parsing.
// @MX:REASON One combined selector call + parallel generators (이슈 #554);
// per-block failures log-and-skip. Abort signal must propagate to prevent
// orphaned LLM calls.
// @MX:SPEC SPEC-REGULA-STRUCTURED-001 (REQ-STRUCT-001~010)

import { generateText } from 'ai';
import type { LanguageModel } from 'ai';
import { logger } from '../../lib/observability/logger';
import type {
  ChecklistEvent,
  ComparisonEvent,
  RelatedEvent,
  TimelineEvent,
} from '../../types/streaming';
import { getLlmFastModel } from './llm-provider';
import {
  buildChecklistGenerator,
  buildComparisonGenerator,
  buildRelatedGenerator,
  buildTimelineGenerator,
} from './structured-prompts';
import {
  ChecklistBlockSchema,
  ComparisonBlockSchema,
  RelatedBlockSchema,
  TimelineBlockSchema,
} from './structured-schema';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SourceMeta {
  title: string;
  orgLabel: string;
  year: number | null;
}

export interface StructuredInput {
  question: string;
  prose: string;
  topSources: SourceMeta[];
  messageId: string;
  locale: 'ko';
}

export type BlockEvent = ChecklistEvent | ComparisonEvent | TimelineEvent | RelatedEvent;

// ---------------------------------------------------------------------------
// OrderViolationError (REQ-STRUCT-003)
// Thrown when a structured event is emitted before prose_done flag is set.
// ---------------------------------------------------------------------------
export class OrderViolationError extends Error {
  constructor(eventType: string) {
    super(`structured event emitted before prose_done: ${eventType}`);
    this.name = 'OrderViolationError';
  }
}

// ---------------------------------------------------------------------------
// Token budget constants
// ---------------------------------------------------------------------------
const MAX_INPUT_TOKENS = 4096;
const MAX_OUTPUT_TOKENS = 2048;

// ---------------------------------------------------------------------------
// Internal helper: call the fast model with a single prompt, return text.
// AbortSignal is propagated to prevent orphaned LLM calls on client disconnect.
// ---------------------------------------------------------------------------
async function callFast(
  model: LanguageModel,
  prompt: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  // Truncate prompt if it would exceed MAX_INPUT_TOKENS (rough char estimate)
  const truncatedPrompt =
    prompt.length > MAX_INPUT_TOKENS * 4 ? prompt.slice(0, MAX_INPUT_TOKENS * 4) : prompt;

  const response = await generateText({
    model,
    maxTokens: MAX_OUTPUT_TOKENS,
    abortSignal: signal,
    messages: [{ role: 'user', content: truncatedPrompt }],
  });

  return response.text ?? '';
}

// Which optional blocks the combined selector call turned on. `related` is
// always generated (REQ-STRUCT-005) so it is not part of the classification.
export interface BlockSelection {
  checklist: boolean;
  comparison: boolean;
  timeline: boolean;
}

/**
 * ONE combined classifier call deciding all three optional blocks (이슈 #554).
 * Replaces three sequential yes/no calls — on the gpt-oss fast role each of
 * those cost 10-20s, dominating the post-answer latency budget. Any parse
 * ambiguity resolves to "no block" (same safe default as the old per-block
 * `/^\s*yes\s*$/` strictness).
 */
async function classifyBlocks(
  model: LanguageModel,
  input: { question: string; prose: string },
  signal: AbortSignal | undefined,
): Promise<BlockSelection> {
  const none: BlockSelection = { checklist: false, comparison: false, timeline: false };
  const prompt = `다음 의료기기 규제 질문과 답변을 읽고, 아래 3종 중 답변에 추가하면 유용한 것을 모두 골라라.
- checklist: 실무자가 따라야 할 단계별 확인 항목 체크리스트
- comparison: 두 규제·대상·절차의 비교표
- timeline: 절차·일정·주기의 타임라인

질문: ${input.question}

답변 요약: ${input.prose.slice(0, 500)}

유용한 것이 없으면 none, 있으면 쉼표로 나열하라 (예: checklist, timeline). 다른 설명은 금지.`;
  const text = (await callFast(model, prompt, signal)).toLowerCase();
  return {
    checklist: text.includes('checklist'),
    comparison: text.includes('comparison'),
    timeline: text.includes('timeline'),
  };
}

// ---------------------------------------------------------------------------
// Internal helper: salvage a JSON payload truncated mid-generation.
// The fast model's reasoning consumes output-token budget, so block JSON is
// sometimes cut mid-array. Cut at the last complete element and close the
// still-open containers — Zod validates the salvaged shape afterwards.
// Exported for unit tests.
// ---------------------------------------------------------------------------
export function salvageTruncatedJson(text: string): unknown {
  const starts = [text.indexOf('{'), text.indexOf('[')].filter((i) => i >= 0);
  if (starts.length === 0) return null;
  const body = text.slice(Math.min(...starts));
  try {
    return JSON.parse(body);
  } catch {
    // fall through to repair
  }
  const lastComplete = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'));
  if (lastComplete < 0) return null;
  let candidate = body.slice(0, lastComplete + 1).replace(/,\s*$/, '');
  // Track open containers (string-aware) so we can append the closers.
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of candidate) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') stack.pop();
  }
  if (inString) return null; // ended inside a string literal — unsafe to salvage
  candidate += [...stack].reverse().join('');
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Internal helper: call generator and parse JSON response.
// Returns null on parse failure (REQ-STRUCT-006: skip on Zod parse error).
// ---------------------------------------------------------------------------
async function generate<T>(
  model: LanguageModel,
  prompt: string,
  schema: { safeParse: (data: unknown) => { success: boolean; data?: T } },
  signal: AbortSignal | undefined,
): Promise<T | null> {
  const raw = await callFast(model, prompt, signal);

  // Strip markdown code fences if present
  const cleaned = raw
    .replace(/^```(?:json)?\n?/m, '')
    .replace(/\n?```$/m, '')
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    parsed = salvageTruncatedJson(cleaned);
    if (parsed === null) {
      logger.error(`[structured-blocks] JSON parse error. Raw snippet: ${raw.slice(0, 500)}`);
      return null;
    }
    logger.warn('[structured-blocks] salvaged truncated block JSON');
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    logger.error(`[structured-blocks] Zod parse error. Raw snippet: ${raw.slice(0, 500)}`);
    return null;
  }

  return result.data ?? null;
}

// ---------------------------------------------------------------------------
// generateStructuredBlocks — main exported async generator (REQ-STRUCT-001)
// Yields BlockEvents in fixed order: checklist? → comparison? → timeline? → related
//
// 이슈 #554 latency restructure: previously each optional block ran its own
// yes/no classifier call, then all generators ran sequentially — up to 8
// serial fast-role LLM calls (~115s measured on gpt-oss:120b). Now ONE
// combined selector call decides the three optional blocks, and the selected
// generators (+ always-on related) run in PARALLEL; results are yielded in
// the fixed contract order. Per-block failures still log-and-skip.
// ---------------------------------------------------------------------------
export async function* generateStructuredBlocks(
  input: StructuredInput,
  signal?: AbortSignal,
): AsyncGenerator<BlockEvent> {
  if (signal?.aborted) return;

  const model = getLlmFastModel();
  const promptInput = {
    question: input.question,
    prose: input.prose,
    topSources: input.topSources.slice(0, 3),
    locale: input.locale,
  };

  // --- one combined classifier call for all three optional blocks ---
  let selection: BlockSelection = { checklist: false, comparison: false, timeline: false };
  try {
    selection = await classifyBlocks(model, promptInput, signal);
  } catch (err) {
    if (signal?.aborted) return;
    // Selector failure skips the optional blocks — `related` still generates.
    logger.error('[structured-blocks] block selector error:', err);
  }
  if (signal?.aborted) return;

  // --- generate selected blocks + related in parallel (fixed array order
  // keeps the mock-call sequence deterministic for tests) ---
  const jobs: Array<{ type: string; run: () => Promise<BlockEvent | null> }> = [];
  if (selection.checklist) {
    jobs.push({
      type: 'checklist',
      run: async () => {
        const block = await generate(
          model,
          buildChecklistGenerator(promptInput),
          ChecklistBlockSchema,
          signal,
        );
        return block ? ({ type: 'checklist', items: block.items } satisfies ChecklistEvent) : null;
      },
    });
  }
  if (selection.comparison) {
    jobs.push({
      type: 'comparison',
      run: async () => {
        const block = await generate(
          model,
          buildComparisonGenerator(promptInput),
          ComparisonBlockSchema,
          signal,
        );
        return block
          ? ({
              type: 'comparison',
              title: block.title,
              cols: block.cols,
              rows: block.rows,
            } satisfies ComparisonEvent)
          : null;
      },
    });
  }
  if (selection.timeline) {
    jobs.push({
      type: 'timeline',
      run: async () => {
        const block = await generate(
          model,
          buildTimelineGenerator(promptInput),
          TimelineBlockSchema,
          signal,
        );
        return block ? ({ type: 'timeline', items: block.items } satisfies TimelineEvent) : null;
      },
    });
  }
  // related — always generated, no classifier (REQ-STRUCT-005, REQ-STRUCT-008)
  jobs.push({
    type: 'related',
    run: async () => {
      let block = await generate(
        model,
        buildRelatedGenerator(promptInput),
        RelatedBlockSchema,
        signal,
      );
      // Retry once if fewer than 3 items (REQ-STRUCT-008)
      if (block === null && !signal?.aborted) {
        const retryPrompt = `${buildRelatedGenerator(promptInput)}\n\n반드시 3~5개를 생성하라.`;
        block = await generate(model, retryPrompt, RelatedBlockSchema, signal);
      }
      return block ? ({ type: 'related', items: block.items } satisfies RelatedEvent) : null;
    },
  });

  const settled = await Promise.all(
    jobs.map(async ({ type, run }) => {
      try {
        return await run();
      } catch (err) {
        logger.error(`[structured-blocks] ${type} error:`, err);
        return null;
      }
    }),
  );

  if (signal?.aborted) return;
  for (const ev of settled) {
    if (ev) yield ev;
  }
}
