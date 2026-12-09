#!/usr/bin/env tsx

/**
 * Issue #554 profiling harness — per-stage timing of the consult pipeline.
 *
 * Read-only: runs intent classification, router, each retriever individually,
 * and the merged retrieval, timing each. No DB writes, no persistence.
 *
 * Usage:
 *   set -a; source .env.local; set +a; pnpm tsx scripts/profile-consult-stages.ts "EU MDR CER 갱신 주기"
 */

import { classifyIntent } from '../lib/ai/intent';
import { parallelRetrieveAndMerge } from '../lib/ai/merge';
import { rewriteQuery } from '../lib/ai/query-rewrite';
import { EuMdrRetriever } from '../lib/ai/retrievers/eu-mdr';
import { FdaRetriever } from '../lib/ai/retrievers/fda';
import { InternalSopsRetriever } from '../lib/ai/retrievers/internal-sops';
import { LlmWikiRetriever } from '../lib/ai/retrievers/llm-wiki';
import { MfdsRetriever } from '../lib/ai/retrievers/mfds';
import { NasDocsRetriever } from '../lib/ai/retrievers/nas-docs';
import { NmpaRetriever } from '../lib/ai/retrievers/nmpa';
import { PmdaRetriever } from '../lib/ai/retrievers/pmda';
import { PromotedAnswersRetriever } from '../lib/ai/retrievers/promoted-answers';
import { classifyAndRoute } from '../lib/ai/router';

const RETRIEVER_FACTORIES: Record<
  string,
  () => {
    retrieve: (
      q: string,
      o?: { limit?: number; orgId?: string; actorId?: string | null },
    ) => Promise<unknown[]>;
  }
> = {
  fda: () => new FdaRetriever(),
  'eu-mdr': () => new EuMdrRetriever(),
  mfds: () => new MfdsRetriever(),
  nmpa: () => new NmpaRetriever(),
  pmda: () => new PmdaRetriever(),
  'internal-sops': () => new InternalSopsRetriever(),
  'nas-docs': () => new NasDocsRetriever(),
  'llm-wiki': () => new LlmWikiRetriever(),
  org_promoted: () => new PromotedAnswersRetriever(),
};

const ORG_ID = '10000000-0000-4000-8000-000000000001';
const ACTOR_ID = '10000000-0000-4000-8000-000000000101';

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    const v = await fn();
    const ms = Date.now() - t0;
    const size = Array.isArray(v) ? ` n=${v.length}` : '';
    console.log(`${String(ms).padStart(7)}ms  ${label}${size}`);
    return v;
  } catch (err) {
    const ms = Date.now() - t0;
    console.log(
      `${String(ms).padStart(7)}ms  ${label}  ERROR: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  }
}

async function main(): Promise<void> {
  const question = process.argv[2] ?? 'EU MDR CER 갱신 주기';
  console.log(`\n=== #554 stage profiling — question: "${question}" ===\n`);

  const intent = await timed('classifyIntent (fast LLM)', () => classifyIntent(question, 'ko'));
  console.log(`  → intent=${intent}`);

  const { corpora } = await timed('classifyAndRoute (fast LLM)', () =>
    classifyAndRoute(question, ['us']),
  );
  console.log(`  → corpora=${corpora.join(',')}`);

  // Per-retriever timing (each instantiated fresh, same as parallelRetrieveAndMerge does).
  console.log('\n--- per-retriever (individual) ---');
  for (const name of corpora) {
    const factory = RETRIEVER_FACTORIES[name];
    if (!factory) {
      console.log(`       -  ${name}  (no retriever registered)`);
      continue;
    }
    try {
      const r = factory();
      await timed(`${name}.retrieve`, () =>
        r.retrieve(question, { limit: 10, orgId: ORG_ID, actorId: ACTOR_ID }),
      );
    } catch {
      // timed() already logged the error — continue to the next retriever.
    }
  }

  const rewritten = rewriteQuery(question, 'ko', intent);
  console.log(`\nrewritten="${rewritten}"`);

  const merged = await timed('parallelRetrieveAndMerge (parallel, all corpora)', () =>
    parallelRetrieveAndMerge(rewritten, corpora, { limit: 10, orgId: ORG_ID, actorId: ACTOR_ID }),
  );
  console.log(
    `  → top scores: ${merged
      .slice(0, 5)
      .map((m) => `${m.sourceId.slice(0, 8)}:${m.score.toFixed(3)}`)
      .join(' ')}`,
  );

  console.log('\n=== done ===');
  process.exit(0);
}

main().catch((err) => {
  console.error('profile failed:', err);
  process.exit(1);
});
