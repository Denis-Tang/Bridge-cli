import { execFileSync } from 'node:child_process';
import type { WorktreeManager } from '../git/worktree-manager.js';
import type { StateQueryStore, StateStore } from '../state/state-store.js';
import type { AttemptRecord, ReviewRecord, StructuredTaskSpec } from '../types/m2-types.js';
import type { PauseRecord } from '../types/pause-types.js';
import type { WorkerResult } from '../types/protocol.js';
import { canonicalPathList, hashPathList, lockId, normalizeLockPath } from './recovery-paths.js';
import { checkScopeExpansion } from './scope-guard.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function isReviewRetry(review: ReviewRecord | undefined): review is ReviewRecord {
  // A cost or privacy gate can stop review before a reviewer sees any commit.
  return !!review?.reviewerUnavailable && review.errorCategory !== 'cost_gate' && review.errorCategory !== 'privacy_gate';
}

function reviewRetryIssue(attempt: AttemptRecord, review: ReviewRecord) {
  const { worktreePath, branchName } = attempt;
  if (review.status !== 'failed' || review.attemptId !== attempt.id || review.taskId !== attempt.taskId
    || !review.reviewedThroughCommit || !worktreePath || !branchName) return 'review_retry_evidence_missing';
  try {
    if (git(worktreePath, 'rev-parse', '--verify', 'HEAD') !== review.reviewedThroughCommit) return 'review_retry_commit_drift';
    if (git(worktreePath, 'branch', '--show-current') !== branchName) return 'review_retry_branch_drift';
    if (git(worktreePath, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')) return 'review_retry_worktree_dirty';
  } catch {
    return 'review_retry_worktree_invalid';
  }
  return null;
}

/** Check every pending retry before the CLI consumes an approval or resolves the pause. */
export async function checkReviewRetryEvidence(store: StateQueryStore, pause: PauseRecord) {
  const events = await store.listEvents(pause.runId, 'stage_paused');
  const requiredId = events.find(event => {
    if (event.stageId !== pause.stageId || !event.eventDataJson) return false;
    try { return JSON.parse(event.eventDataJson)?.pauseId === pause.id; } catch { return false; }
  })?.attemptId;
  // Older pauses may lack an attempt link. Still require at least one verified retry.
  let matched = false;
  for (const attempt of await store.listAttemptsByStage(pause.stageId)) {
    if (attempt.status !== 'worker_completed') continue;
    const review = (await store.listReviewsByAttempt(attempt.id)).at(-1);
    if (!isReviewRetry(review)) continue;
    const issue = reviewRetryIssue(attempt, review);
    if (issue) return issue;
    if (!requiredId || attempt.id === requiredId) matched = true;
  }
  return matched ? null : 'review_retry_evidence_missing';
}

function readRecoveryAdoptionProof(
  attempt: AttemptRecord,
  workerResult: WorkerResult,
):
  | { kind: 'none' }
  | { kind: 'invalid'; reason: string }
  | {
    kind: 'valid'; changedFiles: string[]; changedFileCount: number; changedFilesHash: string;
    scopeExpansionFileCount: number; scopeExpansionFilesHash: string | null;
  } {
  if (attempt.resultSource === 'pi') return { kind: 'none' };
  if (!['manual', 'codex_recovery', 'worker_auto_recovery'].includes(attempt.resultSource)
    || !attempt.adoptedCommit
    || workerResult.commitHash !== attempt.adoptedCommit) {
    return { kind: 'invalid', reason: 'adoption_provenance_invalid' };
  }

  let metadata: Record<string, unknown>;
  try {
    metadata = JSON.parse(attempt.adoptionMetadataJson || '{}') as Record<string, unknown>;
  } catch {
    return { kind: 'invalid', reason: 'adoption_metadata_invalid' };
  }
  const changedFiles = canonicalPathList(workerResult.filesChanged || []);
  const changedFileCount = Number(metadata.changedFileCount);
  const changedFilesHash = typeof metadata.changedFilesHash === 'string' ? metadata.changedFilesHash : '';
  const scopeExpansionFileCount = Number(metadata.scopeExpansionFileCount);
  const scopeExpansionFilesHash = metadata.scopeExpansionFilesHash == null
    ? null : String(metadata.scopeExpansionFilesHash);
  if (!Number.isInteger(changedFileCount) || changedFileCount !== changedFiles.length
    || changedFilesHash !== hashPathList(changedFiles)
    || !Number.isInteger(scopeExpansionFileCount) || scopeExpansionFileCount < 0
    || (scopeExpansionFileCount > 0 && !scopeExpansionFilesHash)
    || (scopeExpansionFileCount === 0 && scopeExpansionFilesHash !== null)) {
    return { kind: 'invalid', reason: 'adoption_metadata_mismatch' };
  }
  return {
    kind: 'valid', changedFiles, changedFileCount, changedFilesHash,
    scopeExpansionFileCount, scopeExpansionFilesHash,
  };
}

async function checkLocks(store: StateStore, runId: string, taskId: string, filePaths: string[]) {
  const active = await store.getActiveLocksForRun(runId);
  const byId = new Map(active.map((lock) => [lock.id, lock]));
  for (const filePath of filePaths) {
    const id = lockId(runId, taskId, filePath);
    const lock = byId.get(id) ?? await store.getPathLock(id);
    const detail = !lock ? 'missing'
      : lock.runId !== runId ? 'wrong_run'
      : lock.taskId !== taskId ? 'wrong_task'
      : normalizeLockPath(lock.filePath) !== normalizeLockPath(filePath) ? 'wrong_path'
      : lock.status !== 'locked' ? 'not_active'
      : null;
    if (detail) return { detail, filePath };
  }
  const conflicts = await store.getConflictingLocks(taskId, filePaths, runId);
  return conflicts.length ? { detail: 'conflicting_owner', conflictCount: conflicts.length } : null;
}

type ResumeEvidence =
  | { ok: true; changedFiles: string[]; effectiveAllowedPaths: string[]; recoveryExpansionApproved: boolean }
  | {
    ok: false;
    reasonCode: 'recovery_integrity_invalid' | 'resume_path_lock_invalid';
    eventData: { detail: string; filePath?: string; conflictCount?: number };
  };

function invalidProof(detail: string): ResumeEvidence {
  return { ok: false, reasonCode: 'recovery_integrity_invalid', eventData: { detail } };
}

/** Check saved adoption evidence and current lock ownership before permitting review. */
export async function verifyResumeEvidence(input: {
  store: StateStore;
  runId: string;
  spec: StructuredTaskSpec;
  worktrees: WorktreeManager;
  attempt: AttemptRecord;
  workerResult: WorkerResult;
  lockPathsFor(spec: StructuredTaskSpec, observedPaths: string[]): string[];
  getDiffBase(): Promise<string>;
}): Promise<ResumeEvidence> {
  const { store, runId, spec, worktrees, attempt, workerResult } = input;
  const worktree = attempt.worktreePath!;
  const review = (await store.listReviewsByAttempt(attempt.id)).at(-1);
  if (isReviewRetry(review)) {
    const issue = reviewRetryIssue(attempt, review);
    if (issue) return invalidProof(issue);
  }
  const proof = readRecoveryAdoptionProof(attempt, workerResult);
  if (proof.kind === 'invalid') return invalidProof(proof.reason);
  if (proof.kind === 'valid') {
    if (worktrees.getCurrentCommit(worktree) !== attempt.adoptedCommit) return invalidProof('adopted_commit_drift');
    try {
      const branch = git(worktree, 'branch', '--show-current');
      if (branch !== attempt.branchName) return invalidProof('adopted_branch_drift');
    } catch {
      return invalidProof('adopted_worktree_invalid');
    }
  }

  // Approved scope expansions also require active locks on the actual adopted paths.
  const paths = input.lockPathsFor(spec, proof.kind === 'valid' ? proof.changedFiles : []);
  const conflict = await checkLocks(store, runId, attempt.taskId, paths);
  if (conflict) return { ok: false, reasonCode: 'resume_path_lock_invalid', eventData: conflict };

  const changedFiles = worktrees.getChangedFiles(worktree, await input.getDiffBase());
  const allowed = spec.allowedPaths ?? [];
  let expansion: string[] = [];
  if (proof.kind === 'valid') {
    const actual = canonicalPathList(changedFiles);
    if (actual.length !== proof.changedFileCount || hashPathList(actual) !== proof.changedFilesHash) {
      return invalidProof('adopted_changed_files_drift');
    }
    const scope = checkScopeExpansion(changedFiles, spec.estimatedWritePaths ?? [], allowed, 0);
    expansion = canonicalPathList([...scope.expandedFiles, ...scope.forbiddenFiles]);
    const expansionHash = expansion.length ? hashPathList(expansion) : null;
    if (expansion.length !== proof.scopeExpansionFileCount || expansionHash !== proof.scopeExpansionFilesHash) {
      return invalidProof('adopted_scope_expansion_drift');
    }
  }
  return {
    ok: true, changedFiles,
    effectiveAllowedPaths: allowed.length ? [...allowed, ...expansion] : [],
    recoveryExpansionApproved: proof.kind === 'valid',
  };
}
