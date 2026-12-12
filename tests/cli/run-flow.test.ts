import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexCliBrain } from '../../src/adapters/codex-cli-brain.js';
import { approveCommand } from '../../src/cli/commands/approve.js';
import { resumeCommand } from '../../src/cli/commands/resume.js';
import { selectRun } from '../../src/cli/commands/run-command.js';
import { submitCommand } from '../../src/cli/commands/submit.js';
import { StageScheduler } from '../../src/core/stage-scheduler.js';
import { pauseStage } from '../../src/core/pause-service.js';
import { resetGovernanceConfigCache } from '../../src/core/decision-gate.js';
import { DEFAULT_SQLITE_PATH } from '../../src/state/sqlite-config.js';
import { SqliteStateStore } from '../../src/state/sqlite-store.js';

describe('project-scoped plan, run and resume', () => {
  let sandbox: string;
  let project: string;
  let db: string;
  const previousExitCode = process.exitCode;

  beforeEach(() => {
    for (const command of [approveCommand, resumeCommand, submitCommand]) {
      for (const option of command.options) command.setOptionValue(option.attributeName(), option.defaultValue);
    }
    sandbox = mkdtempSync(join(tmpdir(), 'bridge-cli-'));
    project = join(sandbox, '.brainctl-dev', 'test project');
    db = join(project, DEFAULT_SQLITE_PATH);
    mkdirSync(join(project, '.brainctl'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: project });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
    writeFileSync(join(project, '.brainctl/config.json'), JSON.stringify({ governance: { enabled: true } }));
    writeFileSync(join(project, '.brainctl/project.json'), JSON.stringify({
      schemaVersion: 1, projectId: 'test', projectRoot: '.', defaultBaseBranch: 'main', allowedPaths: ['src/'],
      costBudget: { limit: 10, maxPiCallCost: 1, maxCodexCallCost: 1 },
    }));
    vi.stubEnv('BRAINCTL_SQLITE_PATH', '');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(StageScheduler.prototype, 'startRun').mockResolvedValue(undefined);
    vi.spyOn(CodexCliBrain.prototype, 'generatePlan').mockResolvedValue({
      success: true, rawOutput: '', errors: [],
      plan: {
        jobId: 'job', summary: 'fixture', riskAssessment: { level: 'low', notes: [] },
        stages: [{ stageNumber: 1, title: 'one', tasks: ['A'] }],
        tasks: [{
          taskId: 'A', stageNumber: 1, title: 'one', goal: 'create file', dependencies: [],
          estimatedWritePaths: ['src/a.ts'], allowedPaths: ['src/'], forbiddenPaths: [],
          contextFiles: [], acceptanceChecks: ['npm test'], allowedCommands: ['npm test'],
          riskLevel: 'low', productDecisionsLocked: true, expectedOutputs: ['src/a.ts'],
          heavyCommandSlotsRequired: 0, timeoutSeconds: 60,
        }],
      },
    });
    process.exitCode = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetGovernanceConfigCache();
    process.exitCode = previousExitCode;
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 });
  });

  async function plan(...options: string[]) {
    await submitCommand.parseAsync(['example', '--project', project, ...options], { from: 'user' });
    expect(existsSync(db)).toBe(true);
    const store = SqliteStateStore.openReadonly(db);
    try {
      return (await store.listRecentRuns())[0];
    } finally {
      await store.close();
    }
  }

  it('continues only the matching pause and distinguishes it from completion', async () => {
    const run = await plan();
    expect(run.status).toBe('planning');
    const start = vi.mocked(StageScheduler.prototype.startRun);
    start.mockImplementationOnce(async runId => {
      const store = SqliteStateStore.create(db);
      try {
        const [stage] = await store.listStages(runId);
        await store.updateStageStatus(stage.id, 'running', new Date().toISOString());
        await pauseStage(store, {
          runId, stageId: stage.id, id: 'pause-a', eventId: 'ev-pause', reasonCode: 'temporary_failure',
          category: 'transient', recoverable: true, evidenceSummary: 'test',
        });
      } finally { await store.close(); }
    });
    await approveCommand.parseAsync(['--project', project], { from: 'user' });
    expect(console.error).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledWith(run.id);
    expect(process.exitCode).toBe(2);
    await resumeCommand.parseAsync(['--project', project, '--confirm-pause', 'stale'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('pause-a'));
    expect(start).toHaveBeenCalledTimes(1);

    process.exitCode = 0;
    start.mockImplementationOnce(async runId => {
      const store = SqliteStateStore.create(db);
      try {
        const [stage] = await store.listStages(runId);
        expect(stage.status).toBe('ready');
        expect(await store.getActivePauseForStage(stage.id)).toBeNull();
        expect(await store.listEvents(runId, 'run_resumed')).toHaveLength(1);
        const now = new Date().toISOString();
        for (const status of ['running', 'integration', 'completed'] as const) {
          expect(await store.updateStageStatus(stage.id, status, now)).toBe(true);
        }
        expect(await store.updateRunStatus(runId, 'completed', now)).toBe(true);
      } finally { await store.close(); }
    });
    await resumeCommand.parseAsync(['--project', project, '--confirm-pause', 'pause-a'], { from: 'user' });
    expect(start).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
  });

  it('keeps failed planning attempts out of automatic selection', async () => {
    vi.mocked(CodexCliBrain.prototype.generatePlan).mockResolvedValueOnce({
      success: false, plan: null, errors: ['no result'], rawOutput: '',
    });
    expect((await plan()).status).toBe('failed');
    expect(process.exitCode).toBe(1);
    await approveCommand.parseAsync(['--project', project], { from: 'user' });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('没有未结束'));
    expect(StageScheduler.prototype.startRun).not.toHaveBeenCalled();
  });

  it('checks governance again before activating a plan with real providers', async () => {
    const run = await plan('--worker', 'real-pi', '--reviewer', 'codex-cli');
    expect(run.status).toBe('planning');
    writeFileSync(join(project, '.brainctl/config.json'), JSON.stringify({ governance: { enabled: false } }));
    await approveCommand.parseAsync([run.id, '--project', project], { from: 'user' });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('governance.enabled'));
    expect(StageScheduler.prototype.startRun).not.toHaveBeenCalled();
    const store = SqliteStateStore.openReadonly(db);
    try {
      expect((await store.getRun(run.id))?.status).toBe('planning');
    } finally { await store.close(); }
  });

  it('starts a published plan exactly once and rolls back when the first stage changed', async () => {
    const run = await plan();
    const store = SqliteStateStore.create(db);
    try {
      const [first] = await store.listStages(run.id);
      expect(store.startApprovedRun(run.id, 'wrong-stage')).toBe(false);
      expect((await store.getRun(run.id))?.status).toBe('planning');
      expect(await store.listEvents(run.id, 'run_approved')).toHaveLength(0);
      await store.createRun({ ...run, id: 'other-plan' });
      expect(store.startApprovedRun(run.id, first.id)).toBe(true);
      expect(store.startApprovedRun(run.id, first.id)).toBe(false);
      expect(await store.listEvents(run.id, 'run_approved')).toHaveLength(1);
    } finally { await store.close(); }
  });

  it('never starts a new plan alongside another active run in this project', async () => {
    const run = await plan();
    const store = SqliteStateStore.create(db);
    try {
      await store.createRun({ ...run, id: 'old', status: 'running' });
      const [first] = await store.listStages(run.id);
      expect(store.startApprovedRun(run.id, first.id)).toBe(false);
      await approveCommand.parseAsync([run.id, '--project', project], { from: 'user' });
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('已有活动运行'));
      expect((await store.getRun(run.id))?.status).toBe('planning');
      expect(StageScheduler.prototype.startRun).not.toHaveBeenCalled();
    } finally { await store.close(); }
  });

  it.each(['revoked', 'denied', 'expired', 'approved'] as const)('blocks unusable G1 approval (%s) even with --auto', async status => {
    const run = await plan();
    const store = SqliteStateStore.create(db);
    try {
      await store.createApprovalDecision({
        id: 'invalid', runId: run.id, gate: 'G1', decisionType: 'high_risk_task',
        scope: 'single_action', status, expiresAt: status === 'approved' ? '2000-01-01T00:00:00Z' : null,
      });
      expect(await store.updateApprovalDecisionStatus('invalid', 'approved', new Date().toISOString())).toBe(false);
      await approveCommand.parseAsync([run.id, '--project', project, '--auto'], { from: 'user' });
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('拒绝、撤销或过期'));
      const [first] = await store.listStages(run.id);
      expect(store.startApprovedRun(run.id, first.id)).toBe(false);
      expect(StageScheduler.prototype.startRun).not.toHaveBeenCalled();
    } finally { await store.close(); }
  });

  it('handles a second approval without losing a product pause or bypassing its note', async () => {
    const run = await plan();
    const store = SqliteStateStore.create(db);
    try {
      const [first] = await store.listStages(run.id);
      expect(store.startApprovedRun(run.id, first.id)).toBe(true);
      const pause = await pauseStage(store, {
        id: 'product', runId: run.id, stageId: first.id, eventId: 'ev-product',
        reasonCode: 'product_decision_required', category: 'product_decision', recoverable: true,
        requiredApprovalType: 'product_decision', evidenceSummary: 'test',
      });
      await store.createApprovalDecision({
        id: 'other', runId: run.id, gate: 'G2', decisionType: 'review_budget_override',
        scope: 'single_action', status: 'pending',
      });
      const args = ['--project', project, '--confirm-pause', pause.id, '--approve'];
      await resumeCommand.parseAsync([...args, 'other'], { from: 'user' });
      expect(process.exitCode).toBe(2);
      expect((await store.getApprovalDecision('other'))?.status).toBe('approved');
      expect((await store.getApprovalDecision(pause.decisionId!))?.status).toBe('pending');
      await resumeCommand.parseAsync([...args, pause.decisionId!], { from: 'user' });
      expect(process.exitCode).toBe(1);
      expect(StageScheduler.prototype.startRun).not.toHaveBeenCalled();
      await resumeCommand.parseAsync([...args, pause.decisionId!, '--decision-note', 'choice A'], { from: 'user' });
      expect(StageScheduler.prototype.startRun).toHaveBeenCalledTimes(1);
      expect((await store.getPauseRecord(pause.id))?.resolutionNote).toBe('choice A');
    } finally { await store.close(); }
  });

  it('does not guess between runs or approve a decision belonging to a different run', async () => {
    const run = await plan();
    const store = SqliteStateStore.create(db);
    try {
      await store.createRun({ ...run, id: 'another' });
      await store.createApprovalDecision({
        id: 'foreign', runId: 'another', gate: 'G1', decisionType: 'high_risk_task',
        scope: 'single_action', status: 'pending',
      });
      await expect(selectRun(store, undefined, project)).rejects.toThrow(/指定运行 ID/);
      await expect(selectRun(store, run.id, sandbox)).rejects.toThrow(/不属于/);
      expect((await selectRun(store, run.id, project)).id).toBe(run.id);
      await approveCommand.parseAsync([run.id, '--project', project, '--approve', 'foreign'], { from: 'user' });
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('不属于当前运行'));
      expect((await store.getApprovalDecision('foreign'))?.status).toBe('pending');
      expect((await store.getRun(run.id))?.status).toBe('planning');
      expect(StageScheduler.prototype.startRun).not.toHaveBeenCalled();
    } finally { await store.close(); }
  });
});
