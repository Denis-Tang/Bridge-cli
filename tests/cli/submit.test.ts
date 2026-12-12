import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexCliBrain } from '../../src/adapters/codex-cli-brain.js';
import { submitCommand } from '../../src/cli/commands/submit.js';
import { resetGovernanceConfigCache } from '../../src/core/decision-gate.js';
import { SqliteStateStore } from '../../src/state/sqlite-store.js';

vi.mock('../../src/adapters/codex-cli-brain.js', () => ({
  CodexCliBrain: vi.fn(() => ({
    generatePlan: async () => { throw new Error('synthetic planning failure'); },
  })),
}));

describe('structured planning', () => {
  const budget = { limit: 10, maxCodexCallCost: 2, maxPiCallCost: 1 };
  let root: string;
  const originalExitCode = process.exitCode;
  const defaults = { ...submitCommand.opts() };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(CodexCliBrain).mockClear();
    // Commander retains explicit provider flags between in-process parses.
    submitCommand.setOptionValue('worker', defaults.worker).setOptionValue('reviewer', defaults.reviewer);
    root = mkdtempSync(join(tmpdir(), 'bridge-plan-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    mkdirSync(join(root, '.brainctl'));
    vi.stubEnv('BRAINCTL_SQLITE_PATH', join(root, 'state.sqlite'));
  });

  function submit(enabled: boolean, costBudget?: typeof budget, options: {
    realProviders?: boolean; args?: string[]; request?: string;
  } = {}) {
    writeFileSync(join(root, '.brainctl/config.json'), JSON.stringify({ governance: { enabled } }));
    writeFileSync(join(root, '.brainctl/project.json'), JSON.stringify({
      schemaVersion: 1, projectId: 'plan-test', projectRoot: root, defaultBaseBranch: 'main', costBudget,
      ...(options.realProviders && { worker: { type: 'real-pi' }, reviewer: { type: 'codex-cli' } }),
    }));
    return submitCommand.parseAsync([options.request ?? 'test request', '--project', root, ...(options.args ?? [])], { from: 'user' });
  }

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetGovernanceConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    { enabled: true, costBudget: undefined, missing: 'costBudget' },
    { enabled: false, costBudget: budget, missing: 'governance.enabled' },
  ])('refuses to start Codex without $missing', async ({ enabled, costBudget, missing }) => {
    await submit(enabled, costBudget);
    expect(process.exitCode).toBe(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(missing));
    expect(CodexCliBrain).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'state.sqlite'))).toBe(false);
    expect(existsSync(join(root, '.brainctl-dev/plan-logs'))).toBe(false);
  });

  it.each([
    { args: [] },
    { args: ['--worker', 'fake'] },
    { args: ['--reviewer', 'codex-cli'] },
    { args: ['--worker', 'real-pi', '--reviewer', 'local-rule'] },
  ])('requires explicit authorization before freezing real provider settings ($args)', async ({ args }) => {
    await submit(true, budget, { realProviders: true, args });
    expect(process.exitCode).toBe(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('--reviewer codex-cli'));
    expect(CodexCliBrain).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'state.sqlite'))).toBe(false);
    expect(existsSync(join(root, '.brainctl-dev/plan-logs'))).toBe(false);
  });

  it('leaves no quota reservation when the token budget blocks planning', async () => {
    await submit(true, budget, { request: 'x'.repeat(6_000) });
    expect(process.exitCode).toBe(1);
    expect(CodexCliBrain).not.toHaveBeenCalled();
    const store = SqliteStateStore.openReadonly(join(root, 'state.sqlite'));
    try {
      const [run] = await store.listRecentRuns();
      expect(run.status).toBe('failed');
      expect(await store.listEvents(run.id, 'token_budget_exceeded')).toHaveLength(1);
      expect(await store.listCostReservations!(run.id)).toHaveLength(0);
    } finally { await store.close(); }
  });

  it.each([
    { realProviders: false, args: [], worker: 'fake', reviewer: 'local-rule' },
    { realProviders: true, args: ['--worker', 'fake', '--reviewer', 'local-rule'], worker: 'fake', reviewer: 'local-rule' },
    { realProviders: true, args: ['--worker', 'real-pi', '--reviewer', 'codex-cli'], worker: 'real-pi', reviewer: 'codex-cli' },
  ])('freezes $worker / $reviewer and closes the store on planner failure', async ({ realProviders, args, worker, reviewer }) => {
    const close = vi.spyOn(SqliteStateStore.prototype, 'close');
    await expect(submit(true, budget, { realProviders, args })).rejects.toThrow('synthetic planning failure');
    expect(CodexCliBrain).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    const store = SqliteStateStore.openReadonly(join(root, 'state.sqlite'));
    try {
      const [run] = await store.listRecentRuns();
      expect(JSON.parse(run.executionConfigSnapshot!).config).toMatchObject({
        worker: { type: worker }, reviewer: { type: reviewer },
      });
    } finally { await store.close(); }
  });
});
