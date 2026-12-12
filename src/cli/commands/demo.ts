import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Command } from 'commander';
import { DEFAULT_SQLITE_PATH } from '../../state/sqlite-config.js';
import type { RunSnapshot, StatusSnapshot } from '../../types/m3-types.js';

type DemoOptions = { json?: boolean; pause?: boolean };

function demoEnvironment(sandbox: string) {
  // Git hooks can export GIT_DIR and GIT_WORK_TREE. No parent repository,
  // SQLite override, model credentials, or user Git hooks belong in this demo.
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|LANG|LC_ALL|TEMP|TMP|TMPDIR)$/i.test(key)) env[key] = value;
  }
  return {
    ...env, HOME: sandbox, USERPROFILE: sandbox,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(sandbox, 'gitconfig'),
  };
}

function simulate(options: DemoOptions) {
  const sandbox = mkdtempSync(join(tmpdir(), 'bridge-demo-'));
  const projectRoot = join(sandbox, '.brainctl-dev', 'orders');
  const dbPath = join(projectRoot, DEFAULT_SQLITE_PATH);
  const env = demoEnvironment(sandbox);
  const cli = resolve(import.meta.dirname, '../brainctl.js');
  const log = (line: string) => { if (!options.json) console.log(line); };
  const run = (exe: string, ...args: string[]) => {
    const child = spawnSync(exe, args, { cwd: projectRoot, env, encoding: 'utf8', windowsHide: true });
    if (child.error) throw child.error;
    if (child.status !== 0) {
      const detail = [child.stdout, child.stderr].join('\n').trim().slice(-1400);
      throw new Error(detail || `演示子进程退出，状态 ${child.status}`);
    }
    return child.stdout.trim();
  };
  function status(): RunSnapshot {
    const snapshot: StatusSnapshot = JSON.parse(run(process.execPath, cli, 'status', 'demo', '--json'));
    assert.equal(snapshot.runs?.length, 1, '演示运行不存在');
    return snapshot.runs[0];
  }

  let keep = false;
  try {
    mkdirSync(projectRoot, { recursive: true });
    log('Bridge  ·  订单 CSV 导出  ·  离线演示');
    log('使用临时 Git 仓库和 SQLite，模拟施工与审查，不调用模型。\n');
    log('1/3  创建导出函数，运行金额格式测试…');
    run(process.execPath, resolve(import.meta.dirname, '../demo-project.js'));
    const before = status();
    const task = before.stages[0].tasks[0];
    assert.equal(before.pausedReason, 'reviewer_unavailable');
    assert.equal(before.progress.workerCompletedTasks, 1);
    assert.equal(before.progress.mergedTasks, 0);
    assert.equal(before.resume?.requiredApprovalType, 'review_retry');
    const pauseId = before.pauseId;
    const decisionId = before.resume?.decisionId;
    const commit = task.latestReview?.reviewedThroughCommit;
    assert.ok(pauseId && decisionId && commit && task.latestReview?.reviewerUnavailable, '缺少中断或提交证据');
    assert.equal(task.attempts.length, 1);
    const attemptId = task.attempts[0].id;
    assert.equal(run('git', 'ls-tree', '--name-only', 'main', '--', 'src/export.mjs'), '', '暂停时不应提前合并');
    const paused = { pauseId, decisionId, reason: before.pausedReason, attemptId, commit };
    log(`     已提交 ${commit.slice(0, 8)}  ·  任务 ${attemptId}`);
    log('2/3  模拟审查服务中断，主分支尚未合并。');
    log('     已保存施工结果，只需重新审查。');

    if (options.pause) {
      const target = `--project "${projectRoot}" --db ${DEFAULT_SQLITE_PATH}`;
      log(`\n已保留临时项目 ${projectRoot}`);
      log('这次中断由演示模拟，无需登录。先核对状态，确认后再执行第二条命令。');
      // Also works from a source checkout where no global "bridge" is installed.
      // Only print copyable commands if the paths are safe inside shell quotes.
      if ([cli, projectRoot].every(p => /^[\p{L}\p{N} _.:/\\()~-]+$/u.test(p))) {
        const command = `node "${cli}"`;
        log(`  ${command} status demo ${target}`);
        log(`  ${command} resume demo ${target} --confirm-pause ${pauseId} --approve ${decisionId}`);
      } else {
        log(`进入临时项目后使用 bridge status demo，恢复时指定暂停 ID ${pauseId} 和决策 ID ${decisionId}。`);
      }
      log(`演示结束后可自行删除本次临时目录 ${sandbox}`);
      keep = true;
      return { synthetic: true, status: 'paused', runId: before.id, sandbox, projectRoot, dbPath, paused };
    }

    log('3/3  在新进程确认演示暂停，复用原提交，重新审查并合并…');
    run(process.execPath, cli, 'resume', 'demo', '--confirm-pause', pauseId, '--approve', decisionId);
    const after = status();
    const stage = after.stages[0];
    const reviewed = stage.tasks[0];
    assert.equal(after.status, 'completed');
    assert.equal(after.pauseId, null);
    assert.equal(after.progress.mergedTasks, 1);
    assert.deepEqual(reviewed.attempts.map(a => a.id), [attemptId], '恢复不应重复施工');
    assert.equal(reviewed.latestReview?.reviewedThroughCommit, commit);
    assert.equal(reviewed.latestReview.mergeAllowed, true);
    assert.equal(stage.integration?.reviewCoverageStatus, 'complete');
    assert.equal(stage.activeLocks.length, 0);
    const head = run('git', 'rev-parse', 'main');
    assert.equal(stage.integration.targetMergeCommit, head);
    run('git', 'merge-base', '--is-ancestor', commit, head);
    assert.equal(run('git', 'log', '-1', '--format=%H', 'main', '--', 'src/export.mjs'), commit);
    const example = run(process.execPath, 'check.mjs');
    assert.equal(example, 'BR-42,12.50');
    log(`     已验证 main @ ${head.slice(0, 8)}  ·  输出 ${example}`);
    log('\n完成  ·  1 次施工  ·  0 次重复施工  ·  最终审查覆盖完整');
    return {
      synthetic: true, status: after.status, runId: before.id, paused,
      result: {
        attemptId: reviewed.attempts[0].id, attempts: reviewed.attempts.length,
        reviewedCommit: reviewed.latestReview.reviewedThroughCommit, targetCommit: head,
        reviewCoverage: stage.integration.reviewCoverageStatus, example,
      },
    };
  } finally {
    if (!keep) rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 });
  }
}

export const demoCommand = new Command('demo')
  .description('离线体验审查中断、复用已有提交和最终合并，无需模型或密钥')
  .option('--pause', '停在审查中断处，保留临时项目以便手动查看及恢复')
  .option('--json', '输出可验证的提交和恢复记录')
  .action((options: DemoOptions) => {
    try {
      const report = simulate(options);
      if (options.json) console.log(JSON.stringify(report, null, 2));
      else if (!options.pause) console.log('已清理临时项目。可用 bridge demo --pause 亲自操作恢复。');
    } catch (error) {
      if (!options.json) throw error;
      console.log(JSON.stringify({ synthetic: true, status: 'failed', error: error instanceof Error ? error.message : String(error) }));
      process.exitCode = 1;
    }
  });
