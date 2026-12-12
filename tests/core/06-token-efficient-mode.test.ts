// ── Token-Efficient Mode Tests — 06 任务 ──────────────────────────────
// Tests for token-efficient execution mode, A/B comparison, review cache,
// and mode auto-selection.

import { describe, it, expect } from 'vitest';
import {
  setupBenchmark, teardownBenchmark, runSchedulingBaseline, CORRECT_DAG, CONFLICT_DAG,
} from '../helpers/benchmark-fixtures.js';
import { extractCodexReviewTaskId, formatReworkCodexReviewMarker } from '../../src/adapters/codex-process-runner.js';
import { selectExecutionMode, resolveExecutionMode } from '../../src/core/execution-mode.js';
import { shouldDoTaskLevelReview } from '../../src/core/review-granularity.js';
import { ReviewResultCache, computeReviewCacheKey } from '../../src/core/review-cache.js';
import type { StructuredTaskSpec, StructuredPlan } from '../../src/types/m2-types.js';

// ══════════════════════════════════════════════════════════════
// Review policy, rejection and conflicts
// ══════════════════════════════════════════════════════════════

describe('06-MODE — Token-Efficient Core', () => {
  it('MODE-03: high-risk tasks still get per-task Codex review', { timeout: 30000 }, async () => {
    // Verify review-granularity module — high risk always triggers per-task review
    const spec: StructuredTaskSpec = {
      taskId: 'T1', stageNumber: 1, title: 'Test', goal: 'Test',
      dependencies: [], estimatedWritePaths: ['src/test.ts'],
      allowedPaths: ['src/'], forbiddenPaths: [],
      contextFiles: [], acceptanceChecks: [],
      allowedCommands: [], riskLevel: 'high',
      productDecisionsLocked: true, expectedOutputs: ['src/test.ts'],
      heavyCommandSlotsRequired: 0, timeoutSeconds: 60,
    };

    const result = shouldDoTaskLevelReview(spec, null, true, 'token-efficient', false);
    expect(result, 'high risk should get per-task review').toBe(true);
  });

  it('MODE-04: failed final review blocks the next stage and leaves skipped tasks retryable', { timeout: 60000 }, async () => {
    const ctx = await setupBenchmark(CORRECT_DAG, 4, 'mode04b', {
      piDelayMs: 20,
      codexDelayMs: 1,
      executionMode: 'token-efficient',
    });
    try {
      const now = new Date().toISOString();
      const stage2Id = `${ctx.runId}-s2`;
      await ctx.store.createStage({ id: stage2Id, runId: ctx.runId, stageNumber: 2, title: 'S2', status: 'pending' });
      const stage2Spec: StructuredTaskSpec = {
        taskId: 'T9', stageNumber: 2, title: 'Must not start', goal: 'Must not start before stage 1 passes',
        dependencies: [], estimatedWritePaths: ['src/stage2.ts'], allowedPaths: ['src/'], forbiddenPaths: [],
        contextFiles: [], acceptanceChecks: ['noop'], allowedCommands: ['node -e process.exit(0)'],
        riskLevel: 'low', productDecisionsLocked: true, expectedOutputs: ['src/stage2.ts'],
        heavyCommandSlotsRequired: 0, timeoutSeconds: 60,
      };
      await ctx.store.createTask({ id: 'T9', runId: ctx.runId, title: stage2Spec.title, status: 'pending', specJson: stage2Spec, createdAt: now, updatedAt: now });

      ctx.codexRunner.run = async (
        _command: string,
        _args: string[],
        opts: { cwd: string; timeoutMs: number; input?: string; maxBuffer?: number; env?: Record<string, string>; signal?: AbortSignal },
      ) => {
        ctx.codexRunner.calls++;
        const taskId = extractCodexReviewTaskId(opts.input) ?? 'unknown-task';
        const issue = 'integrated behavior is incorrect and must be fixed';
        return {
          stdout: formatReworkCodexReviewMarker(taskId, issue),
          stderr: '', exitCode: 0, durationMs: 1,
          tokenUsage: { inputTokens: 200, outputTokens: 80, cacheHitTokens: 0 },
        };
      };

      await ctx.scheduler.startRun(ctx.runId);

      const stages = await ctx.store.listStages(ctx.runId);
      expect(stages.find((stage) => stage.id === ctx.stageId)?.status).toBe('paused');
      expect(stages.find((stage) => stage.id === stage2Id)?.status).toBe('pending');
      expect(ctx.piRunner.taskIds).not.toContain('T9');

      const attempts = await ctx.store.listAttemptsByStage(ctx.stageId);
      expect(attempts).toHaveLength(CORRECT_DAG.length);
      expect(attempts.every((attempt) => attempt.status === 'rework_required')).toBe(true);
      expect(attempts.every((attempt) => attempt.exitReason?.startsWith('stage_review_failed:'))).toBe(true);

      const batches = await ctx.store.listIntegrationBatches(ctx.stageId);
      expect(batches).toHaveLength(1);
      expect(batches[0].status).toBe('failed');
      expect(batches[0].targetMergeCommit).toBeNull();
      expect((await ctx.store.getRun(ctx.runId))?.status).not.toBe('completed');
    } finally {
      await teardownBenchmark(ctx);
    }
  });
  it('MODE-06: conflict DAG pauses stage correctly', { timeout: 60000 }, async () => {
    const ctx = await setupBenchmark(CONFLICT_DAG, 4, 'mode06', {
      piDelayMs: 100,
      codexDelayMs: 30,
    });
    try {
      await ctx.scheduler.startRun(ctx.runId);

      const run = await ctx.store.getRun(ctx.runId);
      const stages = await ctx.store.listStages(ctx.runId);
      const pausedStage = stages.find(s => s.status === 'paused' || s.status === 'failed');

      console.log(`[MODE-06] Run: ${run?.status}, Paused stage: ${pausedStage ? 'yes' : 'no'}`);

      // With conflict, at least one stage should pause/fail
      const conflict = pausedStage || run?.status === 'running';
      expect(conflict, 'conflict DAG should cause pause or running state').toBeTruthy();
    } finally {
      await teardownBenchmark(ctx);
    }
  });
});

// ══════════════════════════════════════════════════════════════
// CACHE-01..06: Review cache tests
// ══════════════════════════════════════════════════════════════

describe('06-CACHE — Review Cache', () => {
  it('CACHE-01: identical inputs → cache hit', () => {
    const cache = new ReviewResultCache();
    const params = {
      baseCommit: 'abc123',
      diff: 'line 1\nline 2',
      qualityGateConfig: { gates: ['test'] },
      reviewerModel: 'codex-cli',
      reviewerVersion: 'v1',
      riskPolicy: { maxRisk: 'medium' },
    };
    const key = computeReviewCacheKey(params);

    const result = {
      taskId: 'test', status: 'approved' as const,
      reviewSummary: 'ok', findings: [], requiredRework: [],
      qualityGateStatus: 'passed', mergeAllowed: true, reviewer: 'codex-cli',
    };

    cache.set(key, result);
    const hit = cache.get(key);
    expect(hit, 'cache should return result on identical key').not.toBeNull();
    expect(hit!.mergeAllowed, 'cached result should match').toBe(true);

    const hit2 = cache.get(key);
    expect(hit2, 'cache should persist for same key').not.toBeNull();
  });

  it('CACHE-02: different diff → cache miss', () => {
    const cache = new ReviewResultCache();
    const key1 = computeReviewCacheKey({
      baseCommit: 'abc123', diff: 'diff1',
      qualityGateConfig: {}, reviewerModel: 'm1',
      reviewerVersion: 'v1', riskPolicy: {},
    });
    const key2 = computeReviewCacheKey({
      baseCommit: 'abc123', diff: 'diff2',
      qualityGateConfig: {}, reviewerModel: 'm1',
      reviewerVersion: 'v1', riskPolicy: {},
    });

    cache.set(key1, {
      taskId: 't', status: 'approved', reviewSummary: 'ok',
      findings: [], requiredRework: [],
      qualityGateStatus: 'passed', mergeAllowed: true, reviewer: 'codex-cli',
    });

    const miss = cache.get(key2);
    expect(miss, 'different diff should cause cache miss').toBeNull();
  });

  it('CACHE-03: different baseCommit → cache miss', () => {
    const cache = new ReviewResultCache();
    const key1 = computeReviewCacheKey({
      baseCommit: 'abc123', diff: 'same',
      qualityGateConfig: {}, reviewerModel: 'm1',
      reviewerVersion: 'v1', riskPolicy: {},
    });
    const key2 = computeReviewCacheKey({
      baseCommit: 'def456', diff: 'same',
      qualityGateConfig: {}, reviewerModel: 'm1',
      reviewerVersion: 'v1', riskPolicy: {},
    });

    cache.set(key1, {
      taskId: 't', status: 'approved', reviewSummary: 'ok',
      findings: [], requiredRework: [],
      qualityGateStatus: 'passed', mergeAllowed: true, reviewer: 'codex-cli',
    });

    expect(cache.get(key2), 'different baseCommit should cause cache miss').toBeNull();
  });

  it('CACHE-04: failed result NOT cached', () => {
    const cache = new ReviewResultCache();
    const params = {
      baseCommit: 'abc', diff: 'd',
      qualityGateConfig: {}, reviewerModel: 'm',
      reviewerVersion: 'v', riskPolicy: {},
    };
    const key = computeReviewCacheKey(params);

    // Insert a failed result
    cache.set(key, {
      taskId: 't', status: 'approved', reviewSummary: 'fail',
      findings: ['bad'], requiredRework: ['fix'], mergeAllowed: false,
      qualityGateStatus: 'failed', reviewer: 'codex-cli',
    });

    // get() should only return approved+mergeAllowed results
    const miss = cache.get(key);
    expect(miss, 'failed result should not be cached').toBeNull();
  });

  it('CACHE-05: cache key contains only hashes (no raw content)', () => {
    const key = computeReviewCacheKey({
      baseCommit: 'abc123',
      diff: 'some very long diff content with secrets',
      qualityGateConfig: { name: 'test', command: 'npm test' },
      reviewerModel: 'codex-cli',
      reviewerVersion: 'v1.0.0',
      riskPolicy: { maxRisk: 'high' },
    });

    const keyStr = key.toString();
    expect(keyStr, 'cache key should be a hash').toMatch(/^[a-f0-9]{64}$/);
    expect(keyStr, 'cache key should not contain diff content').not.toContain('secrets');
    expect(keyStr, 'cache key should not contain command').not.toContain('npm test');
  });

  it('CACHE-06: TTL expiration → cache miss', async () => {
    const cache = new ReviewResultCache({ ttlMs: 10 }); // Very short TTL
    const key = computeReviewCacheKey({
      baseCommit: 'abc', diff: 'd',
      qualityGateConfig: {}, reviewerModel: 'm',
      reviewerVersion: 'v', riskPolicy: {},
    });

    cache.set(key, {
      taskId: 't', status: 'approved', reviewSummary: 'ok',
      findings: [], requiredRework: [],
      qualityGateStatus: 'passed', mergeAllowed: true, reviewer: 'codex-cli',
    });

    // Wait for TTL expiration
    await new Promise(r => setTimeout(r, 20));

    const expired = cache.get(key);
    expect(expired, 'expired cache entry should miss').toBeNull();
  });
});

// ══════════════════════════════════════════════════════════════
// Synthetic comparison isolates parallelism from review aggregation.
// ══════════════════════════════════════════════════════════════

describe('06-BENCH — Synthetic scheduling structure', () => {
  it('compares three rounds of the same eight tasks with identical fake provider delays', { timeout: 300_000 }, async () => {
    const delays = { piDelayMs: 100, codexDelayMs: 30 };
    const scenarios = [
      { maxParallel: 1, executionMode: 'default' },
      { maxParallel: 4, executionMode: 'default' },
      { maxParallel: 4, executionMode: 'token-efficient' },
    ] as const;
    type Sample = { wallMs: number; piCalls: number; codexCalls: number };
    const samples = scenarios.map(() => [] as Sample[]);
    expect(CORRECT_DAG).toHaveLength(8);

    // Rotate the order so each scenario runs first, second and last once.
    for (let round = 0; round < 3; round++) {
      for (let slot = 0; slot < scenarios.length; slot++) {
        const index = (round + slot) % scenarios.length;
        const scenario = scenarios[index];
        const { ctx, ...sample } = await runSchedulingBaseline(CORRECT_DAG, { ...scenario, ...delays });
        try {
          const aggregated = scenario.executionMode === 'token-efficient';
          const events = await ctx.store.listEvents(ctx.runId);
          const count = (type: string) => events.filter(e => e.eventType === type).length;
          expect(count('stage_review_started')).toBe(1);
          expect(count('stage_review_completed')).toBe(1);
          expect(count('review_skipped_token_efficient')).toBe(aggregated ? CORRECT_DAG.length : 0);
          expect(sample.piCalls).toBe(CORRECT_DAG.length);
          // Both policies require one final review of the integrated tree.
          expect(sample.codexCalls).toBe(aggregated ? 1 : CORRECT_DAG.length + 1);
          samples[index].push(sample);
        } finally {
          await teardownBenchmark(ctx);
        }
      }
    }

    // Git and SQLite times vary by host. Report observed medians without timing thresholds.
    const medians = scenarios.map((scenario, index) => {
      const values = samples[index];
      expect(values).toHaveLength(3);
      const median = (field: keyof Sample) => values.map(v => v[field]).sort((a, b) => a - b)[1];
      return {
        ...scenario, wallMs: Math.round(median('wallMs')), piCalls: median('piCalls'), codexCalls: median('codexCalls'),
      };
    });
    console.log('[06-BENCH] Synthetic scheduling only. No real provider token, cost or speedup claims.', JSON.stringify({
      synthetic: true, tasks: CORRECT_DAG.length, rounds: 3, ...delays, medians,
    }));
  });
});

// ══════════════════════════════════════════════════════════════
// SELECT-01..05: Mode auto-selection tests
// ══════════════════════════════════════════════════════════════

describe('06-SELECT — Auto Selection', () => {
  function makePlan(taskCount: number, riskLevel: 'low' | 'medium' | 'high', writePathCount: number = 1): StructuredPlan {
    return {
      jobId: 'test',
      summary: 'test plan',
      stages: [{ stageNumber: 1, title: 'S1', tasks: Array.from({ length: taskCount }, (_, i) => `T${i + 1}`) }],
      tasks: Array.from({ length: taskCount }, (_, i) => ({
        taskId: `T${i + 1}`,
        stageNumber: 1,
        title: `Task ${i + 1}`,
        goal: 'test',
        dependencies: [],
        estimatedWritePaths: Array.from({ length: writePathCount }, (_, j) => `src/file${i}_${j}.ts`),
        allowedPaths: ['src/'],
        forbiddenPaths: [],
        contextFiles: [],
        acceptanceChecks: [],
        allowedCommands: [],
        riskLevel: i === taskCount - 1 && riskLevel === 'high' ? 'high' : (riskLevel === 'medium' ? 'medium' : 'low'),
        productDecisionsLocked: true,
        expectedOutputs: [],
        heavyCommandSlotsRequired: 0,
        timeoutSeconds: 60,
      })),
      riskAssessment: { level: riskLevel, notes: [] },
    };
  }

  it('SELECT-01: 2 tasks, low risk, no sensitive → simple', () => {
    const plan = makePlan(2, 'low');
    const result = selectExecutionMode(plan);
    console.log(`[SELECT-01] Mode: ${result.mode}, Reason: ${result.selectionReason}`);
    expect(result.mode, 'small plans should use simple mode').toBe('simple');
    expect(result.autoSelected, 'should be auto-selected').toBe(true);
  });

  it('SELECT-02: 6 tasks, mixed risk → token-efficient', () => {
    const plan = makePlan(6, 'medium');
    const result = selectExecutionMode(plan);
    console.log(`[SELECT-02] Mode: ${result.mode}, Reason: ${result.selectionReason}`);
    expect(result.mode, 'multi-task plans should use token-efficient').toBe('token-efficient');
  });

  it('SELECT-03: explicit config override → uses explicit', () => {
    const plan = makePlan(2, 'low');
    const result = resolveExecutionMode({ executionMode: 'token-efficient' }, plan);
    expect(result.mode, 'explicit config should override auto').toBe('token-efficient');
    expect(result.autoSelected, 'explicit should not be auto').toBe(false);
  });

  it('SELECT-04: selection reason is explainable', () => {
    const plan = makePlan(10, 'low');
    const result = selectExecutionMode(plan);
    expect(result.selectionReason, 'reason must be non-empty').toBeTruthy();
    expect(result.selectionReason.length, 'reason must have content').toBeGreaterThan(10);
    console.log(`[SELECT-04] Selection reason: ${result.selectionReason}`);
  });

  it('SELECT-05: 1 high-risk task → token-efficient (upgrade path)', () => {
    const plan = makePlan(1, 'high');
    const result = selectExecutionMode(plan);
    console.log(`[SELECT-05] Mode: ${result.mode}, Reason: ${result.selectionReason}`);
    // With high risk and only 1 task but high risk, should be token-efficient
    // because the upgrade path provides the necessary review
    expect(result.mode, 'high-risk tasks should use token-efficient for upgrade path').toBe('token-efficient');
  });
});

// ══════════════════════════════════════════════════════════════
// PRIVACY: Privacy canary test
// ══════════════════════════════════════════════════════════════

describe('06-PRIVACY — No Leak in TaskPacket/Cache', () => {
  it('PRIV-01: cache key does not contain raw diff or paths', () => {
    const key = computeReviewCacheKey({
      baseCommit: 'abc123',
      diff: '--- a/src/secret.ts\n+++ b/src/secret.ts\n@@ -1 +1 @@\n-CONFIDENTIAL_API_KEY=12345\n+CONFIDENTIAL_API_KEY=67890\n',
      qualityGateConfig: { name: 'test' },
      reviewerModel: 'codex-cli',
      reviewerVersion: 'v1',
      riskPolicy: { maxRisk: 'high' },
    });

    const keyStr = key.toString();
    expect(keyStr, 'cache key should be hex hash only').toMatch(/^[a-f0-9]{64}$/);
    expect(keyStr, 'key must not contain API key').not.toContain('12345');
    expect(keyStr, 'key must not contain CONFIDENTIAL').not.toContain('CONFIDENTIAL');
    expect(keyStr, 'key must not contain path').not.toContain('secret.ts');
  });
});
