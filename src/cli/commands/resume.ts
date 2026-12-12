import { approveDecision } from '../../core/decision-gate.js';
import { setPerRunBudget } from '../../core/budget-policy-store.js';
import type { PolicyType } from '../../types/m4-types.js';
import { executeRun, runCommand, type RunCommandOptions } from './run-command.js';
import { resolveStagePause } from '../../core/pause-service.js';
import { checkReviewRetryEvidence } from '../../core/resume-evidence.js';
import type { PauseRecord } from '../../types/pause-types.js';

export function requireMatchingPauseConfirmation(
  activePause: PauseRecord | null,
  confirmation: string | undefined,
): PauseRecord {
  if (!activePause) {
    throw new Error('暂停阶段缺少结构化暂停记录 PauseRecord；为避免误恢复已拒绝继续。');
  }
  if (!confirmation) {
    throw new Error(`必须显式传入 --confirm-pause ${activePause.id} 才能恢复该暂停。`);
  }
  if (confirmation !== activePause.id) {
    throw new Error(`pause id does not match active PauseRecord ${activePause.id}`);
  }
  return activePause;
}

/**
 * True when the blocking pause is a COST (amount) budget exhaustion, for which
 * `--increase-budget` (token-only) is useless. Kept pure for unit tests.
 */
export function isCostBudgetPauseReason(reasonCode: string | null | undefined): boolean {
  return ['cost_budget_exceeded', 'cost_ledger_unavailable', 'cost_budget_missing']
    .some((code) => (reasonCode || '').includes(code));
}

/**
 * Locked resume-pause semantics for product_decision pauses. The caller has
 * already validated --confirm-pause via requireMatchingPauseConfirmation.
 * Before approveDecision / resolveStagePause / scheduler side effects, the
 * exact active decision must be approved and a nonblank trimmed decision note
 * must be supplied. Returns the trimmed note that must be persisted.
 */
export function validateProductDecisionResume(
  activePause: PauseRecord | null,
  options: { approve?: string; decisionNote?: string },
): string {
  if (!activePause || activePause.requiredApprovalType !== 'product_decision') {
    return typeof options.decisionNote === 'string' ? options.decisionNote.trim() : '';
  }
  const decisionId = activePause.decisionId;
  if (!decisionId) {
    throw new Error('Active product_decision PauseRecord is missing decisionId; refusing to resume (fail closed).');
  }
  if (options.approve !== decisionId) {
    throw new Error(`--approve 必须精确匹配 active decision ${decisionId}`);
  }
  const decisionNote = typeof options.decisionNote === 'string' ? options.decisionNote.trim() : '';
  if (!decisionNote) {
    throw new Error(`必须显式传入非空 --decision-note <text> 才能恢复 product_decision 暂停 ${activePause.id}。`);
  }
  return decisionNote;
}

interface ResumeOptions extends RunCommandOptions {
  increaseBudget?: number;
  policyType?: PolicyType;
  decisionNote?: string;
  confirmPause?: string;
}

const policyTypes: PolicyType[] = ['codex_plan', 'codex_review_stage', 'stage_review', 'pi_run', 'pi_task', 'pi_attempt'];

export const resumeCommand = runCommand('resume')
  .description('恢复运行，暂停阶段需要显式确认')
  .option('--increase-budget <n>', '提高 Token 预算上限', Number)
  .option('--policy-type <type>', `预算类型 ${policyTypes.join('|')}`)
  .option('--decision-note <text>', '产品决策说明')
  .option('--confirm-pause <pause-id>', '确认当前暂停记录 ID')
  .action((id: string | undefined, options: ResumeOptions) =>
    executeRun('resume', id, options, async (store, run, governance, decision) => {
      const runId = run.id;
      const paused = (await store.listStages(runId)).filter(stage => stage.status === 'paused');
      if (paused.length > 1) throw new Error('多个阶段同时暂停，无法确定要恢复的记录。请先执行 reconcile 诊断。');
      const stage = paused[0];
      if (!stage && (options.confirmPause !== undefined || id === undefined)) {
        throw new Error('当前没有暂停阶段。请核对运行 ID 和暂停记录。');
      }
      const pause = stage
        ? requireMatchingPauseConfirmation(await store.getActivePauseForStage(stage.id), options.confirmPause)
        : null;
      if (pause && !pause.recoverable) throw new Error('当前暂停不可直接恢复，请先执行 reconcile 诊断。');
      if (decision && (decision.gate === 'G1' || (decision.status === 'approved' && pause?.decisionId !== decision.id))) {
        throw new Error('请指定当前暂停所需的执行或合并决策。');
      }
      if (decision?.decisionType === 'product_decision' && decision.id !== pause?.decisionId) {
        throw new Error('产品决策必须与当前暂停记录匹配。');
      }
      // Another pending gate may be acknowledged separately. It must never
      // resolve a product pause or stand in for the user's written answer.
      const separateApproval = pause?.requiredApprovalType === 'product_decision'
        && decision?.status === 'pending' && decision.id !== pause.decisionId;
      const note = separateApproval ? '' : validateProductDecisionResume(pause, options);
      const limit = options.increaseBudget;
      const policyType = options.policyType ?? 'pi_run';
      // Validate all arguments before recording an approval or modifying token limits.
      if (options.policyType !== undefined && limit === undefined) throw new Error('--policy-type 需与 --increase-budget 联用。');
      if (limit !== undefined) {
        if (isCostBudgetPauseReason(pause?.reasonCode)) {
          throw new Error('当前暂停涉及调用配额 costBudget。--increase-budget 仅适用于 Token 限额。');
        }
        if (!governance) throw new Error('请先在目标项目中启用 governance.enabled。');
        if (!policyTypes.includes(policyType)) throw new Error(`无效的 --policy-type：${policyType}`);
        if (!Number.isInteger(limit) || limit < 100 || limit > 10_000_000) {
          throw new Error('--increase-budget 必须是 100 到 10000000 之间的整数。');
        }
      }
      if (pause?.reasonCode === 'reviewer_unavailable') {
        const issue = await checkReviewRetryEvidence(store, pause);
        if (issue) throw new Error(`无法重试审查（${issue}）。请核对原分支、提交和工作区，确保没有未提交或未跟踪的文件。`);
      }
      if (decision?.status === 'pending' && !await approveDecision(store, decision.id)) {
        throw new Error(`无法批准决策 ${options.approve}。`);
      }
      const pending = await store.getPendingApprovals(runId);
      if (separateApproval || pending.length) {
        for (const decision of pending) console.log(`  ${decision.id} · ${decision.gate} · ${decision.decisionType}`);
        console.log('  请逐项确认后再恢复，产品决策需随 --decision-note 一起确认。');
        process.exitCode = options.approve ? 2 : 1;
        return false;
      }
      if (limit !== undefined) {
        await setPerRunBudget(store, runId, policyType, limit, 'pause');
        await store.createEvent({
          id: `${runId}-ev-budget-resume-${Date.now()}`, runId, eventType: 'token_budget_resumed',
          eventData: { policyType, newLimit: limit },
        });
      }
      if (pause) {
        const resolved = await resolveStagePause(store, {
          pauseId: pause.id, stageId: stage.id,
          resolutionNote: pause.requiredApprovalType === 'product_decision'
            ? note : `Confirmed by brainctl resume --confirm-pause ${pause.id}`,
          approvalDecisionId: pause.decisionId,
        });
        if (!resolved) throw new Error(`暂停记录 ${pause.id} 状态已变化，或专用批准尚未生效或已经过期。`);
      }
      const now = new Date().toISOString();
      if (!await store.updateRunStatus(runId, 'running', now)) throw new Error('运行状态已变化，请重新检查。');
      await store.createEvent({
        id: `${runId}-ev-resume-${Date.now()}`, runId, eventType: 'run_resumed', eventData: { resumedAt: now },
      });
      return true;
    }));
