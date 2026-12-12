import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { extractCodexReviewTaskId, formatReworkCodexReviewMarker } from '../../src/adapters/codex-process-runner.js';
import { setupBenchmark, taskContent, teardownBenchmark } from '../helpers/benchmark-fixtures.js';

// The shared fixture injects fake Pi and Codex processes into StageScheduler.
// Worktrees, commits, integration and SQLite persistence are real.
function setupSmoke() {
  return setupBenchmark([
    { taskId: 'T1', file: 'src/smoke.ts', dependencies: [], allowedPaths: ['src/'], forbiddenPaths: [] },
  ], 1, 'smoke', { executionMode: 'token-efficient', piDelayMs: 0, codexDelayMs: 0 });
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

describe('StageScheduler smoke', () => {
  it('merges the reviewed change and records the target commit in SQLite', async () => {
    const ctx = await setupSmoke();
    try {
      const { scheduler, store, runId, stageId, projectRoot } = ctx;
      await scheduler.startRun(runId);

      expect(git(projectRoot, 'show', 'main:src/smoke.ts')).toBe(taskContent('T1').trim());
      expect(await store.getRun(runId)).toMatchObject({ status: 'completed' });
      expect(await store.getStage(stageId)).toMatchObject({ status: 'completed' });
      expect(await store.getTask('T1')).toMatchObject({ status: 'merged' });
      expect(await store.listIntegrationBatches(stageId)).toMatchObject([{
        status: 'completed', reviewCoverageStatus: 'complete',
        targetMergeCommit: git(projectRoot, 'rev-parse', 'main'),
      }]);
    } finally {
      await teardownBenchmark(ctx);
    }
  });

  it('pauses on rejected stage review and leaves main unchanged', async () => {
    const ctx = await setupSmoke();
    try {
      const { scheduler, store, runId, stageId, projectRoot, codexRunner } = ctx;
      const before = git(projectRoot, 'rev-parse', 'main');
      const issue = 'The new file needs a regression test';
      codexRunner.run = async (_command, _args, opts) => ({
        stdout: formatReworkCodexReviewMarker(extractCodexReviewTaskId(opts.input) ?? '', issue),
        stderr: '', exitCode: 0, durationMs: 0,
      });
      await scheduler.startRun(runId);

      expect(git(projectRoot, 'rev-parse', 'main')).toBe(before);
      expect(await store.getStage(stageId)).toMatchObject({ status: 'paused' });
      expect(await store.getActivePauseForStage(stageId)).toMatchObject({ reasonCode: 'stage_review_failed' });
      expect(await store.getLatestAttempt('T1')).toMatchObject({
        status: 'rework_required', exitReason: expect.stringContaining(issue),
      });
      expect(await store.listIntegrationBatches(stageId)).toMatchObject([{
        status: 'failed', reviewCoverageStatus: 'partial', targetMergeCommit: null,
      }]);
    } finally {
      await teardownBenchmark(ctx);
    }
  });
});
