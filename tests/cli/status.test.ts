import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { statusCommand } from '../../src/cli/commands/status.js';
import { pauseStage } from '../../src/core/pause-service.js';
import { FakeResourceSampler } from '../../src/core/resource-sampler.js';
import { SqliteMigrationRunner } from '../../src/state/sqlite-migration-runner.js';
import { SqliteStateStore } from '../../src/state/sqlite-store.js';

vi.mock('../../src/core/resource-sampler.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/core/resource-sampler.js')>(),
  createPlatformSampler: () => new FakeResourceSampler(),
}));

describe('read-only CLI status', () => {
  const runId = 'run_123456789012345678901234567890';
  const stageId = 'stage-1';
  const pause = {
    id: 'pause-1', eventId: 'pause-event', runId, stageId, reasonCode: 'temporary_failure',
    category: 'transient' as const, recoverable: true, evidenceSummary: 'fixture',
  };
  let root: string;
  let db: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bridge-status-'));
    db = join(root, 'state test.sqlite');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  async function seed(setup: (store: SqliteStateStore) => Promise<void>) {
    const store = SqliteStateStore.create(db);
    try {
      new SqliteMigrationRunner({ path: db, maskedPath: db }, store.getDatabase()).applyPending();
      const now = new Date().toISOString();
      await store.createRun({
        id: runId, projectId: 'project', projectRoot: root, requestText: 'test',
        status: 'running', createdAt: now, updatedAt: now,
      });
      await store.createStage({ id: stageId, runId, stageNumber: 1, title: 'stage', status: 'running' });
      await setup(store);
    } finally {
      await store.close();
    }
  }

  async function output(...args: string[]) {
    vi.mocked(console.log).mockClear();
    statusCommand.setOptionValue('json', false);
    await statusCommand.parseAsync([...args, '--db', db], { from: 'user' });
    return vi.mocked(console.log).mock.calls.map(([line]) => line).join('\n');
  }

  it('does not initialize the missing database', async () => {
    expect(JSON.parse(await output('--json')).error).toBe('db_not_initialized');
    expect(readdirSync(root)).toEqual([]);
  });

  it('does not suggest execution when a G1 decision was revoked', async () => {
    await seed(async store => {
      store.getDatabase().prepare("UPDATE runs SET status = 'planning' WHERE id = ?").run(runId);
      await store.createApprovalDecision({
        id: 'revoked', runId, gate: 'G1', decisionType: 'high_risk_task', scope: 'task', status: 'revoked',
      });
    });
    const text = await output(runId);
    expect(text).toContain('请重新规划');
    expect(text).not.toContain('brainctl run');
  });

  it('preserves full IDs and protects encrypted requests in both summaries without writing', async () => {
    await seed(async store => {
      store.getDatabase().prepare('UPDATE runs SET encrypted_request_text = ?, request_text = ?')
        .run('ciphertext', 'legacy-plaintext');
    });
    const original = readFileSync(db);
    const reader = vi.spyOn(SqliteStateStore, 'openReadonly');
    const writer = vi.spyOn(SqliteStateStore, 'create');
    const text = await output();
    const json = await output('--json');
    expect(text).toContain(runId);
    expect(text).toContain('[encrypted]');
    expect(JSON.parse(json).runs[0]).toMatchObject({ id: runId, requestText: '[ENCRYPTED]' });
    expect(text + json).not.toMatch(/ciphertext|legacy-plaintext/);
    expect(reader).toHaveBeenCalledTimes(2);
    expect(writer).not.toHaveBeenCalled();
    expect(original.equals(readFileSync(db))).toBe(true);
    expect(readdirSync(root)).toEqual(['state test.sqlite']);
  });

  it('includes an exact pause confirmation without pre-granting real project access', async () => {
    await seed(async store => { await store.createStagePause(pause); });
    const text = await output(runId);
    const { runs } = JSON.parse(await output(runId, '--json'));
    expect(runs[0].pausedReason).toBe(pause.reasonCode);
    expect(runs[0].pauseId).toBe(pause.id);
    expect(runs[0].resume).toEqual({
      recoverable: true, requiredApprovalType: null, decisionId: null, pendingApprovals: 0,
      requiresRealProjectAuthorization: true, requiresDecisionNote: false,
    });
    expect(runs[0].nextAction).toBe(`brainctl resume ${runId} --confirm-pause ${pause.id} --db "${db}"`);
    expect(text).toContain(runs[0].nextAction);
    expect(text.match(/brainctl resume/g)).toHaveLength(1);
  });

  it('shows saved work separately from merged tasks and keeps reviewer diagnostics private', async () => {
    let decisionId: string | null = null;
    await seed(async store => {
      const now = new Date().toISOString();
      for (const status of ['worker_completed', 'merged', 'approved', 'pending'] as const) {
        await store.createTask({
          id: status, runId, title: status, status, createdAt: now, updatedAt: now,
          specJson: { stageNumber: 1 },
        });
      }
      const taskId = 'worker_completed';
      await store.createAttempt({ id: 'first', stageId, taskId, attemptNumber: 1, status: 'failed' });
      await store.createAttempt({ id: 'retry', stageId, taskId, attemptNumber: 2, status: 'worker_completed' });
      await store.updateAttemptResult('retry', { exitReason: 'reviewer_unavailable: confidential-error' });
      await store.createReview({ id: 'review', taskId, attemptId: 'retry', reviewerType: 'codex-cli' });
      await store.updateReviewResult('review', {
        reviewerUnavailable: true, reviewJson: JSON.stringify({ reviewSummary: 'confidential-review' }),
      });
      const record = await pauseStage(store, {
        ...pause, category: 'reviewer', requiredApprovalType: 'review_retry', reasonCode: 'reviewer_unavailable',
        evidenceSummary: 'confidential-evidence', eventData: { detail: 'confidential-detail' },
      });
      decisionId = record.decisionId;
    });
    const summary = await output();
    const detail = await output(runId);
    const json = await output(runId, '--json');
    expect(summary + detail + json).not.toContain('confidential-');
    for (const text of [summary, detail]) {
      expect(text).toContain('任务已合并 1/4');
      expect(text).toContain('1 个任务已产出结果');
      expect(text).toContain('1 个任务已获批准，待合并');
      expect(text).toContain('任务审查服务暂不可用');
    }
    expect(detail).toContain('先检查审查服务');
    expect(decisionId).toBeTruthy();
    expect(detail).toContain('待审批 [G2] review_retry · ' + decisionId);
    expect(detail.indexOf('先检查审查服务')).toBeLessThan(detail.indexOf('Attempt 1'));
    expect(detail).not.toContain('--approve ' + decisionId);
    expect(JSON.parse(json).runs[0]).toMatchObject({
      progress: {
        mergedTasks: 1, totalTasks: 4, workerCompletedTasks: 1, approvedTasks: 1,
        completedStages: 0, totalStages: 1,
      },
      pauseId: pause.id, pausedReason: 'reviewer_unavailable', nextAction: null,
      resume: {
        recoverable: true, requiredApprovalType: 'review_retry', decisionId, pendingApprovals: 1,
        requiresRealProjectAuthorization: true, requiresDecisionNote: false,
      },
    });
  });

  it('retains the recorded approval requirement on historical reviewer pauses', async () => {
    await seed(async store => {
      await pauseStage(store, {
        ...pause, category: 'budget', requiredApprovalType: 'run_budget', reasonCode: 'reviewer_unavailable',
      });
    });
    expect(await output(runId)).toContain('待审批 [G2] run_budget');
    expect(JSON.parse(await output('--json')).runs[0]).toMatchObject({
      nextAction: null, resume: { requiredApprovalType: 'run_budget', pendingApprovals: 1 },
    });
  });

  it('shows decision requirements without suggesting an executable approval', async () => {
    await seed(async store => {
      await pauseStage(store, { ...pause, requiredApprovalType: 'product_decision', category: 'product_decision' });
    });
    const text = await output(runId);
    expect(text).toContain('待审批 [G2] product_decision');
    expect(text).toContain('--decision-note');
    expect(text).toContain('--confirm-pause');
    expect(text).not.toContain('brainctl resume ' + runId);
    expect(JSON.parse(await output('--json')).runs[0]).toMatchObject({
      pauseId: pause.id, nextAction: null,
      resume: { requiresDecisionNote: true, requiredApprovalType: 'product_decision', pendingApprovals: 1 },
    });
  });

  it('never suggests resuming an already resolved pause', async () => {
    await seed(async store => {
      await store.createStagePause(pause);
      await store.resolveStagePause({ stageId, pauseId: pause.id, resolutionNote: 'fixed' });
    });
    const { runs } = JSON.parse(await output(runId, '--json'));
    expect(runs[0].events.some(e => e.type === 'stage_paused')).toBe(true);
    expect(runs[0]).toMatchObject({ nextAction: null, pauseId: null, pausedReason: null, resume: null });
  });

  it('suppresses stale confirmation IDs on terminal runs and ambiguous pauses', async () => {
    await seed(async store => {
      await store.createStagePause(pause);
      await store.createStage({ id: 'second', runId, stageNumber: 2, title: 'second', status: 'running' });
      await store.createStagePause({ ...pause, id: 'other', stageId: 'second', eventId: 'other-event' });
    });
    expect(await output(runId)).toContain('brainctl reconcile');
    expect(JSON.parse(await output('--json')).runs[0]).toMatchObject({
      nextAction: null, pauseId: null, pausedReason: null, resume: null,
    });
    const store = SqliteStateStore.create(db);
    try {
      await store.resolveStagePause({ stageId, pauseId: pause.id, resolutionNote: 'fixed' });
      await store.updateRunStatus(runId, 'failed', new Date().toISOString());
    } finally {
      await store.close();
    }
    expect(JSON.parse(await output('--json')).runs[0]).toMatchObject({
      nextAction: null, pauseId: null, pausedReason: null, resume: null,
    });
    expect(await output(runId)).not.toContain('brainctl resume');
  });

  it('keeps pending tasks visible after the first attempt starts', async () => {
    await seed(async store => {
      const now = new Date().toISOString();
      for (const id of ['started', 'pending']) {
        await store.createTask({
          id, runId, title: id + ' task', status: id === 'pending' ? 'pending' : 'running',
          specJson: { stageNumber: 1 }, createdAt: now, updatedAt: now,
        });
      }
      await store.createAttempt({ id: 'a1', stageId, taskId: 'started', attemptNumber: 1, status: 'running' });
    });
    expect(await output(runId)).toContain('pending task');
    const { runs } = JSON.parse(await output(runId, '--json'));
    expect(runs[0].stages[0].tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'started', attempts: [expect.objectContaining({ id: 'a1' })] }),
      expect.objectContaining({ id: 'pending', attempts: [] }),
    ]));
  });

  it('refuses a copied command for unsafe identifiers', async () => {
    await seed(async store => { await store.createStagePause({ ...pause, id: 'pause; echo unexpected' }); });
    expect(JSON.parse(await output('--json')).runs[0].nextAction).toBeNull();
  });
});
