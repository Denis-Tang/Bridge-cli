import { createHash } from 'node:crypto';
import type { StateStore } from '../state/state-store.js';
import type { StageRecord, StructuredTaskSpec } from '../types/m2-types.js';
import type { WorkerResult, ReviewResult } from '../types/protocol.js';
import type { ResourceSampler } from '../types/m3-types.js';
import type { CostBudgetConfig } from '../types/m4-types.js';
import { QUOTA_UNIT, QUOTA_PRICING_PLACEHOLDER } from '../types/m4-types.js';
import { WorktreeManager } from '../git/worktree-manager.js';
import { DiffScopeValidator } from '../git/diff-scope-validator.js';
import type { QualityGateConfig } from '../quality/quality-gate-runner.js';
import { PrivacyService } from '../privacy/privacy-service.js';
import { NoopResourceSampler } from './resource-sampler.js';
import { BudgetTracker } from './budget-tracker.js';
export { ConvergenceTimeoutError } from './budget-tracker.js';
import { StageIntegrationCoordinator, type StagePauseRequest, type ProviderCostRequest, type ProviderCostGate } from './stage-integration.js';
import type { WorkerConfig, ReviewerConfig } from '../adapters/project-adapter.js';
import { checkG2Approvable, createG2Approval, getGovernanceConfig, resetGovernanceConfigCache } from './decision-gate.js';
import { checkRetryBudget } from './retry-policy.js';
import { estimatePiWorkerTokens } from './token-ledger.js';
import { resolveExecutionMode, type ExecutionModeConfig } from './execution-mode.js';
import { ReviewResultCache } from './review-cache.js';
import { type StageReviewInputLimits } from './stage-review.js';
import { preCheckBudget, isBudgetPaused } from './token-budget.js';
import { ensureDefaultPolicies } from './budget-policy-store.js';
import { pauseStage } from './pause-service.js';
import type { PauseCategory, PauseRecord } from '../types/pause-types.js';
import { runAutomaticReconciliation } from '../cli/commands/reconcile.js';
import type { SqliteStateStore } from '../state/sqlite-store.js';
import { tasksHaveSerialOwnership } from './path-ownership.js';
import { AttemptRunner } from './attempt-runner.js';
import { normalizeLockPath } from './recovery-paths.js';
export { shouldCreateTokenBudgetPause } from './attempt-runner.js';

export interface ProductDecisionRetryBudget {
  allowed: boolean;
  exhausted: boolean;
  failureCategory?: string | null;
}

/**
 * Locked resume-pause semantics: a non-retriable product_decision attempt may
 * bypass that classification exactly once, and only when the SAME attempt has
 * an approved, resolved product_decision pause with a nonblank note. Retry
 * budget exhaustion still wins, so this never exceeds the ordinary attempt cap.
 */
export function shouldAllowApprovedProductDecisionRetry(
  budget: ProductDecisionRetryBudget,
  exitReason: string | null | undefined,
  resolvedPause: PauseRecord | null,
): boolean {
  if (budget.allowed || budget.exhausted) return false;
  const isProductDecision = budget.failureCategory === 'product_decision'
    || (exitReason ?? '').includes('product_decision');
  if (!isProductDecision) return false;
  return resolvedPause != null
    && resolvedPause.category === 'product_decision'
    && resolvedPause.resolvedAt != null
    && (resolvedPause.resolutionNote?.trim() ?? '') !== '';
}

function classifyPauseReason(
  reasonCode: string,
  eventData: Record<string, unknown> | undefined,
): { category: PauseCategory; requiredApprovalType: string | null } {
  const failureCategory = String(eventData?.failureCategory ?? '');
  if (reasonCode.includes('scope') || failureCategory === 'scope') {
    return { category: 'scope', requiredApprovalType: 'scope_expansion' };
  }
  if (reasonCode.includes('privacy') || failureCategory === 'privacy') {
    return { category: 'privacy', requiredApprovalType: 'privacy_override' };
  }
  if (reasonCode.includes('security') || failureCategory === 'security') {
    return { category: 'security', requiredApprovalType: 'security_override' };
  }
  if (reasonCode.includes('product_decision') || failureCategory === 'product_decision') {
    return { category: 'product_decision', requiredApprovalType: 'product_decision' };
  }
  if (reasonCode.includes('requirement') || failureCategory === 'requirement_choice') {
    return { category: 'requirement_choice', requiredApprovalType: 'requirement_choice' };
  }
  if (reasonCode.includes('budget') || reasonCode.includes('cost')) {
    return { category: 'budget', requiredApprovalType: 'run_budget' };
  }
  if (reasonCode.includes('reviewer') || reasonCode.includes('review_')) {
    return { category: 'reviewer', requiredApprovalType: null };
  }
  if (reasonCode.includes('integration') || reasonCode.includes('merge') || reasonCode.includes('conflict')) {
    return { category: 'integration', requiredApprovalType: null };
  }
  if (reasonCode.includes('recovery') || reasonCode.includes('resume_')) {
    return { category: 'recovery', requiredApprovalType: null };
  }
  if (reasonCode.includes('quality') || reasonCode.includes('gate')) {
    return { category: 'quality', requiredApprovalType: null };
  }
  if (reasonCode.includes('retry') || reasonCode.includes('exhausted')) {
    return { category: 'retry', requiredApprovalType: null };
  }
  return { category: 'transient', requiredApprovalType: null };
}


// ══════════════════════════════════════════════════════════════
// SchedulerConfig
// ══════════════════════════════════════════════════════════════

export interface SchedulerConfig {
  projectRoot: string;
  sessionDir: string;
  logDir: string;
  worktreeBaseDir: string;
  allowRealWorker: boolean;
  allowRealReviewer: boolean;
  workerTimeoutMs: number;
  maxParallelTasks: number;
  maxReworkCount: number;
  defaultLockedPaths: string[];
  /** 目标分支（run 创建时记录），集成后合并到此分支 */
  targetBranch: string;
  qualityGates?: QualityGateConfig[];
  taskQualityGates?: QualityGateConfig[];
  stageQualityGates?: QualityGateConfig[];
  workerConfig?: WorkerConfig;
  reviewerConfig?: ReviewerConfig;
  fakeWorkerResult?: WorkerResult;
  fakeReviewResult?: ReviewResult;
  // ── M3: Resource sampling ──
  resourceSamplingEnabled?: boolean;
  resourceSampler?: ResourceSampler;
  samplingIntervalMs?: number;
  // ── M4: Governance ──
  governanceEnabled?: boolean;
  /** Required whenever a real Provider is enabled. Calls reserve their declared worst-case cost before spawn. */
  costBudget?: CostBudgetConfig | null;
  // ── M4 v3: Injectable process runners for testing ──
  piProcessRunner?: import('../adapters/pi-worker-types.js').ProcessRunner;
  codexProcessRunner?: import('../adapters/codex-process-runner.js').CodexProcessRunner;
  /** Force the 95% clarification gate for an injected Pi runner. Real non-injected Pi defaults to true. */
  requireWorkerClarification?: boolean;
  cleanupMergedWorktrees?: boolean;
  /** P0-2: Privacy service for real Provider spawn gating and env allowlisting */
  privacyService?: PrivacyService;
  // ── Token-Efficient Mode ──
  executionMode?: import('../types/m2-types.js').ExecutionMode;
  reviewGranularity?: 'per-task' | 'stage-level';
  reviewCacheEnabled?: boolean;
  taskPacketMaxContextFiles?: number;
  taskPacketMaxContextChars?: number;
  /** Operational byte/line proxy ceilings; never reported as Provider tokens. */
  stageReviewInputLimits?: Partial<StageReviewInputLimits>;
  /** R2: cost reservation heartbeat interval (ms). Default: lease window / 3. Test-injectable. */
  costReservationHeartbeatMs?: number;
  /** Prepare node_modules in a fresh integration worktree before stage gates run. */
  prepareIntDeps?: (worktreePath: string, runId: string) => void | Promise<void>;
}

const DEFAULT_CONFIG: SchedulerConfig = {
  projectRoot: '', sessionDir: '.brainctl-dev/sessions', logDir: '.brainctl-dev/logs',
  worktreeBaseDir: '.brainctl-dev/worktrees', allowRealWorker: false, allowRealReviewer: false,
  workerTimeoutMs: 180000, maxParallelTasks: 4, maxReworkCount: 2,
  defaultLockedPaths: ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', '.gitignore', 'tsconfig.json'],
  targetBranch: '',
  qualityGates: [],
  resourceSamplingEnabled: false,
  samplingIntervalMs: 5000,
  cleanupMergedWorktrees: false,
  privacyService: undefined,
  executionMode: 'default',
  costBudget: null,
};

// ══════════════════════════════════════════════════════════════
// StageScheduler
// ══════════════════════════════════════════════════════════════

export class StageScheduler {
  private store: StateStore;
  private config: SchedulerConfig;
  private sampler: ResourceSampler;
  private running = false;
  private abortController: AbortController | null = null;
  private budgetTracker: BudgetTracker | null = null;
  private eventSeq = 0;
  private modeConfig: ExecutionModeConfig;
  private reviewCache: ReviewResultCache;
  private integrationCoordinator: StageIntegrationCoordinator;
  private readonly attemptRunner: AttemptRunner;

  constructor(store: StateStore, config: Partial<SchedulerConfig>) {
    this.store = store;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.sampler = this.config.resourceSampler || new NoopResourceSampler();
    this.modeConfig = resolveExecutionMode(this.config);
    this.reviewCache = new ReviewResultCache({
      enabled: this.config.reviewCacheEnabled !== false,
    });
    const hooks = {
      nextEventId: this.nextEventId.bind(this),
      recordStagePause: this.recordStagePause.bind(this),
      reserveProviderCost: this.reserveProviderCost.bind(this),
      stopIfCanceled: this.stopIfCanceled.bind(this),
      getAttemptDiffBase: this.getAttemptDiffBase.bind(this),
      getAbortSignal: () => this.abortController?.signal,
    };
    this.integrationCoordinator = new StageIntegrationCoordinator(store, this.config, this.reviewCache, {
      ...hooks,
      tasksForStage: this.tasksForStage.bind(this),
      pathsOverlap: this.pathsOverlap.bind(this),
    });
    this.attemptRunner = new AttemptRunner(store, this.config, this.modeConfig, {
      ...hooks,
      recordCostPause: this.recordCostPause.bind(this),
      claimActualPathsOrPause: this.claimActualPathsOrPause.bind(this),
      lockPathsFor: this.lockPathsFor.bind(this),
      releaseLocks: this.releaseLocks.bind(this),
    });
  }

  private nextEventId(runId: string, prefix: string): string {
    return `${runId}-${prefix}-${Date.now()}-${++this.eventSeq}`;
  }

  private async recordStagePause(input: StagePauseRequest): Promise<PauseRecord> {
    const active = await this.store.getActivePauseForStage(input.stageId);
    if (active) return active;

    const classified = classifyPauseReason(input.reasonCode, input.eventData);
    let decisionId = input.decisionId ?? null;
    const requiredApprovalType = input.requiredApprovalType !== undefined
      ? input.requiredApprovalType
      : input.category !== undefined
        ? null
        : classified.requiredApprovalType;
    if (requiredApprovalType && !decisionId) {
      const decisions = await this.store.listApprovalDecisions(input.runId);
      // Only PENDING decisions are reusable: an already-approved/resolved
      // decision must not be linked to a NEW pause, otherwise `resume
      // --approve <id>` cannot approve it again and the pause becomes
      // unresolvable (observed: repeated product_decision clarification
      // pauses on the same stage reused the first approved decision).
      const matching = decisions.filter((decision) =>
        decision.decisionType === requiredApprovalType
        && decision.status === 'pending'
        && ((decision.metadata as { stageId?: string }).stageId === input.stageId
          || (input.taskId != null && (decision.metadata as { taskId?: string }).taskId === input.taskId)),
      );
      decisionId = matching.at(-1)?.id ?? null;
    }

    const evidence = {
      reasonCode: input.reasonCode,
      category: input.category ?? classified.category,
      taskId: input.taskId ?? null,
      attemptId: input.attemptId ?? null,
      ...(input.eventData ?? {}),
    };
    const evidenceSummary = `sha256:${createHash('sha256').update(JSON.stringify(evidence)).digest('hex')}`;
    const pauseId = this.nextEventId(input.runId, 'pause');
    return pauseStage(this.store, {
      id: pauseId,
      eventId: this.nextEventId(input.runId, 'ev-stage-pause'),
      runId: input.runId,
      stageId: input.stageId,
      reasonCode: input.reasonCode,
      category: input.category ?? classified.category,
      recoverable: input.recoverable ?? true,
      requiredApprovalType,
      decisionId,
      evidenceSummary,
      taskId: input.taskId,
      attemptId: input.attemptId,
      eventData: input.eventData,
      createdAt: input.createdAt,
    });
  }

  private async reserveProviderCost(input: ProviderCostRequest): Promise<ProviderCostGate> {
    const budget = this.config.costBudget;
    if (!budget) return { allowed: false, reservationId: null, ownerId: null, reason: 'cost_budget_missing' };
    if (!this.store.reserveCost) return { allowed: false, reservationId: null, ownerId: null, reason: 'cost_ledger_unavailable' };
    const reservationId = `${input.callId}-cost`;
    const ownerId = `${input.runId}:${input.attemptId ?? input.stageId ?? input.callId}`;
    const now = new Date();
    const worstCaseCost = input.callType === 'pi_worker'
      ? budget.maxPiCallCost * 4 + budget.maxCodexCallCost * 2
      : input.provider === 'pi' ? budget.maxPiCallCost : budget.maxCodexCallCost;
    const result = await this.store.reserveCost({
      id: reservationId,
      runId: input.runId,
      stageId: input.stageId ?? null,
      taskId: input.taskId ?? null,
      attemptId: input.attemptId ?? null,
      callType: input.callType,
      callId: input.callId,
      currency: QUOTA_UNIT,
      budgetLimit: budget.limit,
      reservedCost: worstCaseCost,
      pricingVersion: QUOTA_PRICING_PLACEHOLDER,
      ownerId,
      heartbeatAt: now.toISOString(),
      leaseExpiresAt: new Date(now.getTime() + Math.max(this.config.workerTimeoutMs, 120_000) + 60_000).toISOString(),
    });
    return { allowed: result.allowed, reservationId: result.reservation?.id ?? null, ownerId: result.allowed ? ownerId : null, reason: result.reason, remaining: result.remaining };
  }

  private async recordCostPause(input: {
    runId: string; stageId: string; taskId?: string | null; attemptId?: string | null;
    provider: 'pi' | 'codex'; reason: string; remaining?: number;
  }): Promise<void> {
    await this.recordStagePause({
      runId: input.runId,
      stageId: input.stageId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      reasonCode: input.reason,
      category: 'budget',
      requiredApprovalType: 'run_budget',
      eventData: { provider: input.provider, remaining: input.remaining ?? null },
    });
  }

  getSampler(): ResourceSampler { return this.sampler; }
  getMaxParallelTasks(): number { return this.config.maxParallelTasks; }
  isResourceSamplingEnabled(): boolean { return this.config.resourceSamplingEnabled === true; }

  async startRun(runId: string): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();

    // Init budget tracker and start background refresh
    if (this.isResourceSamplingEnabled()) {
      this.budgetTracker = new BudgetTracker(
        this.sampler, this.store,
        this.config.maxParallelTasks,
        this.config.maxParallelTasks,
        this.config.samplingIntervalMs || 5000,
        runId, '',
      );
      this.budgetTracker.start(runId, '');
    } else {
      this.budgetTracker = null;
    }

    // Periodic cleanup of old resource samples (best-effort, non-blocking, tracked when tracker active)
    const cleanup = this.store.cleanupResourceSamples(7).catch((err) => {
      console.error('[Scheduler] cleanupResourceSamples failed: ' + (err instanceof Error ? err.message : String(err)));
    });
    this.budgetTracker?.trackWrite(cleanup);

    try {
      const run = await this.store.getRun(runId);
      if (!run || run.status === 'completed' || run.status === 'canceled' || run.status === 'failed') { return; }

      // A production Pi worker must never be accepted through a local/fake
      // reviewer. Injected runners remain available for disposable tests.
      if (this.config.allowRealWorker && !this.config.piProcessRunner
        && (!this.config.allowRealReviewer || this.config.reviewerConfig?.type === 'local-rule')) {
        const stages = await this.store.listStages(runId);
        const stage = stages.find((candidate) => !['completed', 'canceled', 'failed'].includes(candidate.status));
        if (stage) {
          await this.recordStagePause({
            runId,
            stageId: stage.id,
            reasonCode: 'real_worker_requires_real_codex_reviewer',
            category: 'reviewer',
          });
        }
        console.error('[Scheduler] Real Pi spawn blocked: a real codex-cli reviewer is required.');
        return;
      }

      await this.store.createEvent({
        id: this.nextEventId(runId, 'ev-mode-selection'),
        runId,
        eventType: 'mode_selection',
        eventData: {
          mode: this.modeConfig.mode,
          autoSelected: this.modeConfig.autoSelected,
          reason: this.modeConfig.selectionReason,
        },
      });
      console.log('[Scheduler] Execution mode: ' + this.modeConfig.mode + ' — ' + this.modeConfig.selectionReason);

      // ── M4: Initialize governance ──
      if (this.config.governanceEnabled) {
        resetGovernanceConfigCache();
        const govCfg = getGovernanceConfig(run.projectRoot);
        if (!govCfg.enabled) {
          this.config.governanceEnabled = false;
        } else {
          await ensureDefaultPolicies(this.store);
        }
      }

      // ── M4: Check token budget pause before starting ──
      if (this.config.governanceEnabled) {
        const bp = await isBudgetPaused(this.store, runId);
        if (bp.paused) {
          console.log('[Scheduler] Token budget paused: ' + (bp.reason || 'exceeded') + '. Run blocked until budget raised.');
          return;
        }
      }

      await this.reconcile(runId);
      await this.processRun(runId);
    } catch (err) {
      console.error('[Scheduler] Run error:', err);
      await this.failRunSafely(runId, err instanceof Error ? err.message : String(err));
    }
    finally {
      this.running = false;
      // Stop the tracker first (prevents new writes from being added),
      // then await convergence of all existing pending writes.
      if (this.budgetTracker) {
        this.budgetTracker.stop();
        try {
          await this.budgetTracker.awaitIdle();
        } catch (convergenceErr) {
          const msg = convergenceErr instanceof Error ? convergenceErr.message : String(convergenceErr);
          console.error('[Scheduler] Convergence failure: ' + msg);
          await this.failRunSafely(runId, msg);
        }
      }
    }
  }

  /**
   * Transition a run to 'failed' — idempotent, never throws.
   * Overwrites a premature 'completed' status (convergence failure means
   * completion was not valid). Does NOT overwrite 'canceled' or an
   * already-valid 'failed'.
   */
  private async failRunSafely(runId: string, reason: string): Promise<void> {
    try {
      const now = new Date().toISOString();
      await this.store.failRunForConvergenceAtomically({ runId, reason, failedAt: now });
    } catch {
      // Must never throw — cleanup is best-effort
    }
  }

  private async reconcile(runId: string): Promise<void> {
    const result = await runAutomaticReconciliation(this.store as SqliteStateStore, runId);
    if (result.appliedCount > 0) {
      console.log('[Scheduler] Shared reconciliation applied ' + result.appliedCount + ' safe action(s).');
    }
  }

  abort(): void { if (this.abortController) this.abortController.abort(); }
  private aborted(): boolean { return this.abortController?.signal.aborted ?? false; }

  private async processRun(runId: string): Promise<void> {
    const stages = await this.store.listStages(runId);
    const now = new Date().toISOString();
    for (const _s of stages) {
      if (await this.aborted()) return;
      const stage = await this.store.getStage(_s.id);
      if (!stage || stage.status === 'completed' || stage.status === 'canceled' || stage.status === 'failed') continue;
      if (stage.status === 'paused') { console.log('[Scheduler] Stage ' + stage.stageNumber + ' paused.'); return; }
      if (stage.status === 'pending') {
        await this.store.updateStageStatus(stage.id, 'ready', now);
      }
      if (stage.status === 'pending' || stage.status === 'ready') {
        await this.store.updateStageStatus(stage.id, 'running', now);
        await this.store.createEvent({ id: runId + '-ev-stage-' + Date.now(), runId, stageId: stage.id, eventType: 'stage_started', eventData: { stageNumber: stage.stageNumber } });
      }
      // Update budget tracker's stage context
      if (this.budgetTracker) this.budgetTracker.setStageId(stage.id);

      const base = await this.resolveBase(stage, runId);
      if (!base) { console.log('[Scheduler] No base commit stage ' + stage.stageNumber); await this.store.updateStageStatus(stage.id, 'failed', now); return; }
      await this.store.updateStageBaseCommit(stage.id, base);
      const ok = await this.processStage(stage, runId, base);
      if (!ok) { console.log('[Scheduler] Stage ' + stage.stageNumber + ' paused.'); return; }
    }
    const fin = await this.store.listStages(runId);
    for (const completedStage of fin.filter((s) => s.status === 'completed')) {
      const completedTasks = await this.tasksForStage(completedStage, runId);
      const incomplete = completedTasks.filter((task) => task.status !== 'merged' && task.status !== 'canceled' && task.status !== 'merge_blocked');
      if (incomplete.length > 0) {
        const finishedAt = new Date().toISOString();
        await this.store.updateRunStatus(runId, 'failed', finishedAt);
        await this.store.updateRunFinishedAt(runId, finishedAt);
        await this.store.createEvent({
          id: this.nextEventId(runId, 'ev-completion-invariant'), runId, stageId: completedStage.id,
          eventType: 'error',
          eventData: { reason: 'completed_stage_with_incomplete_tasks', taskIds: incomplete.map((task) => task.id) },
        });
        console.log('[Scheduler] Completion invariant failed: stage ' + completedStage.stageNumber + ' has incomplete task(s).');
        return;
      }
    }
    if (fin.every((s) => s.status === 'completed' || s.status === 'canceled')) {
      await this.store.updateRunStatus(runId, 'completed', new Date().toISOString());
      await this.store.updateRunFinishedAt(runId, new Date().toISOString());
      await this.store.createEvent({ id: runId + '-ev-done-' + Date.now(), runId, eventType: 'run_completed', eventData: {} });
      console.log('[Scheduler] Run ' + runId + ' completed.');
    }
  }

  private async resolveBase(stage: StageRecord, runId: string): Promise<string | null> {
    if (stage.baseCommit) return stage.baseCommit;
    if (stage.stageNumber <= 1) { try { return new WorktreeManager(this.config.projectRoot, { worktreeBaseDir: this.config.worktreeBaseDir }).getCurrentCommit(this.config.projectRoot); } catch { return null; } }
    const stages = await this.store.listStages(runId);
    const p = stages.find((s) => s.stageNumber === stage.stageNumber - 1);
    if (p) {
      const bs = await this.store.listIntegrationBatches(p.id);
      const completed = bs.filter((batch) => batch.status === 'completed' && batch.targetMergeCommit);
      if (completed.length > 0) return completed[completed.length - 1].targetMergeCommit!;
    }
    return null;
  }

  private async tasksForStage(stage: StageRecord, runId: string): Promise<Array<{ id: string; status: string; specJson: unknown }>> {
    const all = await this.store.listTasks(runId);
    let tasks = all.filter((task) => {
      const spec = task.specJson as { stageNumber?: number } | null;
      return spec?.stageNumber === stage.stageNumber;
    });
    if (tasks.length === 0) {
      const attempts = await this.store.listAttemptsByStage(stage.id);
      const taskIds = new Set(attempts.map((attempt) => attempt.taskId));
      tasks = all.filter((task) => taskIds.has(task.id));
    }
    return tasks;
  }

  private async stopIfCanceled(
    runId: string,
    stageId: string,
    taskId: string | null,
    attemptId: string | null,
    checkpoint: string,
  ): Promise<boolean> {
    const run = await this.store.getRun(runId);
    const stage = await this.store.getStage(stageId);
    if (run?.status !== 'canceled' && stage?.status !== 'canceled') return false;
    const now = new Date().toISOString();
    if (attemptId) {
      const attempt = await this.store.getAttempt(attemptId);
      if (attempt && !['approved', 'failed', 'interrupted', 'canceled'].includes(attempt.status)) {
        await this.store.updateAttemptStatus(attemptId, 'canceled', now);
        await this.store.updateAttemptResult(attemptId, { stoppedAt: now, exitReason: `canceled:${checkpoint}` });
      }
    }
    if (taskId) {
      const task = await this.store.getTask(taskId);
      if (task && !['merged', 'failed', 'canceled', 'rejected', 'merge_blocked'].includes(task.status)) {
        await this.store.updateTaskStatus(taskId, 'canceled', now);
      }
    }
    await this.store.createEvent({
      id: this.nextEventId(runId, 'ev-cancel-checkpoint'), runId, stageId, taskId, attemptId,
      eventType: 'attempt_interrupted',
      eventData: { reason: 'canceled_checkpoint', checkpoint },
    }).catch(() => {});
    return true;
  }

  private pathsOverlap(left: string, right: string): boolean {
    const a = normalizeLockPath(left);
    const b = normalizeLockPath(right);
    return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
  }

  private lockPathsFor(spec: StructuredTaskSpec, observedPaths: string[] = []): string[] {
    const estimated = spec.estimatedWritePaths?.length > 0 ? spec.estimatedWritePaths : ['src/'];
    const compared = [...estimated, ...observedPaths];
    const overlappingProtected = this.config.defaultLockedPaths.filter((protectedPath) =>
      compared.some((candidatePath) => this.pathsOverlap(protectedPath, candidatePath)),
    );
    return [...new Set([...compared, ...overlappingProtected])];
  }

  private async claimActualPathsOrPause(
    runId: string, stageId: string, taskId: string, attemptId: string, changedFiles: string[],
  ): Promise<boolean> {
    // Synthetic fixtures may intentionally exercise lifecycle behavior without
    // a diff. Real completion evidence rejects an empty diff before this point.
    if (changedFiles.length === 0) return true;
    const result = await this.store.claimActualPathsAtomic({ runId, stageId, taskId, attemptId, filePaths: changedFiles });
    if (result.claimed) return true;
    const now = new Date().toISOString();
    await this.store.updateAttemptResult(attemptId, {
      exitReason: result.violations.length > 0
        ? `actual_path_claim_invalid:${result.violations.join(';')}`
        : 'runtime_undeclared_actual_path_conflict',
    });
    await this.recordStagePause({
      runId, stageId, taskId, attemptId,
      reasonCode: result.violations.length > 0 ? 'actual_path_claim_invalid' : 'runtime_undeclared_actual_path_conflict',
      category: 'integration',
      eventData: { conflictLayer: 'runtime_undeclared', conflicts: result.conflicts, violations: result.violations },
      createdAt: now,
    });
    return false;
  }

  private findUndeclaredSamePathConflicts(
    specs: Map<string, StructuredTaskSpec>,
  ): Array<{ firstTaskId: string; secondTaskId: string; paths: string[] }> {
    const entries = [...specs.entries()];
    const conflicts: Array<{ firstTaskId: string; secondTaskId: string; paths: string[] }> = [];
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const [firstTaskId, first] = entries[i];
        const [secondTaskId, second] = entries[j];
        if (tasksHaveSerialOwnership(firstTaskId, secondTaskId, specs)) continue;
        const paths = first.estimatedWritePaths.filter((path) => second.estimatedWritePaths.some((other) => this.pathsOverlap(path, other)));
        if (paths.length > 0) conflicts.push({ firstTaskId, secondTaskId, paths });
      }
    }
    return conflicts;
  }

  private async getAttemptDiffBase(runId: string, attemptId: string, fallback: string): Promise<string> {
    const events = await this.store.listEvents(runId, 'task_diff_base_captured');
    const match = [...events].reverse().find((event) => event.attemptId === attemptId);
    if (!match?.eventDataJson) return fallback;
    try {
      const data = JSON.parse(match.eventDataJson) as { diffBaseCommit?: unknown };
      return typeof data.diffBaseCommit === 'string' && /^[0-9a-f]{40}$/i.test(data.diffBaseCommit)
        ? data.diffBaseCommit
        : fallback;
    } catch {
      return fallback;
    }
  }

  private async processStage(stage: StageRecord, runId: string, base: string): Promise<boolean> {
    const tasks = await this.tasksForStage(stage, runId);
    if (tasks.length === 0) { console.log('[Scheduler] Stage ' + stage.stageNumber + ' no tasks.'); return true; }

    const specs = new Map<string, StructuredTaskSpec>();
    for (const t of tasks) { const s = (t.specJson || {}) as StructuredTaskSpec; s.taskId = t.id; specs.set(t.id, s); }

    const undeclaredSamePathConflicts = this.findUndeclaredSamePathConflicts(specs);
    if (undeclaredSamePathConflicts.length > 0) {
      const now = new Date().toISOString();
      await this.recordStagePause({
        runId, stageId: stage.id, reasonCode: 'declared_write_conflict_missing_dependency',
        category: 'integration', eventData: { conflictLayer: 'declared_preventable', conflicts: undeclaredSamePathConflicts }, createdAt: now,
      });
      console.log('[Scheduler] Stage ' + stage.stageNumber + ' paused: same-path tasks require a dependency edge.');
      return false;
    }

    const done = new Set<string>();
    let fail = false;
    const wtm = new WorktreeManager(this.config.projectRoot, { worktreeBaseDir: this.config.worktreeBaseDir });
    const dv = new DiffScopeValidator();
    const active = new Map<string, Promise<{ taskId: string; error?: string }>>();

    while (done.size < tasks.length && !fail) {
      if (await this.aborted()) {
        if (active.size > 0) await Promise.allSettled([...active.values()]);
        return false;
      }
      // A run can be canceled externally while a worker/reviewer promise is in
      // flight. Do not schedule another attempt after that promise returns:
      // canceled work must not satisfy dependencies or consume retry budget.
      const currentRun = await this.store.getRun(runId);
      if (!currentRun || currentRun.status === 'canceled') {
        if (active.size > 0) await Promise.allSettled([...active.values()]);
        return false;
      }
      const cur = await this.store.getStage(stage.id);
      if (!cur || cur.status === 'paused' || cur.status === 'canceled') {
        if (active.size > 0) await Promise.allSettled([...active.values()]);
        return false;
      }

      const runnable: Array<{ task: typeof tasks[0]; spec: StructuredTaskSpec }> = [];
      for (const t of tasks) {
        if (done.has(t.id) || active.has(t.id)) continue;
        const sp = specs.get(t.id);
        if (!sp) continue;
        if (!sp.dependencies.every((d) => done.has(d))) continue;
        const lat = await this.store.getLatestAttempt(t.id);
        const paths = this.lockPathsFor(sp);
        if ((!lat || lat.status !== 'worker_completed') && (await this.store.getConflictingLocks(t.id, paths, runId)).length > 0) continue;
        if (lat && (lat.status === 'approved' || lat.status === 'review_skipped')) { done.add(t.id); continue; }

        // ── P0-3: Retry budget check using actual attempt count ──
        if (lat && (lat.status === 'failed' || lat.status === 'rework_required')) {
          const allAttempts = await this.store.listAttempts(t.id);
          const budget = checkRetryBudget(
            allAttempts.map(a => ({ status: a.status, exitReason: a.exitReason })),
            this.config.maxReworkCount,
            lat.status,
            lat.exitReason || undefined,
          );

          let approvedProductDecisionRetry = false;
          if (!budget.allowed) {
            const resolvedPause = await this.store.getLatestResolvedPauseForAttempt?.(lat.id) ?? null;
            approvedProductDecisionRetry = shouldAllowApprovedProductDecisionRetry(
              budget, lat.exitReason, resolvedPause,
            );
          }

          if (!budget.allowed && !approvedProductDecisionRetry) {
            console.log('[Scheduler] Task ' + t.id + ' retry not allowed: ' + budget.reason);
            const now = new Date().toISOString();
            await this.store.updateTaskStatus(t.id, 'waiting_decision', now);
            await this.store.createEvent({
              id: this.nextEventId(runId, 'ev-retry-blocked'),
              runId, stageId: stage.id, taskId: t.id, attemptId: lat.id,
              eventType: 'task_failed',
              eventData: {
                reason: budget.reason,
                retryOrdinal: budget.retryOrdinal,
                remainingRetries: budget.remainingRetries,
                exhausted: budget.exhausted,
                failureCategory: budget.failureCategory || 'unknown',
              },
            });
            if (budget.exhausted) {
              // Retry budget exhausted → pause stage for human decision
              await this.recordStagePause({
                runId, stageId: stage.id, taskId: t.id,
                reasonCode: 'retry_budget_exhausted', category: 'retry',
                eventData: { maxReworkCount: this.config.maxReworkCount }, createdAt: now,
              });
              fail = true; break;
            }
            // Non-retriable (scope/security/privacy/product-decision/unverifiable) → pause stage for human decision
            await this.recordStagePause({
              runId, stageId: stage.id, taskId: t.id,
              reasonCode: 'non_retriable_failure',
              eventData: { failureCategory: budget.failureCategory || 'unknown', detail: budget.reason },
              createdAt: now,
            });
            fail = true; break;
          }

          // Retry allowed — log retry event
          await this.store.createEvent({
            id: this.nextEventId(runId, 'ev-retry-scheduled'),
            runId, stageId: stage.id, taskId: t.id, attemptId: lat.id,
            eventType: 'attempt_started',
            eventData: {
              reason: budget.reason,
              retryOrdinal: budget.retryOrdinal,
              remainingRetries: budget.remainingRetries - 1, // after this attempt
              category: budget.reason,
            },
          });
        }

        runnable.push({ task: t, spec: sp });
      }
      if (fail) break;
      if (runnable.length === 0) {
        if (done.size === tasks.length) break;
        if (active.size > 0) {
          await Promise.race([...active.values()]);
          continue;
        }
        let running = false;
        for (const t of tasks) {
          if (done.has(t.id)) continue;
          const l = await this.store.getLatestAttempt(t.id);
          if (l && (l.status === 'running' || l.status === 'reviewing')) { running = true; break; }
        }
        if (!running) {
          console.log('[Scheduler] Stage deadlock.');
          const now = new Date().toISOString();
          const blockedTasks: Array<{ taskId: string; reason: string; missingDeps: string[]; lockConflicts: number }> = [];
          for (const t of tasks) {
            if (done.has(t.id)) continue;
            const sp = specs.get(t.id);
            if (!sp) continue;
            const missingDeps = sp.dependencies.filter((d) => !done.has(d));
            if (missingDeps.length > 0) {
              blockedTasks.push({ taskId: t.id, reason: 'waiting_dependencies', missingDeps, lockConflicts: 0 });
              continue;
            }
            const lat = await this.store.getLatestAttempt(t.id);
            const paths = this.lockPathsFor(sp);
            const conflicts = (lat && lat.status !== 'worker_completed') ? await this.store.getConflictingLocks(t.id, paths, runId) : [];
            if (conflicts.length > 0) {
              blockedTasks.push({ taskId: t.id, reason: 'path_lock_conflict', missingDeps: [], lockConflicts: conflicts.length });
              continue;
            }
            blockedTasks.push({ taskId: t.id, reason: 'unknown_deadlock', missingDeps: [], lockConflicts: 0 });
          }
          await this.recordStagePause({
            runId, stageId: stage.id, reasonCode: 'stage_deadlock',
            eventData: { blockedTasks, stageNumber: stage.stageNumber }, createdAt: now,
          });
          return false;
        }
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }

      // ── M3: Sync-read cached budget (never blocks on sampling) ──
      let effectiveMax: number;
      if (this.budgetTracker) {
        const budgetState = this.budgetTracker.getBudget();
        effectiveMax = budgetState.current;

        // If no first sample yet, throttle dispatch to give sampling time to fire
        if (!this.budgetTracker.hasFirstSample() && effectiveMax <= 1) {
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }

        if (budgetState.dispatchPaused) {
          const reason = this.budgetTracker.getPauseReason() || 'resource_pressure';
          console.log('[Scheduler] Dispatch paused: ' + reason + '. Waiting for resources...');
          await new Promise((r) => setTimeout(r, this.config.samplingIntervalMs || 5000));
          continue;
        }
      } else {
        effectiveMax = this.config.maxParallelTasks;
      }

      if (effectiveMax <= 0) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }

      const dispatchLimit = Math.min(effectiveMax, this.config.maxParallelTasks);
      let dispatched = 0;
      let blockedByGovernance = 0;
      for (const { task, spec } of runnable) {
        if (fail || active.size >= dispatchLimit) break;

        // ── M4: G2 Execution Gate (only when governance enabled) ──
        if (this.config.governanceEnabled) {
          const g2Check = await checkG2Approvable(this.store, runId, task.id);
          if (!g2Check.approvable) {
            console.log('[Scheduler] G2 blocked task ' + task.id + ' (' + g2Check.pendingDecisions.length + ' pending)');
            blockedByGovernance++;
            continue;
          }

          // Token budget pre-check for attempt — skip for worker_completed (Pi already ran)
          const lat = await this.store.getLatestAttempt(task.id);
          if (!lat || lat.status !== 'worker_completed') {
            const estTokens = estimatePiWorkerTokens(spec.goal.length, spec.estimatedWritePaths.length);
            const budgetCheck = await preCheckBudget(this.store, runId, 'pi_attempt', estTokens.total);
            if (!budgetCheck.allowed) {
              console.log('[Scheduler] Token budget exceeded for task ' + task.id + ': ' + budgetCheck.reason);
              await createG2Approval(this.store, runId, task.id, 'run_budget', budgetCheck.reason || 'token_budget_exceeded');
              blockedByGovernance++;
              continue;
            }
          }
        }

        const latest = await this.store.getLatestAttempt(task.id);
        if (!latest || latest.status !== 'worker_completed') {
          const lockPaths = this.lockPathsFor(spec);
          const lockResult = await this.store.acquirePathLocksAtomic({ runId, taskId: task.id, filePaths: lockPaths, lockType: 'exclusive' });
          if (!lockResult.acquired) {
            await this.store.createEvent({
              id: this.nextEventId(runId, 'ev-lock-blocked'), runId, stageId: stage.id, taskId: task.id,
              eventType: 'path_lock_blocked',
              eventData: { reason: 'path_lock_unavailable', conflicts: lockResult.conflicts.length, violations: lockResult.violations },
            }).catch(() => {});
            continue;
          }
        }
        // Rolling pool: refill the freed slot as soon as any task settles.
        const taskPromise = this.attemptRunner.execute({
          taskId: task.id, spec, stage, runId, reviewBase: base, worktreeManager: wtm, scopeValidator: dv,
        })
          .then(() => ({ taskId: task.id }))
          .catch(async (err) => {
            // AttemptRunner already handled worker failures. An error escaping
            // its cleanup must stop integration without undoing an approval.
            fail = true;
            const errMsg = err instanceof Error ? err.message : String(err);
            console.error('[Scheduler] Attempt cleanup failed for task ' + task.id + ': ' + errMsg);
            const errNow = new Date().toISOString();
            try {
              await this.recordStagePause({
                runId, stageId: stage.id, taskId: task.id,
                reasonCode: 'exec_task_pool_rejection',
                eventData: { message: errMsg }, createdAt: errNow,
              });
              await this.store.createEvent({
                id: this.nextEventId(runId, 'ev-pool-rejection-task'),
                runId, stageId: stage.id, taskId: task.id,
                eventType: 'error',
                eventData: { reason: 'exec_task_pool_rejection', message: errMsg, taskId: task.id },
              });
            } catch { /* best-effort */ }
            return { taskId: task.id, error: errMsg };
          });
        const tracked = taskPromise.finally(() => { active.delete(task.id); });
        active.set(task.id, tracked);
        dispatched++;
      }

      // If all runnable tasks are blocked by governance, pause stage and exit
      if (blockedByGovernance > 0 && dispatched === 0 && active.size === 0) {
        console.log('[Scheduler] All tasks blocked by governance. Pausing stage ' + stage.stageNumber + '.');
        const pending = await this.store.getPendingApprovals(runId);
        const dedicated = pending[0] ?? null;
        await this.recordStagePause({
          runId, stageId: stage.id, reasonCode: 'governance_blocked',
          category: dedicated?.decisionType === 'run_budget' ? 'budget' : 'product_decision',
          requiredApprovalType: dedicated?.decisionType ?? 'product_decision',
          decisionId: dedicated?.id ?? null,
          eventData: { blockedTasks: blockedByGovernance },
        });
        return false;
      }

      if (active.size > 0) {
        const result = await Promise.race([...active.values()]);
        if (result.error) {
          await this.store.createEvent({
            id: this.nextEventId(runId, 'ev-pool-rejection'),
            runId, stageId: stage.id,
            eventType: 'error',
            eventData: { reason: 'exec_task_rejection', message: result.error, taskId: result.taskId },
          }).catch(() => {});
        }
      }
    }

    if (fail) {
      await Promise.allSettled(active.values());
      return false;
    }
    let allOk = true;
    let hasMergeBlocked = false;
    for (const t of tasks) {
      const l = await this.store.getLatestAttempt(t.id);
      // Accept both approved and review_skipped as "ready for integration"
      if (!l || (l.status !== 'approved' && l.status !== 'review_skipped')) { allOk = false; break; }
      // Also check current task status: merge_blocked tasks cannot be integrated again
      const ct = await this.store.getTask(t.id);
      if (ct?.status === 'merge_blocked') { hasMergeBlocked = true; }
    }
    if (hasMergeBlocked) {
      // merge_blocked is deliberately NOT auto-retriable: a blocked merge means a
      // human must look. But it must not become an inescapable state either —
      // when the target already contains the reviewed tree, the obstruction is
      // gone and the only thing left is state convergence. That case is proven
      // from Git + the existing batch (never re-reviewed, never re-merged);
      // anything else records a PauseRecord so the stage never sits in a
      // running half-state with nothing to act on.
      const converged = await this.integrationCoordinator.tryConvergePreMergedBlockedStage(stage, runId, wtm, base);
      if (converged.outcome === 'converged') return true;
      console.log('[Scheduler] Stage has merge_blocked task(s); integration blocked: ' + converged.reason);
      await this.recordStagePause({
        runId, stageId: stage.id, reasonCode: 'merge_blocked_tasks_block_integration',
        category: 'integration',
        eventData: {
          blockedTaskIds: tasks.filter((t) => t.id).map((t) => t.id),
          preMergedConvergenceRejectedBecause: converged.reason,
        },
        createdAt: new Date().toISOString(),
      });
      return false;
    }
    if (allOk) return this.integrate(stage, runId, wtm, base);
    console.log('[Scheduler] Stage incomplete: not all tasks approved.');
    await this.recordStagePause({
      runId, stageId: stage.id, reasonCode: 'stage_incomplete_not_all_approved',
      category: 'quality', createdAt: new Date().toISOString(),
    });
    return false;
  }

  /** Thin orchestration seam retained for characterization tests. */
  private async integrate(
    stage: StageRecord,
    runId: string,
    worktrees: WorktreeManager,
    base: string,
  ): Promise<boolean> {
    return this.integrationCoordinator.integrate(stage, runId, worktrees, base);
  }

  private async releaseLocks(taskId: string, runId: string): Promise<void> {
    const now = new Date().toISOString();
    for (const lock of await this.store.getActiveLocksForRun(runId)) {
      if (lock.taskId === taskId && !await this.store.releasePathLock(lock.id, now)) {
        throw new Error('Path lock release failed: ' + lock.id);
      }
    }
  }
}
