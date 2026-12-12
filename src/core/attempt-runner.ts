import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SqliteStateStore } from '../state/sqlite-store.js';
import type { StateStore } from '../state/state-store.js';
import type { AttemptRecord, StructuredTaskSpec } from '../types/m2-types.js';
import type { WorkerResult } from '../types/protocol.js';
import { buildImplementationPrompt, canonicalJson, sha256 } from './attempt-prompt.js';
import type { ExecutionModeConfig } from './execution-mode.js';
import { prepareIntWorktreeDeps } from './int-deps.js';
import { invokePi } from './pi-invocation.js';
import { PostWorkerHandler, type PostWorkerHooks, type PostWorkerInput } from './post-worker-handler.js';
import { autoAdoptVerifiableCommitEvidence } from './recovery.js';
import { verifyResumeEvidence } from './resume-evidence.js';
import type { SchedulerConfig } from './stage-scheduler.js';
import { postCheckBudget } from './token-budget.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * When a WorkerResult already requires a product decision, the token post-check
 * must persist only its audit event. The product_decision PauseRecord stays the
 * unique active pause; a token-budget pause can be raised separately after the
 * product decision is resolved.
 */
export function shouldCreateTokenBudgetPause(
  postBudgetExceeded: boolean,
  productDecisionRequired: boolean,
): boolean {
  return postBudgetExceeded && !productDecisionRequired;
}

type TaskInput = Pick<PostWorkerInput,
  'runId' | 'stage' | 'taskId' | 'spec' | 'reviewBase' | 'worktreeManager' | 'scopeValidator'>;

interface AttemptHooks extends PostWorkerHooks {
  getAttemptDiffBase(runId: string, attemptId: string, fallback: string): Promise<string>;
  lockPathsFor(spec: StructuredTaskSpec, observedPaths?: string[]): string[];
  releaseLocks(taskId: string, runId: string): Promise<void>;
}

interface AttemptIds {
  runId: string;
  stageId: string;
  taskId: string;
  attemptId: string;
}

interface Workspace {
  ids: AttemptIds;
  worktreePath: string;
  branchName: string;
  diffBaseCommit: string;
  attemptStartedAt: string;
}

interface WorkerOutcome {
  workerResult: WorkerResult | null;
  pid: number | null;
  rawLogPath?: string;
  errorMessage?: string;
}

// A paused worker_completed attempt keeps its locks for verified resume.
type Preparation = PostWorkerInput | 'keep-locks' | undefined;

export class AttemptRunner {
  private readonly postWorker: PostWorkerHandler;

  constructor(
    private readonly store: StateStore,
    private readonly config: SchedulerConfig,
    private readonly mode: ExecutionModeConfig,
    private readonly hooks: AttemptHooks,
  ) {
    this.postWorker = new PostWorkerHandler(store, config, mode, hooks);
  }

  async execute(task: TaskInput): Promise<void> {
    const { runId, stage, taskId } = task;
    let keepLocks = false;
    try {
      const previous = await this.store.getLatestAttempt(taskId);
      const ready = previous?.status === 'worker_completed'
        ? await this.resume(task, previous)
        : await this.start(task, previous);
      if (ready === 'keep-locks') keepLocks = true;
      else if (ready) keepLocks = await this.postWorker.handle(ready) === 'keep-locks';
    } catch (err) {
      // P0-3: Unified exception boundary — prevent unhandled rejections from
      // silently breaking retry logic and leaving locks held indefinitely.
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error('[Scheduler] Unhandled exception in execTask for task ' + taskId + ': ' + errMsg);
      const errNow = new Date().toISOString();
      try {
        const latest = await this.store.getLatestAttempt(taskId);
        if (latest && !['approved', 'failed', 'interrupted', 'canceled'].includes(latest.status)) {
          await this.store.updateAttemptStatus(latest.id, 'failed', errNow);
          await this.store.updateAttemptResult(latest.id, { exitReason: 'exception: ' + errMsg, stoppedAt: errNow });
        }
        const taskAfterError = await this.store.getTask(taskId);
        if (taskAfterError && !['merged', 'failed', 'canceled', 'rejected'].includes(taskAfterError.status)) {
          await this.store.updateTaskStatus(taskId, 'rework_required', errNow);
        }
        await this.store.createEvent({
          id: this.hooks.nextEventId(runId, 'ev-exception'),
          runId, stageId: stage.id, taskId: taskId,
          eventType: 'error',
          eventData: { reason: 'exec_task_exception', message: errMsg },
        });
      } catch { /* best-effort */ }
    } finally {
      if (!keepLocks) {
        // Retry once on transient failure. A persistent failure reaches the pool's pause handler.
        try { await this.hooks.releaseLocks(taskId, runId); }
        catch { await this.hooks.releaseLocks(taskId, runId); }
      }
    }
  }

  private async beginTaskAttempt(taskId: string, updatedAt: string): Promise<void> {
    let task = await this.store.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found before attempt dispatch`);
    if (task.status === 'pending' || task.status === 'rework_required') {
      const readied = await this.store.updateTaskStatus(taskId, 'ready', updatedAt);
      if (!readied) throw new Error(`Task ${taskId} could not transition to ready`);
      task = await this.store.getTask(taskId);
    }
    if (task?.status === 'running') return;
    if (task?.status !== 'ready' && task?.status !== 'waiting_decision') {
      throw new Error(`Task ${taskId} cannot start an attempt from ${String(task?.status ?? 'missing')}`);
    }
    const started = await this.store.updateTaskStatus(taskId, 'running', updatedAt);
    if (!started) throw new Error(`Task ${taskId} attempt dispatch lost status CAS`);
  }

  private async prepareWorkspace(task: TaskInput, previous: AttemptRecord | null): Promise<Workspace | undefined> {
    const { runId, stage, taskId, spec, reviewBase, worktreeManager } = task;
    await this.beginTaskAttempt(taskId, new Date().toISOString());
    const attemptNumber = (previous?.attemptNumber ?? 0) + 1;
    const attemptId = `${runId}-att-${taskId}-a${attemptNumber}`;
    const ids = { runId, stageId: stage.id, taskId, attemptId };
    const suffix = `${runId}/${taskId}/a${attemptNumber}`;
    const branchName = 'brainctl/' + suffix;
    const relativePath = this.config.worktreeBaseDir + '/' + suffix;
    const worktreePath = resolve(this.config.projectRoot, relativePath);
    for (const dir of [this.config.sessionDir, this.config.logDir]) {
      mkdirSync(resolve(this.config.projectRoot, dir), { recursive: true });
    }

    await this.store.createAttempt({ id: attemptId, taskId, stageId: stage.id, attemptNumber, status: 'running' });
    const now = new Date();
    await this.store.createEvent({
      id: this.hooks.nextEventId(runId, 'ev-attempt-dispatch-lease'), ...ids,
      eventType: 'attempt_dispatch_lease',
      eventData: {
        ownerId: `${runId}:${attemptId}`, heartbeatAt: now.toISOString(),
        leaseExpiresAt: new Date(now.getTime() + this.config.workerTimeoutMs + 60_000).toISOString(),
      },
    });

    // Retain paid progress on rework and interruption, and the original cumulative diff base.
    let checkpoint: { branch: string; base: string } | undefined;
    if (previous?.branchName && ['failed', 'rework_required', 'interrupted'].includes(previous.status)) {
      try {
        git(this.config.projectRoot, ['rev-parse', '--verify', '--end-of-options', 'refs/heads/' + previous.branchName]);
        checkpoint = { branch: previous.branchName, base: await this.hooks.getAttemptDiffBase(runId, previous.id, reviewBase) };
      } catch { /* A missing branch falls back to the stage base. */ }
    }
    try {
      worktreeManager.createBranch(branchName, checkpoint?.branch ?? reviewBase);
      worktreeManager.createWorktree(branchName, relativePath);
    } catch (error) {
      const stoppedAt = new Date().toISOString();
      await this.store.updateAttemptStatus(attemptId, 'failed', stoppedAt);
      await this.store.updateTaskStatus(taskId, 'rework_required', stoppedAt);
      const message = error instanceof Error ? error.message : String(error);
      await this.store.updateAttemptResult(attemptId, { exitReason: 'wt_fail: ' + message, stoppedAt, worktreePath, branchName });
      return;
    }

    // Use a run-local dependency copy shared with integration, never the main checkout's node_modules.
    try {
      prepareIntWorktreeDeps({ projectRoot: this.config.projectRoot, runId, worktreePath });
    } catch (error) {
      console.warn('[Scheduler] Task worktree deps provisioning failed:', error instanceof Error ? error.message : String(error));
    }
    const attemptStartedAt = new Date().toISOString();
    await this.store.updateAttemptResult(attemptId, { worktreePath, branchName, startedAt: attemptStartedAt });
    if (!await this.mergeDependencies(ids, spec, worktreePath)) return;
    const diffBaseCommit = checkpoint?.base ?? git(worktreePath, ['rev-parse', 'HEAD']);
    await this.store.createEvent({
      id: this.hooks.nextEventId(runId, 'ev-task-diff-base'), ...ids,
      eventType: 'task_diff_base_captured', eventData: { diffBaseCommit },
    });
    if (checkpoint) {
      await this.store.createEvent({
        id: this.hooks.nextEventId(runId, 'ev-retry-branch-reused'), ...ids,
        eventType: 'retry_branch_reused',
        eventData: { previousAttemptId: previous?.id, previousBranch: checkpoint.branch },
      });
    }
    return { ids, worktreePath, branchName, diffBaseCommit, attemptStartedAt };
  }

  private async mergeDependencies(ids: AttemptIds, spec: StructuredTaskSpec, worktreePath: string): Promise<boolean> {
    for (const dependencyId of spec.dependencies) {
      const dependency = await this.store.getLatestAttempt(dependencyId);
      let message: string | undefined;
      if (dependency?.branchName && ['approved', 'review_skipped'].includes(dependency.status)) {
        try {
          git(worktreePath, ['merge', '--no-ff', '--no-edit', '--', dependency.branchName]);
          continue;
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
      }
      const reasonCode = message === undefined ? 'dependency_baseline_unavailable' : 'dependency_baseline_conflict';
      const now = new Date().toISOString();
      await this.store.updateAttemptStatus(ids.attemptId, 'failed', now);
      await this.store.updateTaskStatus(ids.taskId, 'waiting_decision', now);
      await this.store.updateAttemptResult(ids.attemptId, { exitReason: reasonCode + ':' + dependencyId, stoppedAt: now });
      await this.hooks.recordStagePause({
        ...ids, reasonCode, category: message === undefined ? undefined : 'integration',
        eventData: { dependencyId, message }, createdAt: now,
      });
      return false;
    }
    return true;
  }

  private async runWorker(
    workspace: Workspace, spec: StructuredTaskSpec, previousAttempt: AttemptRecord | null,
  ): Promise<WorkerOutcome | undefined> {
    const { ids, branchName, worktreePath, diffBaseCommit, attemptStartedAt } = workspace;
    const { runId, taskId, attemptId } = ids;
    const { config, store, hooks } = this;
    const { nextEventId } = hooks;
    const stoppedAt = new Date().toISOString();
    const real = config.allowRealWorker;
    const spawnGate = real ? config.privacyService?.canSpawnRealProvider() : undefined;
    if (spawnGate && !spawnGate.allowed) {
      console.error('[Scheduler] Real Pi spawn blocked: ' + spawnGate.reason);
      await store.updateAttemptStatus(attemptId, 'failed', stoppedAt);
      await store.updateTaskStatus(taskId, 'waiting_decision', stoppedAt);
      await store.updateAttemptResult(attemptId, { exitReason: 'privacy_gate_blocked: ' + spawnGate.reason, stoppedAt });
      await hooks.recordCostPause({ ...ids, provider: 'pi', reason: 'privacy_gate_blocked' });
      return;
    }

    // Both real and simulated attempts must persist provenance before executing.
    let implementationPrompt: string;
    try {
      const built = real
        ? await buildImplementationPrompt({
          store, config, mode: this.mode.mode, nextEventId, spec, worktreePath,
          previousAttempt, diffBaseCommit, runId, stageId: ids.stageId, attemptId,
        })
        : { prompt: canonicalJson(spec), taskPacketHash: '' };
      implementationPrompt = built.prompt;
      const implementationPromptHash = sha256(implementationPrompt);
      await store.recordAttemptProvenance({
        ...ids, baseCommit: diffBaseCommit, expectedBranch: branchName, expectedWorktree: worktreePath,
        taskPacketHash: real ? built.taskPacketHash : implementationPromptHash, implementationPromptHash,
        workerId: (real ? 'bc-' : 'fake-') + attemptId, sessionId: `${runId}:${attemptId}${real ? '' : ':fake'}`,
      });
    } catch (error) {
      const reason = real ? 'prompt_build_failed_before_spawn' : 'provenance_persist_failed_before_fake_worker';
      const message = error instanceof Error ? error.message : String(error);
      await store.updateAttemptStatus(attemptId, 'failed', stoppedAt);
      await store.updateTaskStatus(taskId, 'waiting_decision', stoppedAt);
      await store.updateAttemptResult(attemptId, { exitReason: reason + ': ' + message, stoppedAt });
      if (!real) {
        await hooks.recordStagePause({
          ...ids, reasonCode: 'provenance_persist_failed', category: 'recovery', createdAt: stoppedAt,
        });
      }
      return;
    }
    if (!real) {
      console.log('[Scheduler] FAKE mode: attempt ' + attemptId + ' using fakeWorkerResult (not a real Pi).');
      const workerResult = config.fakeWorkerResult ?? {
        taskId, status: 'completed', summary: 'fake', filesChanged: [], checks: [], scopeViolations: [], risks: [],
        unresolvedQuestions: [], productDecisionRequired: false, tokenUsage: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0 },
      };
      return { workerResult, pid: null, errorMessage: 'fake_ok' };
    }

    // Only injected runners with no budget skip reservation. Real Pi must always reserve.
    const costGate = config.piProcessRunner && !config.costBudget
      ? { allowed: true, reservationId: null, ownerId: null }
      : await hooks.reserveProviderCost({ ...ids, callType: 'pi_worker', callId: attemptId, provider: 'pi' });
    if (!costGate.allowed) {
      const reason = costGate.reason || 'cost_budget_exceeded';
      console.error('[Scheduler] Real Pi spawn blocked by cost gate: ' + reason);
      await store.updateAttemptStatus(attemptId, 'interrupted', stoppedAt);
      await store.updateTaskStatus(taskId, 'rework_required', stoppedAt);
      await store.updateAttemptResult(attemptId, { exitReason: reason, stoppedAt });
      await hooks.recordCostPause({ ...ids, provider: 'pi', reason, remaining: costGate.remaining });
      return;
    }
    return invokePi({
      store, config, ids, spec, worktreePath, implementationPrompt, attemptStartedAt, costGate,
      signal: hooks.getAbortSignal(), nextEventId,
    });
  }

  private async start(task: TaskInput, previous: AttemptRecord | null): Promise<Preparation> {
    const workspace = await this.prepareWorkspace(task, previous);
    if (!workspace) return;
    const outcome = await this.runWorker(workspace, task.spec, previous);
    if (!outcome) return;
    const { ids, worktreePath, branchName, diffBaseCommit } = workspace;
    const { runId, stageId, taskId, attemptId } = ids;
    const { workerResult, pid, errorMessage: exitReason, rawLogPath } = outcome;
    const stoppedAt = new Date().toISOString();
    if (!workerResult) return this.missingResult(ids, stoppedAt, outcome);
    if (await this.hooks.stopIfCanceled(runId, stageId, taskId, attemptId, 'after_worker')) return;

    // ── M4: Post-check after Pi worker (adapter already wrote estimate/confirmed/unavailable) ──
    // MUST be awaited to prevent race. On exceeded: save Pi results as worker_completed,
    // pause stage, and return WITHOUT proceeding to quality gate or Codex review.
    let tokenPaused = false;
    if (this.config.governanceEnabled) {
      const postActual = workerResult.tokenUsage
        ? workerResult.tokenUsage.inputTokens + workerResult.tokenUsage.outputTokens + (workerResult.tokenUsage.cacheHitTokens || 0)
        : 0;
      const pc = await postCheckBudget(this.store, runId, 'pi_attempt', postActual).catch(() => null);
      if (pc && pc.exceeded) {
        console.log('[Scheduler] Token budget exceeded after Pi task ' + taskId + ': ' + pc.remaining + '/' + pc.limit);
        await this.store.createEvent({
          id: this.hooks.nextEventId(runId, 'ev-token-exceeded'), ...ids,
          eventType: 'token_budget_exceeded',
          eventData: { policyType: 'pi_attempt', remaining: pc.remaining, limit: pc.limit },
        });
        if (shouldCreateTokenBudgetPause(true, workerResult.productDecisionRequired === true)) {
          await this.hooks.recordStagePause({
            ...ids,
            reasonCode: 'token_budget_exceeded', category: 'budget',
            requiredApprovalType: 'run_budget', eventData: { policyType: 'pi_attempt' },
          });
          tokenPaused = true;
        }
      }
    }

    // Persist Pi results BEFORE checking for hard pause
    await this.store.updateAttemptResult(attemptId, {
      piPid: pid ?? undefined,
      stoppedAt,
      promptHash: this.config.allowRealWorker ? null : 'fake',
      workerResultJson: JSON.stringify(workerResult),
      exitReason: exitReason || 'unknown',
      rawLogPath: rawLogPath || null,
    });
    // ── P0-3: Check for non-retriable worker results ──
    if (workerResult.productDecisionRequired) {
      await this.store.updateAttemptStatus(attemptId, 'rework_required', stoppedAt);
      await this.store.updateTaskStatus(taskId, 'waiting_decision', stoppedAt);
      await this.store.updateAttemptResult(attemptId, { exitReason: 'product_decision: ' + (exitReason || 'product_decision_required') });
      await this.hooks.recordStagePause({
        ...ids,
        reasonCode: 'product_decision_required', category: 'product_decision',
        requiredApprovalType: 'product_decision',
        eventData: { unresolvedQuestions: workerResult.unresolvedQuestions }, createdAt: stoppedAt,
      });
      return;
    }
    if (workerResult.status === 'blocked' || workerResult.status === 'needs_decision') {
      await this.store.updateAttemptStatus(attemptId, 'failed', stoppedAt);
      await this.store.updateTaskStatus(taskId, 'waiting_decision', stoppedAt);
      await this.store.updateAttemptResult(attemptId, { exitReason: 'blocked: ' + workerResult.status });
      await this.store.createEvent({
        id: this.hooks.nextEventId(runId, 'ev-worker-blocked'), ...ids,
        eventType: 'attempt_failed',
        eventData: { reason: 'worker_blocked', workerStatus: workerResult.status },
      });
      await this.hooks.recordStagePause({
        ...ids,
        reasonCode: 'worker_blocked', category: 'product_decision', createdAt: stoppedAt,
      });
      return;
    }
    if (workerResult.status === 'failed' || workerResult.status === 'scope_violation') {
      await this.store.updateAttemptStatus(attemptId, 'failed', stoppedAt);
      await this.store.updateTaskStatus(taskId, workerResult.status === 'scope_violation' ? 'waiting_decision' : 'rework_required', stoppedAt);
      return;
    }
    await this.store.updateAttemptStatus(attemptId, 'worker_completed', stoppedAt);
    await this.store.updateTaskStatus(taskId, 'worker_completed', stoppedAt);
    if (tokenPaused) return 'keep-locks';
    return {
      ...task, source: 'fresh', attemptId, workerResult, branchName, worktreePath, timestamp: stoppedAt,
      changedFiles: task.worktreeManager.getChangedFiles(worktreePath, diffBaseCommit),
    };
  }

  private async resume(task: TaskInput, attempt: AttemptRecord): Promise<Preparation> {
    const { runId, stage, taskId, spec, worktreeManager } = task;
    const { id: attemptId, worktreePath, branchName } = attempt;
    const ids = { runId, stageId: stage.id, taskId, attemptId };
    const timestamp = new Date().toISOString();
    console.log('[Scheduler] Resuming from worker_completed for attempt ' + attemptId + ' (skipping Pi re-execution).');
    let workerResult: WorkerResult | null = null;
    try {
      if (attempt.workerResultJson) workerResult = JSON.parse(attempt.workerResultJson);
    } catch { /* Missing or malformed output requires independent commit evidence. */ }
    if (!workerResult) return this.missingResult(ids, timestamp, undefined, attempt);
    if (!worktreePath || !existsSync(worktreePath)) {
      await this.store.updateAttemptStatus(attemptId, 'failed', timestamp);
      await this.store.updateTaskStatus(taskId, 'waiting_decision', timestamp);
      await this.store.updateAttemptResult(attemptId, { exitReason: 'resume: worktree missing: ' + worktreePath });
      return;
    }

    const evidence = await verifyResumeEvidence({
      store: this.store, runId, spec, worktrees: worktreeManager, attempt, workerResult,
      lockPathsFor: this.hooks.lockPathsFor,
      getDiffBase: () => this.hooks.getAttemptDiffBase(runId, attemptId, task.reviewBase),
    });
    if (!evidence.ok) {
      const { reasonCode, eventData } = evidence;
      await this.store.updateAttemptResult(attemptId, { exitReason: reasonCode + ': ' + eventData.detail });
      await this.hooks.recordStagePause({
        ...ids, reasonCode, category: 'recovery', eventData, createdAt: new Date().toISOString(),
      });
      console.log('[Scheduler] Resume paused for attempt ' + attemptId + ': ' + reasonCode + ' (' + eventData.detail + ').');
      return;
    }
    return {
      ...task, source: 'resume', attemptId, workerResult, branchName: branchName!, worktreePath, timestamp,
      changedFiles: evidence.changedFiles, effectiveAllowedPaths: evidence.effectiveAllowedPaths,
      recoveryExpansionApproved: evidence.recoveryExpansionApproved,
    };
  }

  /** Never fabricate a successful worker result. Only adopt an independently verified commit. */
  private async missingResult(
    ids: AttemptIds, stoppedAt: string, outcome?: WorkerOutcome, saved?: AttemptRecord,
  ): Promise<'keep-locks' | undefined> {
    const { runId, taskId, attemptId } = ids;
    const auto = await autoAdoptVerifiableCommitEvidence({
      store: this.store as SqliteStateStore, attemptId, projectRoot: this.config.projectRoot,
      worktree: saved?.worktreePath ?? undefined, branch: saved?.branchName ?? undefined,
    });
    if (auto.adopted) {
      console.log('[Scheduler] Auto-adopted verifiable worktree commit for attempt ' + attemptId + ': ' + auto.commit + ' — resume to continue review → integration → merge.');
      return 'keep-locks';
    }
    await this.store.updateAttemptStatus(attemptId, 'failed', stoppedAt);
    await this.store.updateTaskStatus(taskId, 'waiting_decision', stoppedAt);
    if (!outcome) {
      await this.store.updateAttemptResult(attemptId, { exitReason: 'resume: workerResult missing' });
      return;
    }
    const detail = outcome.errorMessage || 'Pi did not return a valid WorkerResult';
    await this.store.updateAttemptResult(attemptId, {
      piPid: outcome.pid, stoppedAt, exitReason: 'worker_result_missing: ' + detail,
      rawLogPath: outcome.rawLogPath || null, promptHash: null, workerResultJson: null,
    });
    await this.store.createEvent({
      id: this.hooks.nextEventId(runId, 'ev-wr-missing'), ...ids, eventType: 'attempt_failed',
      eventData: { reason: 'worker_result_missing', pid: outcome.pid },
    });
    await this.hooks.recordStagePause({
      ...ids, reasonCode: 'worker_result_missing_recovery_available', category: 'recovery', createdAt: stoppedAt,
    });
    console.log('[Scheduler] Auto evidence adoption unavailable for attempt ' + attemptId + ': ' + (auto.reason ?? 'unknown'));
  }
}
