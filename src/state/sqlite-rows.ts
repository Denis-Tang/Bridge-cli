import type { RunStatus, TaskStatus } from '../core/state-machine.js';
import type { StageRecord, AttemptRecord, ReviewRecord, IntegrationBatchRecord, EventRecord } from '../types/m2-types.js';
import type { RunRecord, TaskRecord } from './state-store.js';

export function mapRowToRunRecord(row: Record<string, unknown>): RunRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    projectRoot: String(row.project_root),
    requestText: String(row.request_text),
    status: String(row.status) as RunStatus,
    codexThreadId: row.codex_thread_id ? String(row.codex_thread_id) : null,
    executionConfigSnapshot: row.execution_config_snapshot ? String(row.execution_config_snapshot) : null,
    encryptedRequestText: row.encrypted_request_text ? String(row.encrypted_request_text) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
  };
}

export function mapRowToStageRecord(row: Record<string, unknown>): StageRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    stageNumber: Number(row.stage_number),
    title: String(row.title),
    status: String(row.status) as StageRecord['status'],
    baseCommit: row.base_commit ? String(row.base_commit) : null,
    integrationBranch: row.integration_branch ? String(row.integration_branch) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    startedAt: row.started_at ? String(row.started_at) : null,
    finishedAt: row.finished_at ? String(row.finished_at) : null,
  };
}

export function mapRowToAttemptRecord(row: Record<string, unknown>): AttemptRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    stageId: String(row.stage_id),
    attemptNumber: Number(row.attempt_number),
    status: String(row.status) as AttemptRecord['status'],
    piPid: row.pi_pid != null ? Number(row.pi_pid) : null,
    startedAt: row.started_at ? String(row.started_at) : null,
    stoppedAt: row.stopped_at ? String(row.stopped_at) : null,
    worktreePath: row.worktree_path ? String(row.worktree_path) : null,
    branchName: row.branch_name ? String(row.branch_name) : null,
    promptHash: row.prompt_hash ? String(row.prompt_hash) : null,
    workerResultJson: row.worker_result_json ? String(row.worker_result_json) : null,
    encryptedWorkerResultJson: row.encrypted_worker_result_json ? String(row.encrypted_worker_result_json) : null,
    exitReason: row.exit_reason ? String(row.exit_reason) : null,
    logPath: row.log_path ? String(row.log_path) : null,
    rawLogPath: row.raw_log_path ? String(row.raw_log_path) : null,
    resultSource: String(row.result_source ?? 'pi') as AttemptRecord['resultSource'],
    adoptedCommit: row.adopted_commit ? String(row.adopted_commit) : null,
    adoptionMetadataJson: row.adoption_metadata_json ? String(row.adoption_metadata_json) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapRowToReviewRecord(row: Record<string, unknown>): ReviewRecord {
  return {
    id: String(row.id),
    attemptId: String(row.attempt_id),
    taskId: String(row.task_id),
    reviewerType: String(row.reviewer_type),
    status: String(row.status) as ReviewRecord['status'],
    reviewJson: row.review_json ? String(row.review_json) : null,
    findingsJson: row.findings_json ? String(row.findings_json) : null,
    requiredReworkJson: row.required_rework_json ? String(row.required_rework_json) : null,
    reworkCount: Number(row.rework_count ?? 0),
    mergeAllowed: row.merge_allowed === 1 || row.merge_allowed === true,
    startedAt: row.started_at ? String(row.started_at) : null,
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    reviewedThroughCommit: row.reviewed_through_commit ? String(row.reviewed_through_commit) : null,
    finalCommit: row.final_commit ? String(row.final_commit) : null,
    coverageStatus: String(row.coverage_status ?? 'partial') as ReviewRecord['coverageStatus'],
    reviewerUnavailable: row.reviewer_unavailable === 1 || row.reviewer_unavailable === true,
    errorCategory: row.error_category ? String(row.error_category) : null,
    exitCode: row.exit_code != null ? Number(row.exit_code) : null,
    durationMs: row.duration_ms != null ? Number(row.duration_ms) : null,
    stderrHash: row.stderr_hash ? String(row.stderr_hash) : null,
    createdAt: String(row.created_at),
  };
}

export function mapRowToIntegrationBatchRecord(row: Record<string, unknown>): IntegrationBatchRecord {
  return {
    id: String(row.id),
    stageId: String(row.stage_id),
    runId: String(row.run_id),
    status: String(row.status) as IntegrationBatchRecord['status'],
    integrationBranch: String(row.integration_branch),
    baseCommit: row.base_commit ? String(row.base_commit) : null,
    mergeCommitHash: row.merge_commit_hash ? String(row.merge_commit_hash) : null,
    targetMergeCommit: row.target_merge_commit ? String(row.target_merge_commit) : null,
    conflictsJson: row.conflicts_json ? String(row.conflicts_json) : null,
    createdAt: String(row.created_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    reviewedThroughCommit: row.reviewed_through_commit ? String(row.reviewed_through_commit) : null,
    finalCommit: row.final_commit ? String(row.final_commit) : null,
    reviewCoverageStatus: String(row.review_coverage_status ?? 'partial') as IntegrationBatchRecord['reviewCoverageStatus'],
    reviewerUnavailable: row.reviewer_unavailable === 1 || row.reviewer_unavailable === true,
    reviewMetadataJson: row.review_metadata_json ? String(row.review_metadata_json) : null,
  };
}

export function mapRowToEventRecord(row: Record<string, unknown>): EventRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    stageId: row.stage_id ? String(row.stage_id) : null,
    taskId: row.task_id ? String(row.task_id) : null,
    attemptId: row.attempt_id ? String(row.attempt_id) : null,
    eventType: String(row.event_type),
    eventDataJson: row.event_data_json ? String(row.event_data_json) : null,
    createdAt: String(row.created_at),
  };
}

export function mapRowToTaskRecord(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    title: String(row.title),
    status: String(row.status) as TaskStatus,
    specJson: row.spec_json ? parseSpecJsonStrict(String(row.spec_json)) : null,
    branchName: row.branch_name ? String(row.branch_name) : null,
    worktreePath: row.worktree_path ? String(row.worktree_path) : null,
    workerId: row.worker_id ? String(row.worker_id) : null,
    commitHash: row.commit_hash ? String(row.commit_hash) : null,
    retryCount: Number(row.retry_count ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

// A corrupt spec must fail closed: treating it as missing could disable the task scope guard.
function parseSpecJsonStrict(value: string): Record<string, unknown> {
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    throw new Error('Corrupt task spec_json in state store: not valid JSON; refusing to continue (scope guard would silently fail open)');
  }
}
