import { Command } from 'commander';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { getGovernanceConfig, isUnexpired, resetGovernanceConfigCache } from '../../core/decision-gate.js';
import { validateRealProjectExecution } from '../../core/real-project-gate.js';
import { StageScheduler } from '../../core/stage-scheduler.js';
import { readSqliteConfigFromEnv } from '../../state/sqlite-config.js';
import { SqliteMigrationRunner } from '../../state/sqlite-migration-runner.js';
import { SqliteStateStore } from '../../state/sqlite-store.js';
import type { RunRecord, StateQueryStore } from '../../state/state-store.js';
import type { ApprovalDecision } from '../../types/m4-types.js';
import { hasBlockingFindings, printPreflightBlocked, runPreflightReconciliation } from './reconcile.js';
import { loadRunConfig, prepareSchedulerConfig, type RunOptions } from './run-config.js';

type RunAction = 'approve' | 'resume';

export interface RunCommandOptions extends RunOptions {
  project?: string;
  db?: string;
  allowRealProject?: boolean;
  approve?: string;
}

export function runCommand(action: RunAction): Command {
  return new Command(action)
    .argument('[run-id]', '省略时仅选择本项目唯一未结束的运行')
    .option('--project <path>', '目标项目，默认当前目录')
    .option('--db <path>', '指定 SQLite 状态库')
    .option('--adaptive-concurrency', '启用自适应并发')
    .option('--max-parallel-tasks <n>', '最大并行任务数 (1-16)', Number)
    .option('--allow-real-project', '授权在真实项目中执行')
    .option('--target-branch <branch>', '目标合并分支')
    .option('--execution-mode <mode>', '执行模式 default|simple|token-efficient')
    .option('--approve <decision-id>', '批准本次运行的指定决策');
}

// Never infer a write target from recency, a truncated list or a different project.
export async function selectRun(
  store: Pick<StateQueryStore, 'getRun' | 'listOpenRunsForProject'>,
  id: string | undefined,
  project?: string,
): Promise<RunRecord> {
  const root = resolve(project ?? '.');
  if (id !== undefined) {
    const run = await store.getRun(id);
    if (!run) throw new Error(`找不到运行 ${id}。`);
    if (project !== undefined && resolve(run.projectRoot) !== root) {
      throw new Error(`运行 ${id} 不属于指定项目。`);
    }
    return run;
  }
  const open = await store.listOpenRunsForProject(root);
  if (!open.length) throw new Error('本项目没有未结束的运行。请检查项目路径或使用 plan 创建计划。');
  if (open.length > 1) {
    throw new Error(`本项目有 ${open.length} 个未结束的运行，请指定运行 ID：${open.map(r => r.id).join('、')}`);
  }
  return open[0];
}

export async function executeRun(
  action: RunAction,
  id: string | undefined,
  options: RunCommandOptions,
  prepare: (store: SqliteStateStore, run: RunRecord, governance: boolean, decision: ApprovalDecision | null) => Promise<boolean>,
): Promise<void> {
  let store: SqliteStateStore | undefined;
  try {
    const config = readSqliteConfigFromEnv(options.project, options.db);
    if (!existsSync(config.path)) throw new Error('没有找到状态库。请检查 --project、--db 或先执行 plan。');
    store = SqliteStateStore.create(config.path);
    const run = await selectRun(store, id, options.project);
    const runId = run.id;
    console.log(`  ${action} · ${runId} · ${run.projectRoot}`);
    const gate = validateRealProjectExecution(run.projectRoot, options.allowRealProject === true);
    if (!gate.allowed) throw new Error(gate.reason);
    if (action === 'approve' && run.status !== 'planning') throw new Error(`只有 planning 状态可以批准，当前为 ${run.status}。`);
    if (action === 'resume' && !['running', 'waiting_decision'].includes(run.status)) {
      throw new Error(`运行状态为 ${run.status}，不能恢复。`);
    }
    const resolved = loadRunConfig(run, options);
    const findings = await runPreflightReconciliation(store, runId, `${action}_preflight`);
    if (hasBlockingFindings(findings)) {
      printPreflightBlocked(findings, runId);
      process.exitCode = 1;
      return;
    }
    resetGovernanceConfigCache();
    const governance = getGovernanceConfig(run.projectRoot).enabled;
    if ((resolved.worker.type === 'real-pi' || resolved.reviewer.type === 'codex-cli')
      && (!governance || !resolved.costBudget)) {
      throw new Error('真实执行或审查需要启用 governance.enabled 并在计划中配置 costBudget。');
    }
    const schedulerConfig = prepareSchedulerConfig(resolved, options, governance);
    if (!schedulerConfig) {
      process.exitCode = 1;
      return;
    }
    new SqliteMigrationRunner(config, store.getDatabase()).applyPending();
    const decision = options.approve ? await store.getApprovalDecision(options.approve) : null;
    if (options.approve) {
      if (!governance) throw new Error('请先在目标项目中启用 governance.enabled。');
      if (!decision || decision.runId !== runId || !isUnexpired(decision)
        || (decision.status !== 'pending' && !(action === 'resume' && decision.status === 'approved'))) {
        throw new Error('该决策不属于当前运行，或已处理、已过期。');
      }
    }
    if (!await prepare(store, run, governance, decision)) return;

    await new StageScheduler(store, schedulerConfig).startRun(runId);
    const status = (await store.getRun(runId))?.status ?? 'unknown';
    console.log(`  ${runId} · ${status}`);
    for (const stage of await store.listStages(runId)) {
      console.log(`  阶段 ${stage.stageNumber} · ${stage.status} · ${stage.title}`);
      if (stage.status === 'paused') {
        const pause = await store.getActivePauseForStage(stage.id);
        if (pause) console.log(`    ${pause.reasonCode} · ${pause.id}`);
      }
    }
    // A normal scheduler return can also mean a pause or a blocked merge.
    if (status !== 'completed') {
      console.log(`  任务尚未完成。请使用 status ${runId} 查看详情。`);
      process.exitCode = 2;
    }
  } catch (err) {
    console.error('  ✗ ' + (err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  } finally {
    await store?.close();
  }
}
