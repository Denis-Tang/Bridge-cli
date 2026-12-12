// Exercise the actual npm artifact outside the checkout, including the two
// separate processes involved in a manual pause and resume. No model calls.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const temp = mkdtempSync(join(tmpdir(), 'bridge package '));
const cwd = join(temp, 'consumer');
const npm = (directory, ...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  cwd: directory, stdio: 'inherit', windowsHide: true,
});

try {
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'package.json'), '{"private":true}');
  npm(root, 'pack', '--silent', '--pack-destination', temp);
  const archive = readdirSync(temp).find(f => f.endsWith('.tgz'));
  assert.ok(archive);
  npm(cwd, 'install', '--ignore-scripts', '--omit=dev', '--prefer-offline', '--no-audit', '--no-fund', join(temp, archive));

  const installed = join(cwd, 'node_modules', 'bridge-orchestrator');
  const bin = join(cwd, 'node_modules', '.bin');
  const cli = join(installed, 'dist', 'cli', 'brainctl.js');
  for (const name of ['bridge', 'brainctl']) {
    assert.ok(existsSync(join(bin, name + (process.platform === 'win32' ? '.cmd' : ''))));
  }
  for (const name of ['src', 'tests', '.cache', 'scripts']) assert.ok(!existsSync(join(installed, name)));
  const env = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp };
  for (const key of Object.keys(env)) if (/^(GIT_|BRAINCTL_|NODE_PATH)/i.test(key)) delete env[key];
  const invoke = (args, code = 0, extra = {}) => {
    const child = spawnSync(process.execPath, [cli, ...args], {
      cwd, env: { ...env, ...extra }, encoding: 'utf8', windowsHide: true, timeout: 60_000,
    });
    if (child.error) throw child.error;
    assert.equal(child.status, code, child.stdout + child.stderr);
    return child.stdout;
  };

  assert.match(invoke(['doctor']), /15\/15/);
  assert.match(invoke(['db', 'migrate', '--dry-run']), /待迁移: 15/);
  assert.ok(!existsSync(join(cwd, '.brainctl')));

  const sentinel = join(cwd, 'unrelated.sqlite');
  writeFileSync(sentinel, 'unchanged');
  const contaminated = { GIT_DIR: cwd, GIT_WORK_TREE: cwd, BRAINCTL_SQLITE_PATH: sentinel };
  const demo = JSON.parse(invoke(['demo', '--json'], 0, contaminated));
  assert.equal(demo.synthetic, true);
  assert.equal(demo.status, 'completed');
  assert.equal(demo.paused.commit, demo.result.reviewedCommit);
  assert.equal(demo.paused.attemptId, demo.result.attemptId);
  assert.equal(demo.result.attempts, 1);
  assert.equal(demo.result.example, 'BR-42,12.50');
  assert.equal(readFileSync(sentinel, 'utf8'), 'unchanged');
  assert.ok(!existsSync(join(cwd, '.git')));
  assert.ok(!readdirSync(temp).some(name => name.startsWith('bridge-demo-')));

  const manual = JSON.parse(invoke(['demo', '--pause', '--json']));
  assert.equal(manual.status, 'paused');
  const target = [manual.runId, '--project', manual.projectRoot, '--db', manual.dbPath];
  const status = () => JSON.parse(invoke(['status', ...target, '--json'])).runs[0];
  const before = status();
  assert.equal(before.resume.requiredApprovalType, 'review_retry');
  assert.equal(before.progress.workerCompletedTasks, 1);
  assert.equal(before.progress.mergedTasks, 0);
  assert.equal(before.nextAction, null);
  const resume = ['resume', ...target, '--approve', before.resume.decisionId, '--confirm-pause'];
  invoke([...resume, 'stale'], 1);
  assert.equal(status().resume.pendingApprovals, 1);
  const worktree = before.stages[0].tasks[0].attempts[0].worktreePath;
  const untracked = join(worktree, 'manual-edit.txt');
  writeFileSync(untracked, 'preserve');
  invoke([...resume, before.pauseId], 1);
  assert.equal(status().resume.pendingApprovals, 1);
  assert.equal(readFileSync(untracked, 'utf8'), 'preserve');
  rmSync(untracked);
  invoke([...resume, before.pauseId]);
  const after = status();
  assert.equal(after.status, 'completed');
  assert.equal(after.progress.mergedTasks, 1);
  assert.equal(after.pauseId, null);
  assert.equal(after.stages[0].tasks[0].latestReview.reviewedThroughCommit, manual.paused.commit);
  assert.deepEqual(after.stages[0].tasks[0].attempts.map(a => a.id), [manual.paused.attemptId]);
  console.log('✓ Installed CLI verified. Offline demo, stale pause, changed worktree and same-commit resume passed.');
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
