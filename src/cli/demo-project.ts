// Invoked only in the empty project created by "bridge demo". Keeping this
// process separate from resume makes SQLite and Git the only shared state.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { FakeCodexProcessRunner } from '../adapters/codex-process-runner.js';
import type { ProcessRunner } from '../adapters/pi-worker-types.js';
import { createExecutionConfigSnapshot } from '../core/config-snapshot.js';
import { loadRuntimeProjectConfig, schedulerConfigFromResolved } from '../core/project-runtime-config.js';
import { StageScheduler } from '../core/stage-scheduler.js';
import { readSqliteConfigFromEnv } from '../state/sqlite-config.js';
import { SqliteMigrationRunner } from '../state/sqlite-migration-runner.js';
import { SqliteStateStore } from '../state/sqlite-store.js';
import type { StructuredTaskSpec } from '../types/m2-types.js';
import type { WorkerResult } from '../types/protocol.js';

const projectRoot = process.cwd();
const runId = 'demo';
const stageId = 'demo-s1';
const file = 'src/export.mjs';
const spec: StructuredTaskSpec = {
  taskId: 'csv', stageNumber: 1, title: '导出订单金额', goal: '将分换算成保留两位小数的元，导出 CSV 行',
  estimatedWritePaths: [file], allowedPaths: ['src/'], forbiddenPaths: [], expectedOutputs: [file],
  dependencies: [], contextFiles: [], acceptanceChecks: ['node check.mjs'], allowedCommands: ['node check.mjs'],
  riskLevel: 'low', productDecisionsLocked: true, heavyCommandSlotsRequired: 0, timeoutSeconds: 30,
};

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function createProject() {
  assert.equal(basename(dirname(projectRoot)), '.brainctl-dev');
  assert.deepEqual(readdirSync(projectRoot), []);
  assert.equal(process.env.BRAINCTL_SQLITE_PATH, undefined);
  git(projectRoot, 'init', '-q', '-b', 'main');
  git(projectRoot, 'config', 'user.name', 'Bridge Demo');
  git(projectRoot, 'config', 'user.email', 'demo@example.invalid');
  git(projectRoot, 'config', 'core.autocrlf', 'false');
  mkdirSync('.brainctl');
  writeFileSync('.gitignore', '.brainctl/state/\n.brainctl-dev/\n');
  writeFileSync('.brainctl/config.json', JSON.stringify({ governance: { enabled: true } }));
  const gate = { name: 'csv-example', command: process.execPath, args: ['check.mjs'] };
  writeFileSync('.brainctl/project.json', JSON.stringify({
    schemaVersion: 1, projectId: 'demo', projectRoot: '.', defaultBaseBranch: 'main', executionMode: 'default',
    worker: { type: 'fake' }, reviewer: { type: 'local-rule' }, allowedPaths: spec.allowedPaths,
    qualityGates: { task: [gate], stage: [gate] },
  }, null, 2));
  writeFileSync('check.mjs', [
    "import assert from 'node:assert/strict';",
    "import { exportRow } from './src/export.mjs';",
    "assert.equal(exportRow('BR-42', 1250), 'BR-42,12.50');",
    "assert.equal(exportRow('BR-43', 5), 'BR-43,0.05');",
    "console.log(exportRow('BR-42', 1250));",
    '',
  ].join('\n'));
  git(projectRoot, 'add', '.gitignore', '.brainctl', 'check.mjs');
  git(projectRoot, 'commit', '-qm', 'Specify CSV acceptance checks');
}

async function interruptReview() {
  const { resolved } = loadRuntimeProjectConfig(projectRoot);
  const config = readSqliteConfigFromEnv(projectRoot);
  const store = SqliteStateStore.create(config.path);
  try {
    new SqliteMigrationRunner(config, store.getDatabase()).applyPending();
    const now = new Date().toISOString();
    await store.createRun({
      id: runId, projectId: 'demo', projectRoot, requestText: spec.goal, status: 'planning',
      createdAt: now, updatedAt: now, executionConfigSnapshot: createExecutionConfigSnapshot(resolved),
    });
    await store.createStage({ id: stageId, runId, stageNumber: 1, title: '订单 CSV', status: 'pending' });
    await store.createTask({
      id: spec.taskId, runId, title: spec.title, specJson: spec, status: 'pending', createdAt: now, updatedAt: now,
    });
    await store.createEvent({ id: 'demo-plan', runId, eventType: 'plan_created', eventData: { synthetic: true } });
    assert.ok(store.startApprovedRun(runId, stageId));

    // Inject only in this child. Neither runner can launch an external model.
    // The persisted config always uses the offline worker and local reviewer.
    let calls = 0;
    const worker: ProcessRunner = {
      async run({ cwd }) {
        assert.equal(++calls, 1);
        mkdirSync(join(cwd, 'src'));
        writeFileSync(join(cwd, file), [
          'export function exportRow(id, cents) {',
          "  return [id, (cents / 100).toFixed(2)].join(',');",
          '}', '',
        ].join('\n'));
        git(cwd, 'add', '--', file);
        git(cwd, 'commit', '-qm', 'Export an order total as a CSV row');
        const result: WorkerResult = {
          taskId: spec.taskId, status: 'completed', summary: '生成订单 CSV 导出函数', filesChanged: [file],
          commitHash: git(cwd, 'rev-parse', 'HEAD'), checks: [], scopeViolations: [], risks: [],
          unresolvedQuestions: [], productDecisionRequired: false,
          tokenUsage: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0 },
        };
        return {
          pid: null, exitCode: 0, stdout: ['BEGIN_WORKER_RESULT_JSON', JSON.stringify(result), 'END_WORKER_RESULT_JSON'].join('\n'),
          stderr: '', timedOut: false, aborted: false, terminatedAfterWorkerResult: false, durationMs: 0,
        };
      },
    };
    const reviewer = new FakeCodexProcessRunner();
    reviewer.setDefaultResult({ stdout: '', stderr: 'Simulated review outage', exitCode: 9, durationMs: 0 });
    const scheduler = new StageScheduler(store, {
      ...schedulerConfigFromResolved(resolved, true),
      allowRealWorker: true, piProcessRunner: worker,
      allowRealReviewer: true, codexProcessRunner: reviewer,
    });
    await scheduler.startRun(runId);
    assert.equal(calls, 1);
    assert.equal((await store.getActivePauseForStage(stageId))?.reasonCode, 'reviewer_unavailable');
  } finally {
    await store.close();
  }
}

createProject();
await interruptReview();
