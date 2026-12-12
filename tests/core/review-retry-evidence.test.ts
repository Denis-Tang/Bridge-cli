import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resumeCommand } from '../../src/cli/commands/resume.js';
import { checkReviewRetryEvidence } from '../../src/core/resume-evidence.js';
import type { PauseRecord } from '../../src/types/pause-types.js';
import { CORRECT_DAG, makeSpec, setupBenchmark, teardownBenchmark, type BenchmarkContext } from '../helpers/benchmark-fixtures.js';

describe('review retry evidence', () => {
  let ctx: BenchmarkContext;
  let pause: PauseRecord;
  let cwd: string;
  const previousExitCode = process.exitCode;
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const check = () => checkReviewRetryEvidence(ctx.store, pause);

  beforeEach(async () => {
    ctx = await setupBenchmark([CORRECT_DAG[0]], 1, 'review-retry', { piDelayMs: 0, codexDelayMs: 0 });
    vi.spyOn(ctx.codexRunner, 'run').mockResolvedValueOnce({
      stdout: '', stderr: 'simulated outage', exitCode: 9, durationMs: 0,
    });
    await ctx.scheduler.startRun(ctx.runId);
    pause = (await ctx.store.getActivePauseForStage(ctx.stageId))!;
    cwd = (await ctx.store.getLatestAttempt(CORRECT_DAG[0].taskId))!.worktreePath!;
    expect(await check()).toBeNull();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = previousExitCode;
    await teardownBenchmark(ctx);
  });

  it('rejects untracked files before CLI approval, preserving the pause and locks', async () => {
    const { store, runId, stageId } = ctx;
    const locks = await store.getActiveLocksForRun(runId);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    git('config', 'status.showUntrackedFiles', 'no');
    writeFileSync(join(cwd, 'private-name.txt'), 'sensitive');
    await resumeCommand.parseAsync([
      runId, '--db', store.getPath(), '--allow-real-project', '--confirm-pause', pause.id, '--approve', pause.decisionId!,
    ], { from: 'user' });

    expect(process.exitCode).toBe(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('review_retry_worktree_dirty'));
    expect(JSON.stringify(errors.mock.calls)).not.toContain('private-name');
    expect((await store.getApprovalDecision(pause.decisionId!))?.status).toBe('pending');
    expect(await store.getActivePauseForStage(stageId)).toEqual(pause);
    expect(await store.getActiveLocksForRun(runId)).toEqual(locks);
    expect(await store.listEvents(runId, 'run_resumed')).toHaveLength(0);
  });

  it('requires the paused attempt while allowing a parallel worker that has not reached review', async () => {
    const { store, stageId, runId } = ctx;
    const now = new Date().toISOString();
    await store.createTask({
      id: 'T2', runId, title: 'parallel task', status: 'worker_completed',
      specJson: makeSpec(CORRECT_DAG[1], 1), createdAt: now, updatedAt: now,
    });
    await store.createAttempt({ id: 'other', taskId: 'T2', stageId, attemptNumber: 1, status: 'worker_completed' });
    expect(await check()).toBeNull();

    const [event] = await store.listEvents(runId, 'stage_paused');
    vi.spyOn(store, 'listEvents').mockResolvedValueOnce([{ ...event, attemptId: 'other' }]).mockResolvedValue([]);
    expect(await check()).toBe('review_retry_evidence_missing');
    expect(await check()).toBeNull();
    vi.spyOn(store, 'listReviewsByAttempt').mockResolvedValue([]);
    expect(await check()).toBe('review_retry_evidence_missing');
  });

  it('checks branch, exact HEAD and the latest review even when the file tree is unchanged', async () => {
    git('switch', '-c', 'other');
    expect(await check()).toBe('review_retry_branch_drift');
    git('switch', '-');
    git('commit', '--allow-empty', '-m', 'different commit');
    expect(await check()).toBe('review_retry_commit_drift');
    const [attempt] = await ctx.store.listAttemptsByStage(ctx.stageId);
    await ctx.store.createReview({
      id: 'missing-commit', taskId: attempt.taskId, attemptId: attempt.id, reviewerType: 'codex', status: 'failed',
    });
    await ctx.store.updateReviewResult('missing-commit', { reviewerUnavailable: true });
    expect(await check()).toBe('review_retry_evidence_missing');
  });

  it('rechecks tracked changes after approval when resumed directly through the scheduler', async () => {
    const { store, stageId, runId } = ctx;
    await store.updateApprovalDecisionStatus(pause.decisionId!, 'approved', new Date().toISOString());
    await store.resolveStagePause({ stageId, pauseId: pause.id, approvalDecisionId: pause.decisionId, resolutionNote: 'retry' });
    writeFileSync(join(cwd, CORRECT_DAG[0].file), 'changed');
    await ctx.scheduler.startRun(runId);

    expect(await store.getActivePauseForStage(stageId)).toMatchObject({ reasonCode: 'recovery_integrity_invalid' });
    expect(ctx.codexRunner.run).toHaveBeenCalledTimes(1);
    expect(await store.listIntegrationBatches(stageId)).toHaveLength(0);
  });
});
