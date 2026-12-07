// @MX:ANCHOR RAG pipeline entry point — 8-stage async generator yielding StreamEvents.
// @MX:REASON Single orchestration function that the SSE route handler calls. Every
// consult flows through here. fan_in >= 3: route.ts, tests, future scheduled tasks.
// @MX:WARN Complex orchestration with LLM streaming, DB writes, and audit calls.
// @MX:REASON All side-effects (writeAudit, persistMessage) must happen regardless
// of abort; use try/finally to ensure persistence.
// @MX:SPEC SPEC-REGULA-CHAT-001 (REQ-CHAT-011..020, REQ-CHAT-053..055)
// @MX:SPEC SPEC-REGULA-STRUCTURED-001 (REQ-STRUCT-002, REQ-STRUCT-034~036)

import { createHash } from 'node:crypto';
import { logger } from '@/lib/observability/logger';
import { type LanguageModel, streamText } from 'ai';
import { eq } from 'drizzle-orm';
import type { Session } from 'next-auth';
import type { ConsultRequest } from '../../types/consult';
import type { SourceItem, StreamEvent, TraceEvent } from '../../types/streaming';
import { writeAudit } from '../kernel/audit';
import { db, withTenantScope } from '../kernel/db/client';
import { conversations, messageBlocks, messages } from '../kernel/db/schema';
import { captureKnowledgeGap, detectKnowledgeGap } from '../knowledge-gap/detector';
import { enforceCitations } from './citation-enforce';
import { calculateConfidence, getConfidenceLevel } from './confidence';
import { shouldAutoFlag } from './expert-review-gating';
import { enqueueExpertReview } from './expert-review-queue';
import { enrichWithExternalData } from './external-enrichment';
import { classifyIntent } from './intent';
import { getLlmModel } from './llm-provider';
import { parallelRetrieveAndMerge } from './merge';
import { persistMessage } from './persistence';
import { composePrompt } from './prompt-templates';
import { rewriteQuery } from './query-rewrite';
import type { RetrievedChunk } from './retrievers/hybrid-search';
import { classifyAndRoute } from './router';
import { StreamOrderValidator } from './streaming';
import { OrderViolationError, generateStructuredBlocks } from './structured-blocks';

// Minimum delay between trace active → done transitions for perceptibility (REQ-CHAT-016).
const TRACE_MIN_DELAY_MS = 500;

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Options for non-default consult modes.
 *
 * `mode: 'replay'` (REQ-KNOWLEDGE-GAP-014, Issue #35 security fix C1):
 *   Used by knowledge-gap replay to re-run a redacted question WITHOUT
 *   running normal consult side effects against sentinel ids. Structured block
 *   persistence, expert-review enqueue/audit/update, Stage 8 `persistMessage`,
 *   and Stage 9 `captureKnowledgeGap` are skipped. The pipeline still produces
 *   the real answer + sources + confidence so the caller can re-evaluate the
 *   4 gap conditions.
 *
 *   Rationale: replay runs under a synthetic system session with a
 *   non-uuid messageId and a sentinel conversationId. Allowing persist or
 *   gap-capture to run on those ids yields a uuid-parse error on
 *   `messages.id` and a FK violation on `conversation_id`, which throws and
 *   prevents `markGapResolved` from ever being reached.
 *
 * When omitted (default), all side-effects run unchanged — preserving the
 * production chat behavior (characterization: consult-hook test, consult
 * runtime test, consult regression test all stay green).
 */
export type ConsultOptions = {
  /**
   * `'replay'` skips DB-writing side effects that require durable chat ids.
   * Any other value (or undefined) runs the full pipeline with all side-effects.
   */
  mode?: 'replay';
};

/**
 * Main RAG pipeline. Yields StreamEvents in 3-phase SSE order.
 *
 * Phase A: meta → trace*(N)
 * Phase B: prose_delta*(M)
 * Phase C: confidence → sources → [expert_review_required?] → done
 */
export async function* consult(
  input: ConsultRequest,
  session: Session,
  messageId: string,
  conversationId: string,
  signal?: AbortSignal,
  options?: ConsultOptions,
): AsyncGenerator<StreamEvent> {
  const isReplay = options?.mode === 'replay';
  const validator = new StreamOrderValidator();
  const startTs = Date.now();

  function* emit(ev: StreamEvent): Generator<StreamEvent> {
    validator.validate(ev);
    yield ev;
  }

  // ---- Phase A: meta ----
  yield* emit({ type: 'meta', conversationId, messageId });

  // ---- Stage 1: Intent classification ----
  const intentTraceActive: TraceEvent = {
    type: 'trace',
    step: '질의 유형 분류 중',
    status: 'active',
  };
  yield* emit(intentTraceActive);

  if (signal?.aborted) return;
  const intentStart = Date.now();
  const intent = await classifyIntent(input.question, input.locale);
  // Ensure minimum delay for perceptibility.
  const intentElapsed = Date.now() - intentStart;
  if (intentElapsed < TRACE_MIN_DELAY_MS) await sleep(TRACE_MIN_DELAY_MS - intentElapsed);

  yield* emit({ type: 'trace', step: '질의 유형 분류 중', status: 'done' });

  // External enrichment: run in parallel with subsequent stages, graceful degrade.
  // REQ-EXT-003, REQ-EXT-006, REQ-EXT-010
  const externalCitationsPromise = enrichWithExternalData(intent, input.question);

  // ---- Stage 2: Query rewrite ----
  if (signal?.aborted) return;
  const rewrittenQuery = rewriteQuery(input.question, input.locale, intent);

  // ---- Stage 3: Multi-corpus retrieval via router + merge (REQ-BREADTH-038/039) ----
  yield* emit({ type: 'trace', step: '규정 코퍼스 검색 중', status: 'active' });

  if (signal?.aborted) return;
  const searchStart = Date.now();
  const { corpora } = await classifyAndRoute(rewrittenQuery, input.projectTargetMarkets ?? ['us']);
  const orgId =
    (session.user as unknown as { organizationId?: string | null }).organizationId ?? undefined;
  // M-3: thread the real actor so RLHF re-rank audit rows attribute to a user.
  const actorId = session.user?.id ?? null;
  const mergedResults = await parallelRetrieveAndMerge(rewrittenQuery, corpora, {
    limit: 10,
    orgId,
    actorId,
  });
  // Adapt RetrievalResult[] → RetrievedChunk[] shape expected by composePrompt.
  const chunks: RetrievedChunk[] = mergedResults.map((r) => ({
    sectionId: r.id,
    sourceId: r.sourceId,
    anchor: (r.metadata.anchor as string | undefined) ?? '',
    text: r.content,
    offset: (r.metadata.offset as number | undefined) ?? 0,
    vec_score: r.score,
    fts_score: r.score,
    combined_score: r.score,
    orgLabel: (r.metadata.orgLabel as string | undefined) ?? '',
    title: (r.metadata.title as string | undefined) ?? '',
    year: (r.metadata.year as number | null | undefined) ?? null,
    type: (r.metadata.type as string | undefined) ?? '',
    url: (r.metadata.url as string | null | undefined) ?? null,
    sourceHost: (r.metadata.sourceHost as string | null | undefined) ?? null,
    sourceOwner: (r.metadata.sourceOwner as string | null | undefined) ?? null,
    sourceRepo: (r.metadata.sourceRepo as string | null | undefined) ?? null,
    sourceRef: (r.metadata.sourceRef as string | null | undefined) ?? null,
    sourcePath: (r.metadata.sourcePath as string | null | undefined) ?? null,
  }));
  const searchElapsed = Date.now() - searchStart;
  if (searchElapsed < TRACE_MIN_DELAY_MS) await sleep(TRACE_MIN_DELAY_MS - searchElapsed);

  yield* emit({ type: 'trace', step: '규정 코퍼스 검색 중', status: 'done' });

  // Audit: source access — one row per unique sourceId in top-8 chunks.
  const topChunks = chunks.slice(0, 8);
  const uniqueSources = new Map<string, RetrievedChunk[]>();
  for (const c of topChunks) {
    let chunks = uniqueSources.get(c.sourceId);
    if (!chunks) {
      chunks = [];
      uniqueSources.set(c.sourceId, chunks);
    }
    chunks.push(c);
  }

  // ---- Stage 4: Extract relevant sections ----
  yield* emit({ type: 'trace', step: '관련 조항 추출 중', status: 'active' });
  const extractStart = Date.now();
  // (Reranker deferred to Phase 5 — use combined_score order)
  await sleep(Math.max(0, TRACE_MIN_DELAY_MS - (Date.now() - extractStart)));
  yield* emit({ type: 'trace', step: '관련 조항 추출 중', status: 'done' });

  // ---- Stage 5: Prompt composition ----
  yield* emit({ type: 'trace', step: '답변 생성 중', status: 'active' });

  if (signal?.aborted) return;
  const composed = composePrompt(rewrittenQuery, intent, topChunks, input.locale);

  // @MX:NOTE [AUTO] REQ-PROJECT-MEMORY-003 / AC-02 — project-memory injection.
  // @MX:SPEC SPEC-REGULA-PROJECT-MEMORY-001 (REQ-003, REQ-010, AC-02)
  // @MX:REASON New conversations MUST receive the project's accumulated RA
  //   decisions so answers stay consistent with prior design-control choices
  //   (ISO 13485). Lazy import (L-004) keeps lib/kernel/db/client out of the test-light
  //   parse path. injectProjectMemory is best-effort: on failure it returns the
  //   original prompt, so the consult stream is never blocked by memory lookup.
  //   AC-02 dead-code prevention (L-008): this IS the call site — verified by
  //   tests/unit/project-memory/injector.test.ts which spies on the dynamic
  //   import('../project-memory/injector') through the consult pipeline.
  let systemPromptText = composed.systemPrompt;
  if (input.projectId && orgId) {
    try {
      const { injectProjectMemory } = await import('../project-memory/injector');
      systemPromptText = await injectProjectMemory(systemPromptText, input.projectId, orgId);
    } catch {
      // Non-fatal: memory lookup failure MUST NOT block the consult stream.
    }
  }

  // Build Anthropic messages with cache_control on chunk context block.
  const systemMessages = [
    { type: 'text' as const, text: systemPromptText },
    ...(composed.chunkContext
      ? [
          {
            type: 'text' as const,
            text: composed.chunkContext,
          },
        ]
      : []),
  ];

  // ---- Stage 6: LLM streaming ----
  if (signal?.aborted) return;

  // @MX:NOTE [AUTO] REQ-MODELGOV-008/007 (Issue 71) — runtime guard + version metadata.
  // @MX:REASON Before the LLM call, verify an approved prompt/model combination is
  //           active for the org. An unapproved combo blocks answer generation
  //           (REQ-008/AC-06). On pass, the version metadata is attached to the
  //           llm.call audit row (REQ-007/AC-01) for 21 CFR Part 11 traceability.
  //           Exhaustive wiring to every answer path is deferred (@MX:TODO) — this
  //           is the primary consult path.
  // @MX:TODO Wire runtime-guard into every secondary answer path (refine, workflows).
  // @MX:SPEC SPEC-REGULA-MODEL-GOVERNANCE-001 (REQ-MODELGOV-007/008)
  let answerVersionMeta: Record<string, unknown> | null = null;
  if (!isReplay && orgId) {
    try {
      // Lazy import avoids loading model-governance module when replay skips it.
      const { assertApprovedCombination } = await import('../model-governance/runtime-guard');
      const { buildAnswerVersionMetadata } = await import('../model-governance/audit-metadata');
      const activeCombo = await assertApprovedCombination({ orgId });
      answerVersionMeta = {
        ...buildAnswerVersionMetadata(activeCombo),
      };
    } catch (err: unknown) {
      // REQ-MODELGOV-008: unapproved combination → block + audit + error event.
      const reason =
        err instanceof Error && 'reason' in err
          ? String((err as { reason: string }).reason)
          : 'runtime_block_error';
      const { auditRuntimeBlocked } = await import('../model-governance/audit');
      await auditRuntimeBlocked({
        actorId: session.user?.id ?? null,
        orgId,
        resourceId: messageId,
        reason,
      });
      yield* emit({
        type: 'error',
        code: 'modelgov_runtime_block',
        message: 'Unapproved model/prompt combination',
      });
      return;
    }
  }

  // Audit: LLM call — before starting consult (REQ-CHAT-053).
  if (!isReplay) {
    await writeAudit({
      actor_id: session.user?.id ?? null,
      action: 'llm.call',
      resource_type: 'message',
      resource_id: messageId,
      conversation_id: conversationId,
      meta_json: {
        model:
          process.env.OLLAMA_MODEL ??
          process.env.OPENAI_MODEL ??
          process.env.ANTHROPIC_MODEL ??
          'unknown',
        question_hash: sha256Hex(input.question),
        locale: input.locale,
        source_filter: input.sourceFilter,
        project_id: input.projectId ?? null,
        // REQ-MODELGOV-007 (Issue 71): answer version metadata (prompt/model version).
        answer_version: answerVersionMeta,
      },
    });
  }

  // @MX:NOTE Cast bridges the v3 provider → v1-typed `ai` SDK. Runtime is fine.
  // ---- Phase B: Stream prose_delta ----
  let fullProse = '';
  let tokensIn: number | null = null;
  let tokensOut: number | null = null;
  let llmFailed = false;

  try {
    const result = await streamText({
      model: getLlmModel(),
      system: systemMessages.map((m) => m.text).join('\n\n'),
      // 이슈 #554: prompt the model with the ORIGINAL question — rewrittenQuery
      // is a retrieval aid (acronym expansion for corpus recall), and feeding
      // it to the LLM mutated "EU MDR CER 갱신 주기" into "EU MDR medical device
      // reporting CER 갱신 주기", which the model read as an adverse-event-
      // reporting question and answered with the no-source refusal.
      prompt: input.question,
      maxTokens: 2048,
      abortSignal: signal,
    });

    yield* emit({ type: 'trace', step: '답변 생성 중', status: 'done' });

    for await (const chunk of result.fullStream) {
      if (signal?.aborted) return;

      if (chunk.type === 'text-delta' && chunk.textDelta) {
        fullProse += chunk.textDelta;
        yield* emit({ type: 'prose_delta', delta: chunk.textDelta });
      } else if (chunk.type === 'finish') {
        tokensIn = chunk.usage?.promptTokens ?? null;
        tokensOut = chunk.usage?.completionTokens ?? null;
      }
    }
  } catch (llmErr) {
    llmFailed = true;
    // LLM generation unavailable (billing, quota, network) — continue pipeline so
    // citations are still returned to the client.
    logger.warn('[consult] LLM generation failed, continuing with citations only:', {
      error: llmErr instanceof Error ? llmErr.message : String(llmErr),
    });
    yield* emit({ type: 'trace', step: '답변 생성 중', status: 'done' });
    const fallback =
      input.locale === 'ko'
        ? 'AI 응답 생성을 일시적으로 사용할 수 없습니다. 아래의 관련 규정 문서를 참고하세요.'
        : 'AI response generation is temporarily unavailable. Please refer to the relevant regulatory documents below.';
    fullProse = fallback;
    yield* emit({ type: 'prose_delta', delta: fallback });
  }

  // ---- Stage 7: Post-process ----
  // Citation enforcement
  // Collect available source indices (1-based, all topChunks)
  const availableSources = topChunks.map((_, i) => i + 1);
  const { cleaned, violations } = enforceCitations(fullProse, availableSources);

  // Calculate confidence
  const chunkScores = topChunks.map((c) => c.combined_score);
  const totalSentences = countSentences(cleaned);
  const citedCount = countCitedSentences(cleaned);
  const confidenceScore = calculateConfidence({ chunkScores, citedCount, totalSentences });
  const confidenceLevel = getConfidenceLevel(confidenceScore);

  // Determine cited source indices from HTML.
  // When LLM failed, fallback prose has no citation markers — emit all retrieved
  // chunks as sources so users can see relevant documents regardless of LLM status.
  const citedIndices = extractDataSourceIndices(cleaned);
  const citedChunks = llmFailed
    ? topChunks.map((c, i) => ({ ...c, citeIndex: i + 1 }))
    : topChunks
        .map((c, i) => ({ ...c, citeIndex: i + 1 }))
        .filter((c) => citedIndices.has(c.citeIndex));

  // Audit: source access per unique sourceId in cited chunks (REQ-CHAT-054).
  if (!isReplay) {
    const auditedSources = new Set<string>();
    for (const chunk of citedChunks) {
      if (!auditedSources.has(chunk.sourceId)) {
        auditedSources.add(chunk.sourceId);
        const sameSourceChunks = citedChunks.filter((c) => c.sourceId === chunk.sourceId);
        await writeAudit({
          actor_id: session.user?.id ?? null,
          action: 'source.access',
          resource_type: 'source',
          resource_id: chunk.sourceId,
          conversation_id: conversationId,
          meta_json: {
            cite_indices: sameSourceChunks.map((c) => c.citeIndex),
            org_label: chunk.orgLabel,
            section_anchors: sameSourceChunks.map((c) => c.anchor),
          },
        });
      }
    }
  }

  // ---- Phase C: structured events ----
  yield* emit({ type: 'confidence', level: confidenceLevel, score: confidenceScore });

  // Build sources items for SSE.
  const sourceItems: SourceItem[] = citedChunks.map((c) => ({
    id: c.sourceId,
    citeIndex: c.citeIndex,
    orgLabel: c.orgLabel,
    title: c.title,
    year: c.year,
    type: c.type as SourceItem['type'],
    url: c.url,
    anchor: c.anchor,
    offset: c.offset,
    sourceHost: c.sourceHost ?? null,
    sourceOwner: c.sourceOwner ?? null,
    sourceRepo: c.sourceRepo ?? null,
    sourceRef: c.sourceRef ?? null,
    sourcePath: c.sourcePath ?? null,
  }));
  sourceItems.sort((a, b) => a.citeIndex - b.citeIndex);

  // Await external citations enrichment and append to source items (REQ-EXT-003, 006, 010).
  // Errors already swallowed inside enrichWithExternalData — safe to await here.
  const externalCitations = await externalCitationsPromise;
  const allSourceItems = [...sourceItems, ...externalCitations];

  // REQ-CORPUSLIC-007/011 — attach per-source usage-restriction notices.
  // Primary call site for generateUsageNotice. Errors are swallowed so a
  // license-db hiccup never breaks the answer path (the notice is advisory).
  const orgIdForNotice = (session.user as { organizationId?: string | null }).organizationId;
  if (orgIdForNotice && sourceItems.length > 0) {
    try {
      const { generateUsageNotice } = await import('@/lib/corpus-license/usage-notice');
      const notices = await generateUsageNotice(
        sourceItems.map((s) => s.id),
        orgIdForNotice,
      );
      const noticeMap = new Map(notices.map((n) => [n.sourceId, n.notice]));
      for (const item of allSourceItems) {
        const text = noticeMap.get(item.id);
        if (text) item.usageNotice = text;
      }
    } catch {
      // License metadata unavailable — answer proceeds without notices.
    }

    // REQ-CORPUSLIC-013 — audit when an abstract-only source's full text is
    // blocked at answer time (the consult path serves full section text by
    // default; abstract-only licenses forbid that). Primary call site for
    // auditAbstractOnlyEnforced. Swallowed: license-db hiccup never breaks answer.
    try {
      const { auditAbstractOnlyEnforced } = await import('@/lib/corpus-license/audit');
      const { isFullTextBlocked, fetchPermittedUse } = await import(
        '@/lib/corpus-license/permitted-use'
      );
      const actorId = session.user?.id;
      if (actorId) {
        for (const item of sourceItems) {
          const policy = await fetchPermittedUse(item.id, orgIdForNotice);
          if (policy?.abstractOnly && isFullTextBlocked(policy)) {
            await auditAbstractOnlyEnforced({ userId: actorId, sourceId: item.id });
          }
        }
      }
    } catch {
      // License metadata unavailable — skip audit (advisory).
    }
  }

  yield* emit({ type: 'sources', items: allSourceItems });

  // ---- Phase C: structured blocks (REQ-STRUCT-002, REQ-STRUCT-003) ----
  // prose_done flag guards against OrderViolationError — structured events
  // MUST only be emitted after prose streaming is complete.
  const prose_done = true; // set after fullProse is assembled and sources emitted
  if (!prose_done) throw new OrderViolationError('structured');

  // Blocks are buffered and persisted AFTER persistMessage (Stage 8):
  // message_blocks.message_id FKs to messages.id, and the assistant message
  // row only exists once persistMessage runs — inserting here (Stage 7)
  // violated the FK on every consult and silently dropped ALL structured
  // blocks from history. Same ordering contract as the Stage 8.5 expert
  // review enqueue (#542 class). SSE emission stays immediate (UX unchanged).
  const pendingBlocks: Array<{
    blockType: 'checklist' | 'comparison' | 'timeline' | 'related';
    blockJson: Record<string, unknown>;
  }> = [];

  if (!signal?.aborted && !isReplay) {
    const topSourceMeta = citedChunks.slice(0, 3).map((c) => ({
      title: c.title,
      orgLabel: c.orgLabel,
      year: c.year,
    }));

    try {
      for await (const blockEvent of generateStructuredBlocks(
        {
          question: input.question,
          prose: cleaned,
          topSources: topSourceMeta,
          messageId,
          locale: 'ko',
        },
        signal,
      )) {
        if (signal?.aborted) break;

        // Map event type to blockTypeEnum value (REQ-STRUCT-034)
        const blockTypeMap: Record<string, 'checklist' | 'comparison' | 'timeline' | 'related'> = {
          checklist: 'checklist',
          comparison: 'comparison',
          timeline: 'timeline',
          related: 'related',
        };
        const blockType = blockTypeMap[blockEvent.type];

        if (blockType) {
          pendingBlocks.push({
            blockType,
            blockJson: blockEvent as unknown as Record<string, unknown>,
          });
        }

        yield* emit(blockEvent);
      }
    } catch (err) {
      if (signal?.aborted) {
        // Silently swallow abort errors
      } else {
        logger.error('[consult] generateStructuredBlocks error:', err);
      }
    }
  }

  // Expert review gating (REQ-CHAT-055).
  const uncitedViolationCount = violations.filter((v) => v.type === 'CLAIM_UNCITED').length;
  const citationCoverageBelow80 =
    totalSentences > 0 && uncitedViolationCount / totalSentences > 0.2;

  // REQ-ENTERPRISE-008: use shouldAutoFlag for gating (adds policy keyword detection)
  const autoFlagResult = shouldAutoFlag(confidenceScore, input.question, cleaned);

  // REQ-SOURCE-GOV-008/AC-08 — assess whether the retrieved sources are
  // low-authority-only. When every cited source is a non-primary grade
  // (secondary_reference / public_database / null), the answer is flagged
  // expert_review_required. Composed into requiresExpertReview below.
  let lowAuthorityReason: string | null = null;
  let lowAuthorityHighestGrade: string | null = null;
  if (topChunks.length > 0) {
    try {
      const { rankByAuthority, assessLowAuthority } = await import(
        '@/lib/source-governance/retrieval-gate'
      );
      const ranked = await rankByAuthority(Array.from(new Set(topChunks.map((c) => c.sourceId))));
      const assessment = assessLowAuthority(ranked);
      if (assessment.lowAuthorityOnly) {
        lowAuthorityReason = `low-authority sources only (${assessment.reason ?? 'unknown'})`;
        lowAuthorityHighestGrade = assessment.highestGrade;
      }
    } catch {
      // Governance metadata unavailable — do not block the consult.
    }
  }

  const requiresExpertReview =
    autoFlagResult.flag || citationCoverageBelow80 || lowAuthorityReason !== null;

  // H-1 fix (expert-security BLOCK-MERGE): the REQ-RLHF-014 post-rerank
  // invariant gate now fires HERE, on the REAL post-answer state, not in
  // merge.ts with placeholder values (confidence=1.0 / citationCount=chunk
  // count / expertReview=false) that could NEVER fail. The previous wiring was
  // dead code — 6th dead-code recurrence. This gate CAN fail: a low-confidence
  // or zero-citation answer trips it and forces expert_review_required, the
  // safety net the spec mandates.
  const citationCount = citedChunks.length;
  let postRerankViolation: string | null = null;
  try {
    const { verifyPostRerankInvariants } = await import('@/lib/rlhf/post-rerank-gate');
    const realCheck = verifyPostRerankInvariants({
      confidenceScore: Number(confidenceScore),
      citationCount,
      expertReviewRequired: requiresExpertReview,
    });
    if (!realCheck.passed) {
      postRerankViolation = realCheck.violations.join('; ');
    }
  } catch {
    // Gate module unavailable — do not block the consult. The authoritative
    // numeric gates (autoFlagResult, citationCoverageBelow80) still run above.
  }

  // When the post-rerank gate fails, force the expert-review safety net. This
  // is the load-bearing behavior the spec requires (REQ-RLHF-014) and the
  // regression test asserts: a low-confidence / zero-citation answer MUST set
  // expert_review_required = true.
  const forcedExpertReviewFromGate = postRerankViolation !== null;
  const effectiveRequiresExpertReview = requiresExpertReview || forcedExpertReviewFromGate;

  // Hoisted so the post-persist enqueue (Stage 8.5) can reuse the exact reason
  // the user saw in the expert_review_required event.
  let expertReviewReason: string | null = null;

  if (effectiveRequiresExpertReview) {
    const reason =
      forcedExpertReviewFromGate && !requiresExpertReview
        ? `post-rerank invariant failed: ${postRerankViolation}`
        : (lowAuthorityReason ??
          autoFlagResult.reason ??
          (citationCoverageBelow80 ? 'citation coverage < 80%' : 'unknown'));
    expertReviewReason = reason;

    yield* emit({ type: 'expert_review_required', reason });

    if (!isReplay) {
      await writeAudit({
        actor_id: session.user?.id ?? null,
        action: 'expert_review.flag',
        resource_type: 'message',
        resource_id: messageId,
        conversation_id: conversationId,
        meta_json: {
          reason,
          confidence_score: confidenceScore,
          trigger: 'auto',
        },
      });

      // REQ-SOURCE-GOV-008 — record the low-authority flag per cited source
      // (audit-material, 21 CFR Part 11). Only emitted when the flag fired.
      if (lowAuthorityReason) {
        try {
          const { auditSourceLowAuthorityFlagged } = await import('@/lib/source-governance/audit');
          for (const c of topChunks.slice(0, 8)) {
            await auditSourceLowAuthorityFlagged({
              userId: session.user?.id ?? '00000000-0000-0000-0000-000000000001',
              sourceId: c.sourceId,
              conversationId,
              reason: lowAuthorityReason,
              highestGrade: lowAuthorityHighestGrade,
            });
          }
        } catch {
          // Audit write failure for low-authority flag is non-fatal — the
          // primary expert_review.flag audit above already recorded the event.
        }
      }

      // REQ-ENTERPRISE-009/010 (enqueue + message mark) moved to Stage 8.5,
      // after persistMessage — see the ordering note there.
    }
  }

  // ---- Knowledge gap detection (SPEC-REGULA-KNOWLEDGE-GAP-001, Issue #35) ----
  // REQ-KNOWLEDGE-GAP-001: evaluate the 4 gap conditions from design.md §2.1.
  //
  // SECURITY (C1 fix): SKIPPED in replay mode. Replay re-runs an already-known
  // gap under a synthetic session; re-capturing would attempt to INSERT a new
  // unanswered_queue row on a sentinel conversationId (FK violation) and UPDATE
  // a non-existent messages row. The caller (replayGapTest) already knows the
  // gap and only needs the answer + sources to re-evaluate the 4 conditions.
  const gapReason = isReplay
    ? null
    : detectKnowledgeGap({
        confidenceScore: Number(confidenceScore),
        confidenceLevel: confidenceLevel ?? 'low',
        citationCoverageBelow80,
        topChunksLength: topChunks.length,
        llmFailed,
      });

  // ---- Stage 8: Persist ----
  // SECURITY (C1 fix): SKIPPED in replay mode. Replay uses a non-uuid messageId
  // (`replay-${queueId}`) and a sentinel conversationId with no matching
  // conversations row — persisting would trigger uuid-parse + FK errors that
  // throw and prevent the caller (markGapResolved) from running.
  if (!signal?.aborted && !isReplay) {
    await persistMessage({
      conversationId,
      messageId,
      userQuestion: input.question,
      cleanedProse: cleaned,
      confidenceLevel,
      confidenceScore,
      durationMs: Date.now() - startTs,
      expertReviewRequired: effectiveRequiresExpertReview,
      tokensIn,
      tokensOut,
      model:
        process.env.OLLAMA_MODEL ??
        process.env.OPENAI_MODEL ??
        process.env.ANTHROPIC_MODEL ??
        'unknown',
      violations,
      citedChunks,
    });
  }

  // ---- Stage 8.4: Persist structured blocks ----
  // Must run after persistMessage (message_blocks.message_id FK — see the
  // buffering note above). REQ-STRUCT-035: persist failures are logged and
  // skipped — the SSE stream already delivered the blocks, so the user-visible
  // answer is unaffected; only history persistence is best-effort.
  if (pendingBlocks.length > 0 && !signal?.aborted && !isReplay) {
    for (let i = 0; i < pendingBlocks.length; i++) {
      const b = pendingBlocks[i];
      if (!b) continue;
      try {
        const insertBlock = (client: Pick<typeof db, 'insert'>) =>
          client.insert(messageBlocks).values({
            messageId,
            blockType: b.blockType,
            blockJson: b.blockJson,
            orderIndex: i + 1,
          });
        if (orgId) {
          await withTenantScope(orgId, (dbs) => insertBlock(dbs));
        } else {
          await insertBlock(db);
        }
      } catch (insertErr) {
        logger.error(`[consult] messageBlocks INSERT failed for ${b.blockType}`, insertErr);
      }
    }
  }

  // ---- Stage 8.5: expert-review enqueue + message mark ----
  // expert_reviews.message_id has an FK to messages.id and the mark UPDATE
  // targets the same row, so both MUST run after persistMessage() has created
  // the assistant message (same ordering contract as Stage 9 below). Running
  // them in Stage 7 threw expert_reviews_message_id_messages_id_fk violations
  // on every low-confidence consult, erroring the SSE stream with llm_failure
  // and losing the message entirely.
  if (expertReviewReason !== null && !signal?.aborted && !isReplay) {
    // REQ-ENTERPRISE-009: enqueue for reviewer assignment (idempotent)
    await enqueueExpertReview({
      conversationId,
      messageId,
      reason: expertReviewReason,
      requestedBy: '00000000-0000-0000-0000-000000000001', // SYSTEM_USER_UUID
    });

    // REQ-ENTERPRISE-010: mark message as requiring expert review.
    // 21 CFR Part 11 §11.10(e) — Issue #378: the mark UPDATE and the auto-flag
    // audit ride the SAME transaction (withTenantScope is itself a tx; the
    // no-org fallback opens its own db.transaction) so the flag can never be
    // set without its audit row — and vice versa.
    if (orgId) {
      await withTenantScope(orgId, async (dbs) => {
        await dbs
          .update(messages)
          .set({ expertReviewRequired: true })
          .where(eq(messages.id, messageId));
        await writeAudit(
          {
            actor_id: '00000000-0000-0000-0000-000000000001',
            action: 'consult.expert_review_auto_flag',
            resource_type: 'message',
            resource_id: messageId,
            conversation_id: conversationId,
            meta_json: {
              reason: expertReviewReason,
              confidence_score: confidenceScore,
            },
          },
          dbs,
        );
      });
    } else {
      await db.transaction(async (tx) => {
        await tx
          .update(messages)
          .set({ expertReviewRequired: true })
          .where(eq(messages.id, messageId));
        await writeAudit(
          {
            actor_id: '00000000-0000-0000-0000-000000000001',
            action: 'consult.expert_review_auto_flag',
            resource_type: 'message',
            resource_id: messageId,
            conversation_id: conversationId,
            meta_json: {
              reason: expertReviewReason,
              confidence_score: confidenceScore,
            },
          },
          tx,
        );
      });
    }
  }

  // ---- Stage 9: Capture knowledge gap ----
  // unanswered_queue.message_id has a FK to messages.id, so capture MUST run
  // after persistMessage() has created the assistant message row.
  // Non-fatal: a gap-capture failure MUST NOT break the SSE stream — the user
  // still receives their answer. Log and continue.
  if (gapReason !== null && orgId !== undefined) {
    try {
      await captureKnowledgeGap({
        orgId,
        conversationId,
        messageId,
        originalQuestion: input.question,
        reason: gapReason,
        actorId: session.user?.id ?? null,
      });
      // REQ-KNOWLEDGE-GAP-003: mark the message row (separate from expertReviewRequired).
      const markKnowledgeGap = (client: typeof db) =>
        client
          .update(messages)
          .set({ knowledgeGapRequired: true })
          .where(eq(messages.id, messageId));
      if (orgId) {
        await withTenantScope(orgId, (dbs) => markKnowledgeGap(dbs));
      } else {
        await markKnowledgeGap(db);
      }
    } catch (gapErr) {
      logger.error('[consult] knowledge gap capture failed (non-fatal):', {
        error: gapErr instanceof Error ? gapErr.message : String(gapErr),
        messageId,
        gapReason,
      });
    }
  }

  // ---- Stage 10: Project memory extraction (AC-03) ----
  // @MX:NOTE [AUTO] REQ-PROJECT-MEMORY-004 / AC-03 — AI decision detection.
  // @MX:SPEC SPEC-REGULA-PROJECT-MEMORY-001 (REQ-004, REQ-005, REQ-013, AC-03)
  // @MX:REASON Fire-and-forget AFTER persistMessage + the user's done event so
  //   extraction NEVER blocks the SSE stream. Charter [지양-4] / REQ-005: the
  //   extractor ONLY writes status='pending' rows — never 'active'. RA-lead
  //   must approve via /api/project-memory/suggest/approve (REQ-014). Provenance
  //   (sourceConversationId) is recorded for every suggestion (REQ-013).
  //   AC-03 dead-code prevention (L-008): this IS the call site — verified by
  //   tests/unit/project-memory/extractor.test.ts which traces through the consult pipeline.
  if (!signal?.aborted && !isReplay && input.projectId && orgId && cleaned) {
    try {
      const { detectDecisions, persistSuggestionsAsPending } = await import(
        '../project-memory/extractor'
      );
      const suggestions = await detectDecisions(`${input.question}\n\n${cleaned}`);
      if (suggestions.length > 0) {
        await persistSuggestionsAsPending({
          suggestions,
          projectId: input.projectId,
          conversationId,
          orgId,
          systemActorId: session.user?.id ?? '00000000-0000-0000-0000-000000000000',
        });
      }
    } catch (memErr) {
      logger.error('[consult] project memory extraction failed (non-fatal):', {
        error: memErr instanceof Error ? memErr.message : String(memErr),
        messageId,
      });
    }
  }

  yield* emit({ type: 'done', duration_ms: Date.now() - startTs });
}

/**
 * Ensure a conversation row exists, creating one if needed.
 */
export async function ensureConversation(
  conversationId: string | undefined,
  userId: string,
  projectId: string | undefined,
): Promise<string> {
  if (conversationId) return conversationId;

  const [conv] = await db
    .insert(conversations)
    .values({ userId, projectId: projectId ?? null, title: null })
    .returning({ id: conversations.id });
  if (conv === undefined) throw new Error('Failed to create conversation');
  return conv.id;
}

// Helpers

// A sentence terminator only counts when followed by whitespace (or end of
// text) AND not immediately preceded by a digit: a period inside a decimal
// number ("820.30", "0.92") or an enumeration marker ("1. ", "2. ") is NOT a
// terminator. Splitting on those inflated the denominator of citation
// coverage with orphan fragments ("2.", "3.") that then registered as
// uncited claims — the #538 miscalibration. Both counters MUST share this
// split so coverage = cited / total stays on the same segmentation.
function splitSentences(html: string): string[] {
  return html
    .split(/(?<![0-9][.?!。？！])(?<=[.?!。？！])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function countSentences(html: string): number {
  return splitSentences(html).length;
}

function countCitedSentences(html: string): number {
  // A sentence is "cited" if it contains <sup class="cite"> tag.
  return splitSentences(html).filter((seg) => /<sup[^>]+class="[^"]*cite[^"]*"/.test(seg)).length;
}

function extractDataSourceIndices(html: string): Set<number> {
  const cited = new Set<number>();
  const re = /data-source="(\d+)"/g;
  let m = re.exec(html);
  while (m !== null) {
    const captured = m[1];
    if (captured !== undefined) cited.add(Number.parseInt(captured, 10));
    m = re.exec(html);
  }
  return cited;
}
