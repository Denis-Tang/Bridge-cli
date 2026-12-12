// ── M3 Status Snapshot Builder ──────────────────────────────────────────
// Builds StatusSnapshot from StateStore + ResourceSampler for CLI output

import { execFileSync } from 'node:child_process';
import type { StateQueryStore, RunRecord, TaskRecord } from '../state/state-store.js';
import type { ResourceSampler } from '../types/m3-types.js';
import { computeBudget, deriveHardCap } from '../types/m3-types.js';
import type {
  StatusSnapshot,
  GovernanceSnapshot,
  SystemSnapshot,
  RunSnapshot,
  RunProgressSnapshot,
  ResumeSnapshot,
  StageSnapshot,
  TaskSnapshot,
  AttemptSnapshot,
  IntegrationSnapshot,
  LockSnapshot,
  EventSnapshot,
  ReviewSnapshot,
} from '../types/m3-types.js';
import type { StructuredTaskSpec, EventRecord, StageRecord, AttemptRecord, PathLockRecord } from '../types/m2-types.js';
import { getGovernanceConfig, isDisposableProject, resetGovernanceConfigCache } from './decision-gate.js';
import { resolveIntegrationTargetBranch } from './reconciliation/target-branch-resolver.js';

export interface BuildSnapshotOptions {
  store: StateQueryStore;
  sampler: ResourceSampler;
  userMaxParallel: number;
  dbPath?: string;
}

/**
 * Build a complete StatusSnapshot for status --json output.
 * When runId is provided, includes only that run's details.
 * When runId is null, includes all recent runs in summary form.
 */
export async function buildStatusSnapshot(
  options: BuildSnapshotOptions,
  runId?: string | null,
): Promise<StatusSnapshot> {
  const { store, sampler, userMaxParallel } = options;
  const timestamp = new Date().toISOString();

  const system = await sampleSystem(sampler, userMaxParallel);
  const selected = runId ? await store.getRun(runId) : null;
  const governance: GovernanceSnapshot = { enabled: false, pendingApprovals: 0 };
  if (selected || !runId) {
    resetGovernanceConfigCache();
    governance.enabled = getGovernanceConfig(selected?.projectRoot ?? process.cwd()).enabled;
  }

  const runs: RunSnapshot[] = [];
  const records = selected ? [selected] : runId ? [] : await store.listRecentRuns();
  for (const run of records) {
    const stages = await store.listStages(run.id);
    const pending = (selected && governance.enabled) || stages.some(stage => stage.status === 'paused')
      ? await store.getPendingApprovals(run.id)
      : [];
    if (selected && governance.enabled) governance.pendingApprovals = pending.length;
    const actions = await readRunActions(store, run, stages, pending.length, options.dbPath);
    runs.push(await buildRunSnapshot(store, run, stages, actions));
  }

  return { timestamp, system, governance, runs };
}

export async function sampleSystem(sampler: ResourceSampler, userMaxParallel: number): Promise<SystemSnapshot> {
  try {
    const sample = await sampler.sample();
    const hardCap = deriveHardCap(sample.cpu.cores);
    const budget = computeBudget(sample, userMaxParallel, hardCap);
    return {
      cpu: sample.cpu,
      memory: sample.memory,
      piProcesses: { activeCount: sample.piCount, hardCap },
      budget: {
        current: budget.current,
        userMax: budget.userMax,
        dispatchPaused: budget.dispatchPaused,
        pauseReason: budget.pauseReason,
      },
      sampled: true,
      degraded: sample.degraded,
      degradeReason: sample.degradeReason,
    };
  } catch {
    // Sampling failed completely → safe degrade
    return {
      cpu: { usagePercent: 0, cores: 0 },
      memory: { totalMb: 0, usedMb: 0, freeMb: 0, usagePercent: 0 },
      piProcesses: { activeCount: 0, hardCap: 2 },
      budget: { current: 1, userMax: userMaxParallel, dispatchPaused: false, pauseReason: 'sampling_failed' },
      sampled: false,
      degraded: true,
      degradeReason: 'sampling_exception',
    };
  }
}

export function summarizeProgress(tasks: TaskRecord[], stages: StageRecord[]): RunProgressSnapshot {
  return {
    totalTasks: tasks.length,
    mergedTasks: tasks.filter(t => t.status === 'merged').length,
    workerCompletedTasks: tasks.filter(t => t.status === 'worker_completed').length,
    approvedTasks: tasks.filter(t => t.status === 'approved').length,
    totalStages: stages.length,
    completedStages: stages.filter(s => s.status === 'completed').length,
  };
}

// Historical pause events remain on the timeline. Only a single active pause
// belonging to this run can supply a confirmation ID.
export async function readRunPause(store: StateQueryStore, run: RunRecord, stages: StageRecord[]) {
  const paused = stages.filter(stage => stage.status === 'paused');
  const record = paused.length === 1 && (run.status === 'running' || run.status === 'waiting_decision')
    ? await store.getActivePauseForStage(paused[0].id) : null;
  const pause = record && record.runId === run.id && record.stageId === paused[0].id && !record.resolvedAt
    ? record : null;
  return { pause, pausedCount: paused.length };
}

export async function readRunActions(
  store: StateQueryStore, run: RunRecord, stages: StageRecord[], pendingCount: number, dbPath?: string,
) {
  const { pause, pausedCount } = await readRunPause(store, run, stages);
  const resume: ResumeSnapshot | null = pause ? {
    recoverable: pause.recoverable,
    requiredApprovalType: pause.requiredApprovalType,
    decisionId: pause.decisionId,
    pendingApprovals: pendingCount,
    requiresRealProjectAuthorization: !isDisposableProject(run.projectRoot),
    requiresDecisionNote: pause.requiredApprovalType === 'product_decision',
  } : null;
  let nextAction: string | null = null;
  // Dashboard offers one-click copying, so never embed approval flags or shell syntax.
  const safeId = /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/;
  if (pause?.recoverable && !pause.requiredApprovalType && !pendingCount
      && safeId.test(run.id) && safeId.test(pause.id)
      && (!dbPath || /^[\p{L}\p{N} _.:~/\\-]+$/u.test(dbPath))) {
    nextAction = `brainctl resume ${run.id} --confirm-pause ${pause.id}${dbPath ? ` --db "${dbPath}"` : ''}`;
  }
  return { pause, pausedCount, resume, nextAction };
}

async function buildRunSnapshot(
  store: StateQueryStore, run: RunRecord, stages: StageRecord[], actions: Awaited<ReturnType<typeof readRunActions>>,
): Promise<RunSnapshot> {
  const events = await store.listEvents(run.id);
  const allTasks = await store.listTasks(run.id);
  const locks = await store.getActiveLocksForRun(run.id);
  const stageSnapshots: StageSnapshot[] = [];
  for (const stage of stages) {
    stageSnapshots.push(await buildStageSnapshot(store, stage, allTasks, locks, events));
  }

  const eventSnapshots: EventSnapshot[] = events.slice(-20).reverse().map((ev) => ({
    timestamp: ev.createdAt,
    type: ev.eventType,
    summary: eventSummary(ev),
  }));
  const cost = await readRunCost(store, run.id);
  return {
    id: run.id,
    projectRoot: run.projectRoot,
    status: run.status,
    requestText: run.encryptedRequestText ? '[ENCRYPTED]' : (run.requestText || '').substring(0, 120),
    createdAt: run.createdAt,
    finishedAt: run.finishedAt || null,
    stages: stageSnapshots,
    progress: summarizeProgress(allTasks, stages),
    pauseId: actions.pause?.id ?? null,
    pausedReason: actions.pause?.reasonCode ?? null,
    resume: actions.resume,
    nextAction: actions.nextAction,
    cost,
    events: eventSnapshots,
  };
}

function eventSummary(event: EventRecord): string {
  if (!event.eventDataJson) return '';
  try {
    const data = JSON.parse(event.eventDataJson);
    if (event.eventType !== 'stage_paused') return JSON.stringify(data);
    // Pause events can include provider diagnostics and private evidence.
    const { pauseId, reason, category, recoverable, requiredApprovalType, decisionId } = data;
    return JSON.stringify({ pauseId, reason, category, recoverable, requiredApprovalType, decisionId });
  } catch {
    return event.eventType === 'stage_paused' ? '' : event.eventDataJson;
  }
}

export function displayExitReason(reason: string | null): string | null {
  return reason?.startsWith('reviewer_unavailable:') ? 'reviewer_unavailable' : reason;
}

export async function readRunCost(store: StateQueryStore, runId: string): Promise<RunSnapshot['cost']> {
  const costEntries = await store.listCostReservations?.(runId);
  if (!costEntries?.length) return null;
  const latest = costEntries[costEntries.length - 1];
  // written_off is an explicit release of the budget: it must NOT count as
  // committed (distinct from released which proves no money was spent).
  const committed = costEntries.reduce((sum, entry) => sum + (entry.status === 'confirmed' && entry.actualCost != null ? entry.actualCost : entry.status === 'released' || entry.status === 'written_off' ? 0 : entry.reservedCost), 0);
  const breakdown = {
    reserved: 0,     // status=reserved, phase=reserved (not yet spawned)
    spawned: 0,      // status=reserved, phase=spawned (running, heartbeated)
    unavailable: 0,  // status=unavailable (spent/unknown, awaiting write-off)
    written_off: 0,  // status=written_off (manually released)
    settled: 0,      // confirmed/released (real cost or proven no-spend)
  };
  for (const e of costEntries) {
    if (e.status === 'reserved') {
      if (e.phase === 'spawned') breakdown.spawned += e.reservedCost;
      else breakdown.reserved += e.reservedCost;
    } else if (e.status === 'unavailable') breakdown.unavailable += e.reservedCost;
    else if (e.status === 'written_off') breakdown.written_off += e.reservedCost;
    else breakdown.settled += (e.status === 'confirmed' && e.actualCost != null ? e.actualCost : 0);
  }
  // No `currency` field: quotas are unitless. Exposing a currency label here
  // is what made the Dashboard render this counter as if it were money.
  return { limit: latest.budgetLimit, committed, remaining: Math.max(0, latest.budgetLimit - committed), unavailableCalls: costEntries.filter((entry) => entry.usageStatus === 'unavailable').length, breakdown };
}

export function getPidState(pid: number | null): AttemptSnapshot['pidAlive'] {
  if (pid == null || pid <= 0) return 'unknown';
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        stdio: 'pipe', encoding: 'utf-8', timeout: 1000,
      });
      return out.includes('"' + pid + '"') ? 'alive' : 'gone';
    }
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'unknown';
  }
}

// Attempt rows cover started tasks only. Include scheduled tasks even after a
// sibling starts, and keep legacy attempts whose specs omit the stage number.
export function tasksForStage(stage: StageRecord, tasks: TaskRecord[], attempts: AttemptRecord[]) {
  const started = new Set(attempts.map(a => a.taskId));
  return tasks.filter(task => started.has(task.id)
    || (task.specJson as StructuredTaskSpec | null)?.stageNumber === stage.stageNumber);
}

async function buildStageSnapshot(
  store: StateQueryStore,
  stage: StageRecord,
  allTasks: TaskRecord[],
  locks: PathLockRecord[],
  events: readonly EventRecord[],
): Promise<StageSnapshot> {
  const attempts = await store.listAttemptsByStage(stage.id);
  const tasks = tasksForStage(stage, allTasks, attempts);
  const batches = await store.listIntegrationBatches(stage.id);

  const taskSnapshots: TaskSnapshot[] = [];
  for (const task of tasks) {
    const spec = (task.specJson as StructuredTaskSpec) || {} as StructuredTaskSpec;
    const taskAttempts = attempts.filter((a) => a.taskId === task.id);
    const reviews = await store.listReviewsByTask(task.id);
    const latestReview = reviews.length > 0 ? reviews[reviews.length - 1] : null;
    const reworkCount = reviews.reduce((s, r) => s + r.reworkCount, 0);

    const attemptSnapshots: AttemptSnapshot[] = taskAttempts.map((att) => {
      let workerResultSummary: string | null = null;
      if (att.workerResultJson) {
        try {
          const wr = JSON.parse(att.workerResultJson);
          workerResultSummary = wr.summary || wr.status || null;
        } catch { /* ignore */ }
      }

      const durationMs = att.startedAt && att.stoppedAt
        ? new Date(att.stoppedAt).getTime() - new Date(att.startedAt).getTime()
        : null;

      let qualityGatePassed: boolean | null = null;
      if (att.status === 'approved') qualityGatePassed = true;
      else if (att.exitReason && att.exitReason.includes('qg_failed')) qualityGatePassed = false;

      return {
        id: att.id,
        attemptNumber: att.attemptNumber,
        status: att.status,
        piPid: att.piPid,
        pidAlive: getPidState(att.piPid),
        startedAt: att.startedAt,
        stoppedAt: att.stoppedAt,
        worktreePath: att.worktreePath,
        exitReason: displayExitReason(att.exitReason),
        workerResultSummary,
        durationMs,
        reviewStatus: att.status === 'approved' || att.status === 'rework_required' ? att.status : null,
        qualityGatePassed,
        resultSource: att.resultSource,
        adoptedCommit: att.adoptedCommit,
      };
    });

    const reviewSnapshot: ReviewSnapshot | null = latestReview ? {
      reviewerType: latestReview.reviewerType,
      status: latestReview.status,
      mergeAllowed: latestReview.mergeAllowed,
      summary: latestReview.reviewerUnavailable ? 'reviewer_unavailable' : latestReview.reviewJson
        ? (() => { try { const r = JSON.parse(latestReview.reviewJson!); return r.reviewSummary || ''; } catch { return ''; } })()
        : '',
      finishedAt: latestReview.finishedAt,
      reviewedThroughCommit: latestReview.reviewedThroughCommit,
      finalCommit: latestReview.finalCommit,
      coverageStatus: latestReview.coverageStatus,
      reviewerUnavailable: latestReview.reviewerUnavailable,
    } : null;

    taskSnapshots.push({
      id: task.id,
      title: task.title,
      status: task.status,
      dependencies: spec.dependencies || [],
      estimatedWritePaths: spec.estimatedWritePaths || [],
      attempts: attemptSnapshots,
      latestReview: reviewSnapshot,
      reworkCount,
      maxReworks: 2,
    });
  }

  const batch = batches.length > 0 ? batches[batches.length - 1] : null;
  const integrationSnapshot: IntegrationSnapshot | null = batch ? {
    branch: batch.integrationBranch,
    status: batch.status,
    mergeCommitHash: batch.mergeCommitHash,
    targetMergeCommit: batch.targetMergeCommit,
    targetBranch: resolveIntegrationTargetBranch(events, stage.id, batch.integrationBranch),
    conflictSummary: batch.conflictsJson
      ? (() => { try { return JSON.stringify(JSON.parse(batch.conflictsJson!)); } catch { return batch.conflictsJson!; } })()
      : null,
    qualityGatePassed: batch.status === 'completed' ? true : batch.status === 'failed' ? false : null,
    reviewedThroughCommit: batch.reviewedThroughCommit,
    finalCommit: batch.finalCommit,
    reviewCoverageStatus: batch.reviewCoverageStatus,
    reviewerUnavailable: batch.reviewerUnavailable,
  } : null;

  const stageLocks: LockSnapshot[] = locks
    .filter((l) => tasks.some((t) => t.id === l.taskId))
    .map((l) => ({
      filePath: l.filePath,
      heldByTaskId: l.taskId,
      lockType: l.lockType as 'exclusive' | 'shared',
      acquiredAt: l.acquiredAt,
    }));

  return {
    id: stage.id,
    stageNumber: stage.stageNumber,
    title: stage.title,
    status: stage.status,
    baseCommit: stage.baseCommit,
    integrationBranch: stage.integrationBranch,
    tasks: taskSnapshots,
    integration: integrationSnapshot,
    activeLocks: stageLocks,
  };
}
