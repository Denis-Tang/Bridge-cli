import { Command } from 'commander';
import { existsSync } from 'node:fs';
import { readSqliteConfigFromEnv } from '../../state/sqlite-config.js';
import { SqliteStateStore } from '../../state/sqlite-store.js';
import type { RunRecord, StateQueryStore } from '../../state/state-store.js';
import type { StageRecord } from '../../types/m2-types.js';
import type { RunProgressSnapshot } from '../../types/m3-types.js';
import { TERMINAL_RUN_STATUSES } from '../../core/state-machine.js';
import { evaluateG1Approvals, isDisposableProject } from '../../core/decision-gate.js';
import { createPlatformSampler } from '../../core/resource-sampler.js';
import {
  buildStatusSnapshot, displayExitReason, getPidState, readRunActions, readRunCost, readRunPause,
  sampleSystem, summarizeProgress, tasksForStage,
} from '../../core/status-snapshot.js';

export const statusCommand = new Command('status')
  .description('查看当前运行状态')
  .argument('[run-id]', '可选的 run ID，查看指定 run 的详情')
  .option('--json', '以 JSON 格式输出状态快照')
  .option('--project <path>', '项目根目录；用于解析默认数据库路径')
  .option('--db <path>', 'SQLite 状态库路径；优先于 BRAINCTL_SQLITE_PATH')
  .action(async (runId?: string, options?: { json?: boolean; project?: string; db?: string }) => {
    const config = readSqliteConfigFromEnv(options?.project, options?.db);

    if (!existsSync(config.path)) {
      if (options?.json) {
        console.log(JSON.stringify({ error: 'db_not_initialized', message: '数据库文件尚未创建' }));
      } else {
        console.log('='.repeat(50));
        console.log('  brainctl status');
        console.log('='.repeat(50));
        console.log(`  未找到状态库 ${config.path}`);
        console.log('  检查 --project 或 --db 指向的路径。新项目可先运行 brainctl init 预览配置。');
        console.log('='.repeat(50));
      }
      return;
    }

    try {
      const store = SqliteStateStore.openReadonly(config.path);
      try {
        const sampler = createPlatformSampler();
        if (options?.json) {
          const snapshot = await buildStatusSnapshot({ store, sampler, userMaxParallel: 4, dbPath: config.path }, runId);
          console.log(JSON.stringify(snapshot, null, 2));
        } else {
          console.log('  brainctl status · ' + config.path);
          const system = await sampleSystem(sampler, 4);
          if (system.degraded) {
            console.log('  资源采样受限 · ' + system.degradeReason);
          } else {
            const { cpu, memory, piProcesses, budget } = system;
            const available = budget.dispatchPaused ? `暂停 (${budget.pauseReason})` : budget.current;
            console.log(`  CPU ${cpu.usagePercent.toFixed(0)}% · 内存 ${memory.usagePercent.toFixed(0)}% · Pi ${piProcesses.activeCount}/${piProcesses.hardCap} · 并发预算 ${available}`);
          }
          if (runId) await showRunDetail(store, runId, config.path);
          else await showSummary(store);
        }
      } finally {
        await store.close();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (options?.json) {
        console.log(JSON.stringify({ error: 'status_failed', message: msg }));
      } else {
        console.error('  x 错误: ' + msg);
      }
      process.exitCode = 1;
    }

    if (!options?.json) {
      console.log('='.repeat(50));
    }
  });

function formatProgress(progress: RunProgressSnapshot): string {
  const { mergedTasks, totalTasks, completedStages, totalStages, workerCompletedTasks, approvedTasks } = progress;
  const parts = [`任务已合并 ${mergedTasks}/${totalTasks}`, `阶段已完成 ${completedStages}/${totalStages}`];
  if (workerCompletedTasks) parts.push(`${workerCompletedTasks} 个任务已产出结果，待验证或审查`);
  if (approvedTasks) parts.push(`${approvedTasks} 个任务已获批准，待合并`);
  return parts.join(' · ');
}

function pauseReason(code: string): string {
  switch (code) {
    case 'reviewer_unavailable': return '任务审查服务暂不可用（reviewer_unavailable）';
    case 'stage_reviewer_unavailable': return '阶段审查服务暂不可用（stage_reviewer_unavailable）';
    default: return code;
  }
}

async function showSummary(store: StateQueryStore): Promise<void> {
  const runs = await store.listRecentRuns();
  if (runs.length === 0) {
    console.log('  暂无运行记录。');
    return;
  }
  console.log('  最近运行');
  for (const run of runs) {
    const stages = await store.listStages(run.id);
    const progress = summarizeProgress(await store.listTasks(run.id), stages);
    const { pause } = await readRunPause(store, run, stages);
    console.log(`  ${getStatusIcon(run.status)} ${run.id}  [${run.status}]  ${run.createdAt.slice(0, 19)}`);
    console.log(`    ${formatProgress(progress)}`);
    if (pause) console.log(`    暂停 · ${pauseReason(pause.reasonCode)}`);
    console.log(`    ${run.projectRoot} · ${getDisplayText(run)}`);
  }
  console.log('  使用 brainctl status <run-id> 查看详情，沿用当前 --project 或 --db。');
}

async function showRunDetail(store: StateQueryStore, runId: string, dbPath: string): Promise<void> {
  const run = await store.getRun(runId);
  if (!run) {
    console.log('  x Run ' + runId + ' 不存在。');
    return;
  }

  console.log('  Run: ' + run.id);
  console.log('  状态: ' + getStatusIcon(run.status) + ' ' + run.status);
  console.log('  项目: ' + run.projectRoot);
  console.log('  需求: ' + getDisplayText(run));
  console.log('  创建: ' + run.createdAt);
  if (run.finishedAt) console.log('  完成: ' + run.finishedAt);

  const stages = await store.listStages(runId);
  const tasks = await store.listTasks(runId);
  const events = await store.listEvents(runId);
  console.log('  ' + formatProgress(summarizeProgress(tasks, stages)));
  const planReady = stages.length > 0 && tasks.length > 0 && events.some(event => event.eventType === 'plan_created');
  const simulation = events.some(event => {
    if (event.eventType !== 'plan_created' || !event.eventDataJson) return false;
    try { return JSON.parse(event.eventDataJson).synthetic === true; } catch { return false; }
  });
  await showNextStep(store, run, stages, planReady, dbPath, simulation);

  if (stages.length > 0) {
    const locks = await store.getActiveLocksForRun(runId);
    console.log('');
    console.log('  阶段 (' + stages.length + '):');
    for (const stage of stages) {
      const icon = getStatusIcon(stage.status);
      console.log('    ' + icon + ' Stage ' + stage.stageNumber + ': ' + stage.title + ' [' + stage.status + ']');
      if (stage.baseCommit) console.log('       base: ' + stage.baseCommit);
      if (stage.integrationBranch) console.log('       int branch: ' + stage.integrationBranch);

      const attempts = await store.listAttemptsByStage(stage.id);
      const stageTasks = tasksForStage(stage, tasks, attempts);
      for (const task of stageTasks) {
        console.log(`      ${getStatusIcon(task.status)} ${task.id} [${task.status}] · ${task.title}`);
      }
      if (attempts.length > 0) {
        for (const att of attempts) {
          const attIcon = getStatusIcon(att.status);
          console.log(`      ${attIcon} ${att.taskId} · Attempt ${att.attemptNumber} [${att.status}] · ${att.id}`);
          if (att.piPid != null) {
            console.log(`         PID: ${att.piPid} (${getPidState(att.piPid)})`);
          }
          if (att.worktreePath) console.log('         worktree: ' + att.worktreePath);
          if (att.exitReason) console.log('         exit: ' + displayExitReason(att.exitReason));
          if (att.resultSource !== 'pi') console.log('         source: ' + att.resultSource + (att.adoptedCommit ? ' (' + att.adoptedCommit + ')' : ''));
          if (att.startedAt) console.log('         started: ' + att.startedAt);
          if (att.stoppedAt) console.log('         stopped: ' + att.stoppedAt);
        }
      }

      const taskIds = new Set(stageTasks.map(t => t.id));
      const stageLocks = locks.filter(l => taskIds.has(l.taskId) && l.status === 'locked');
      if (stageLocks.length > 0) {
        console.log('       Active locks:');
        for (const l of stageLocks) {
          console.log('         lock: ' + l.filePath + ' (task: ' + l.taskId + ', ' + l.lockType + ')');
        }
      }

      const batches = await store.listIntegrationBatches(stage.id);
      if (batches.length > 0) {
        for (const batch of batches) {
          console.log('       integration: ' + batch.status + ' (branch: ' + batch.integrationBranch + ')');
          if (batch.mergeCommitHash) console.log('         commit: ' + batch.mergeCommitHash);
          if (batch.conflictsJson) console.log('         conflicts: ' + batch.conflictsJson);
          console.log('         review coverage: ' + batch.reviewCoverageStatus + (batch.reviewedThroughCommit ? ' through ' + batch.reviewedThroughCommit : ''));
        }
      }
    }
  }

  const cost = await readRunCost(store, runId);
  if (cost?.breakdown) {
    const breakdown = Object.entries(cost.breakdown).map(([name, count]) => `${name} ${count}`);
    console.log(`  调用配额: ${cost.committed}/${cost.limit}（无单位，非金额） ｜ ${breakdown.join(' ｜ ')}`);
  }
  const selfCheck = events.filter(event => event.eventType === 'pi_guard_selfcheck').at(-1);
  if (selfCheck) {
    try {
      const data = JSON.parse(selfCheck.eventDataJson || '{}') as Record<string, unknown>;
      const ok = data.ok === true;
      const version = data.piVersion ?? 'unknown';
      const verified = data.verifiedPiVersion ?? 'unknown';
      const drift = data.versionMismatch === true;
      const cat = data.failureCategory ? `（${data.failureCategory}）` : '';
      console.log(`  guard 自检: ${ok ? '通过' : 'FAILED'} · pi ${version}${drift ? ` ≠ 已验证 ${verified}（版本漂移）` : ''}${cat}`);
    } catch { /* unparsable event is not fatal */ }
  }

  if (events.length > 0) {
    console.log('');
    console.log('  Events (' + events.length + '):');
    // Show last 20 events
    for (const ev of events.slice(-20)) {
      console.log('    ' + ev.createdAt.substring(11, 19) + ' ' + ev.eventType);
    }
  }

  // ── M5: Reconciliation summary (read-only, from persisted report) ──
  const latestReport = await store.getLatestReconciliationReport(runId);
  if (latestReport) {
    console.log('');
    console.log('  Reconciled: ' + latestReport.appliedCount + ' applied, ' +
      latestReport.blockingCount + ' blocking remaining');
    if (latestReport.finishedAt) {
      console.log('  Last apply: ' + latestReport.finishedAt.substring(0, 19));
    }
  } else {
    console.log('');
    console.log('  Reconciled: 未执行过 reconciliation apply（状态未经收敛验证）');
  }
}

async function showNextStep(
  store: StateQueryStore, run: RunRecord, stages: StageRecord[], planReady: boolean, dbPath: string, simulation: boolean,
): Promise<void> {
  if (TERMINAL_RUN_STATUSES.includes(run.status)) return;
  const decisions = await store.listApprovalDecisions(run.id);
  if (run.status === 'planning' && evaluateG1Approvals(decisions).blocked) {
    console.log('  计划审批已拒绝、撤销或过期，请重新规划。');
    return;
  }
  const pending = decisions.filter(d => d.status === 'pending');
  const { pause, pausedCount, resume, nextAction } = await readRunActions(store, run, stages, pending.length, dbPath);
  if (pause) console.log(`  暂停 · ${pauseReason(pause.reasonCode)} · ID ${pause.id}`);
  for (const decision of pending) {
    console.log(`  待审批 [${decision.gate}] ${decision.decisionType} · ${decision.id}`);
  }
  if (pausedCount && !pause) {
    console.log('  无法确定当前暂停记录。请先用 brainctl reconcile 只读诊断。');
    return;
  }
  if (pause) {
    if (!pause.recoverable) {
      console.log('  该暂停不可直接恢复。请先用 brainctl reconcile 只读诊断。');
      return;
    }
    if (pause.reasonCode === 'reviewer_unavailable' || pause.reasonCode === 'stage_reviewer_unavailable') {
      console.log(simulation
        ? '  下一步 · 这是离线模拟的中断。核对已有提交后，可确认重试本地审查，无需登录。'
        : '  下一步 · 先检查审查服务的登录状态和连接。服务恢复后，再确认是否重试审查。');
    }
    if (pause.requiredApprovalType && !pending.some(d => d.id === pause.decisionId)) {
      console.log(`  需要 ${pause.requiredApprovalType} 审批 · ${pause.decisionId ?? '缺少决策 ID'}`);
    }
    if (nextAction) {
      console.log(`  处理暂停原因后，可执行 ${nextAction}`);
    } else {
      console.log('  使用 brainctl resume 恢复时，必须用 --confirm-pause 指定当前暂停 ID。');
      if (pending.length) console.log('  逐项核实后，用 --approve 指定同意的决策 ID。');
      if (resume?.requiresDecisionNote) {
        console.log('  请同时提供 --decision-note 说明产品决策。');
      }
    }
  } else if (run.status === 'planning') {
    if (!planReady) {
      console.log('  计划尚未完整生成，无法批准。请检查规划进度或失败记录。');
      return;
    }
    console.log(pending.length
      ? '  审阅计划后，使用 brainctl run 和 --approve 逐项确认决策。'
      : '  审阅计划后，使用 brainctl run 批准执行。');
  } else {
    return;
  }
  if (!isDisposableProject(run.projectRoot)) {
    console.log('  仅在明确授权修改真实项目时，额外传入 --allow-real-project。');
  }
}

/**
 * Get display-safe text for a run record.
 * Shows encrypted/legacy_plaintext/unavailable status appropriately.
 */
function getDisplayText(run: RunRecord): string {
  if (run.encryptedRequestText) {
    return '[encrypted]';
  }
  if (!run.requestText || run.requestText.length === 0) {
    return '[unavailable]';
  }
  if (run.requestText === '[ENCRYPTED]' || run.requestText === '[UNAVAILABLE]') {
    return `[${run.requestText.slice(1, -1).toLowerCase()}]`;
  }
  // Legacy plaintext - show truncated
  return `[legacy] ${run.requestText.substring(0, 50)}`;
}

function getStatusIcon(status: string): string {
  switch (status) {
    case 'completed':
    case 'merged':
      return 'v';
    case 'approved':
      return 'v';  // attempt approved = review passed (but not yet merged)
    case 'running':
    case 'ready':
    case 'worker_completed':
    case 'integrating':
      return '>';
    case 'failed':
    case 'rejected':
    case 'merge_blocked':
      return 'x';
    case 'paused':
    case 'pending':
    case 'planning':
      return '|';
    case 'canceled':
    case 'interrupted':
      return 'o';
    case 'rework_required':
      return '~';
    default:
      return '.';
  }
}
