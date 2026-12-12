// Real Git and SQLite evidence, disposable project, no Pi or Codex process.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { autoAdoptVerifiableCommitEvidence } from '../../src/cli/commands/recover.js';
import {
  makeRecoveryGitRepo, makeRecoveryStore, makeRecoveryTaskSpec, teardownRecovery,
} from '../acceptance/helpers/recovery-fixtures.js';

const teardowns: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const teardown of teardowns.splice(0)) await teardown();
});

async function makeCandidate(gate = 'process.exit(0)', attemptStatus: 'running' | 'worker_completed' = 'running') {
  const { tmp, projectRoot } = makeRecoveryGitRepo();
  const store = await makeRecoveryStore(tmp);
  teardowns.push(() => teardownRecovery({ tmp, store }));
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd: projectRoot, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }
  function commit(file = 'src/result.ts') {
    const target = path.join(projectRoot, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, 'export const result = 1;\n');
    git('add', '--', file);
    git('commit', '-qm', 'candidate');
    return git('rev-parse', 'HEAD');
  }

  mkdirSync(path.join(projectRoot, '.brainctl'), { recursive: true });
  writeFileSync(path.join(projectRoot, '.brainctl/project.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'recovery-test', projectRoot: '.', defaultBaseBranch: 'main',
    allowedPaths: ['src/', 'docs/'],
    qualityGates: {
      task: [{ name: 'verify', command: 'node', args: ['-e', gate], timeoutMs: 5000 }],
      stage: [],
    },
  }));
  git('add', '.brainctl/project.json');
  git('commit', '-qm', 'add task quality gate');

  const now = new Date().toISOString();
  await store.createRun({
    id: 'r', projectId: 'p', projectRoot, requestText: 'recover', status: 'running', createdAt: now, updatedAt: now,
  });
  await store.createStage({ id: 's', runId: 'r', stageNumber: 1, title: 'S1', status: 'running' });
  await store.createTask({
    id: 't', runId: 'r', title: 'T1', status: 'running', createdAt: now, updatedAt: now,
    specJson: makeRecoveryTaskSpec('t', 1, 'src/result.ts'),
  });
  await store.createAttempt({ id: 'a', taskId: 't', stageId: 's', attemptNumber: 1, status: attemptStatus });
  await store.updateAttemptResult('a', { worktreePath: projectRoot, branchName: 'main' });
  await store.recordAttemptProvenance({
    attemptId: 'a', runId: 'r', stageId: 's', taskId: 't', baseCommit: git('rev-parse', 'HEAD'),
    expectedBranch: 'main', expectedWorktree: projectRoot,
    taskPacketHash: 'a'.repeat(64), implementationPromptHash: 'b'.repeat(64),
    workerId: 'bc-auto', sessionId: 'r:a',
  });

  const auto = () => autoAdoptVerifiableCommitEvidence({ store, attemptId: 'a', projectRoot });
  async function manual(sha: string, ...options: string[]) {
    // Commander retains parsed flags. Exercise each approval with a fresh command.
    vi.resetModules();
    const { recoverCommand } = await import('../../src/cli/commands/recover.js');
    return recoverCommand.parseAsync([
      'attempt', 'a', '--commit', sha, '--db', store.getPath(), ...options,
    ], { from: 'user' });
  }
  async function expectUnchanged() {
    expect(await store.getAttempt('a')).toMatchObject({ status: attemptStatus, adoptedCommit: null });
    expect(await store.getActivePauseForStage('s')).toBeNull();
    expect(await store.getActiveLocksForRun('r')).toHaveLength(0);
    expect(await store.listActualPathClaims('s')).toHaveLength(0);
    expect(await store.listEvents('r', 'recovery_adopted')).toHaveLength(0);
  }
  return { store, projectRoot, commit, auto, manual, expectUnchanged };
}

describe('recovery from worktree evidence', () => {
  it('auto-adopts a verifiable HEAD with no WorkerResult and pauses for review', async () => {
    const { store, commit, auto } = await makeCandidate();
    const head = commit();
    const outcome = await auto();
    expect(outcome).toMatchObject({ adopted: true, commit: head });
    expect(outcome.pauseId).toBeTruthy();
    const attempt = await store.getAttempt('a');
    expect(attempt).toMatchObject({
      status: 'worker_completed', resultSource: 'worker_auto_recovery', adoptedCommit: head,
    });
    expect(JSON.parse(attempt!.workerResultJson!)).toMatchObject({
      commitHash: head, checks: [{ name: 'verify', status: 'passed' }], risks: [],
    });
    expect(await store.getTask('t')).toMatchObject({ status: 'worker_completed' });
    expect(await store.getStage('s')).toMatchObject({ status: 'paused' });
    expect(await store.getActivePauseForStage('s')).toMatchObject({ id: outcome.pauseId, reasonCode: 'recovery_adopted' });
    expect(await auto()).toEqual({ adopted: false, reason: 'worker result already present' });
    expect(await store.listEvents('r', 'recovery_adopted')).toHaveLength(1);
  });

  it('rejects HEAD at the stage base', async () => {
    const { auto, expectUnchanged } = await makeCandidate(undefined, 'worker_completed');
    expect(await auto()).toMatchObject({ adopted: false, reason: expect.stringContaining('no diff') });
    await expectUnchanged();
  });

  it('rejects dirty worktrees before running the gate', async () => {
    const { projectRoot, commit, auto, expectUnchanged } = await makeCandidate('process.exit(1)');
    commit();
    writeFileSync(path.join(projectRoot, 'untracked.txt'), 'residue\n');
    expect(await auto()).toMatchObject({ adopted: false, reason: expect.stringContaining('not clean') });
    await expectUnchanged();
  });

  it('requires explicit manual approval to expand a frozen TaskSpec within the project scope', async () => {
    const { store, commit, auto, manual, expectUnchanged } = await makeCandidate();
    const head = commit('docs/extra.md');
    expect(await auto()).toMatchObject({ adopted: false, reason: expect.stringContaining('expands frozen TaskSpec') });
    await expect(manual(head)).rejects.toThrow('expands frozen TaskSpec');
    await expect(manual(head, '--decision-note', 'include docs')).rejects.toThrow('expands frozen TaskSpec');
    await expect(manual(head, '--allow-scope-expansion')).rejects.toThrow('requires --decision-note');
    await expectUnchanged();

    await manual(head, '--allow-scope-expansion', '--decision-note', '  include docs  ');
    const attempt = await store.getAttempt('a');
    expect(attempt).toMatchObject({ status: 'worker_completed', resultSource: 'manual', adoptedCommit: head });
    expect(JSON.parse(attempt!.workerResultJson!)).toMatchObject({ risks: ['scope_expansion_approved'] });
    const [event] = await store.listEvents('r', 'recovery_adopted');
    expect(JSON.parse(event.eventDataJson!)).toMatchObject({
      decision: { type: 'scope_expansion', note: 'include docs', expandedFileCount: 1 },
    });
  });

  it('leaves state untouched when either recovery path fails the quality gate', async () => {
    const { auto, manual, commit, expectUnchanged } = await makeCandidate('process.exit(1)');
    const head = commit();
    expect(await auto()).toMatchObject({ adopted: false, reason: expect.stringContaining('task quality gates failed') });
    await expect(manual(head)).rejects.toThrow('task quality gates failed');
    await expectUnchanged();
  });

  it('rechecks the worktree after a successful but mutating gate', async () => {
    const { auto, commit, expectUnchanged } = await makeCandidate("require('node:fs').writeFileSync('stray.txt', 'oops')");
    commit();
    expect(await auto()).toMatchObject({ adopted: false, reason: expect.stringContaining('quality gates modified') });
    await expectUnchanged();
  });
});
