import { approveG1Decision, checkG1Approvable } from '../../core/decision-gate.js';
import { executeRun, runCommand, type RunCommandOptions } from './run-command.js';

export const approveCommand = runCommand('approve')
  .alias('run')
  .description('批准计划并开始执行')
  .option('--auto', '仅在没有待确认决策时执行')
  .action((id: string | undefined, options: RunCommandOptions & { auto?: boolean }) =>
    executeRun('approve', id, options, async (store, run) => {
      const runId = run.id;
      const stages = await store.listStages(runId);
      const first = stages[0];
      // Planning creates the run before contacting Codex. Failed and incomplete
      // plans must never turn into an empty, apparently successful execution.
      if (!first || !(await store.listTasks(runId)).length || !(await store.listEvents(runId, 'plan_created')).length) {
        throw new Error('计划尚未完整生成，无法批准。请用 status 查看规划结果。');
      }
      if (stages.some(stage => stage.status === 'paused')) {
        throw new Error('暂停阶段必须使用 resume --confirm-pause <pause-id> 恢复。');
      }
      const active = (await store.listOpenRunsForProject(run.projectRoot))
        .find(other => other.id !== runId && other.status !== 'planning');
      if (active) throw new Error(`项目已有活动运行 ${active.id}，请先完成或取消它。`);

      if (options.approve && !await approveG1Decision(store, options.approve)) {
        throw new Error('请指定待确认的 G1 决策。');
      }
      const { blocked, pendingDecisions } = await checkG1Approvable(store, runId);
      if (blocked) throw new Error('计划审批已拒绝、撤销或过期，请重新规划。');
      if (pendingDecisions.length) {
        console.log('  仍需逐项确认，请使用 --approve <decision-id>：');
        for (const decision of pendingDecisions) console.log(`    ${decision.id} · ${decision.decisionType}`);
        process.exitCode = options.approve ? 2 : 1;
        return false;
      }
      if (!store.startApprovedRun(runId, first.id)) throw new Error('项目、运行或审批状态已变化，请重新检查。');
      return true;
    }));
