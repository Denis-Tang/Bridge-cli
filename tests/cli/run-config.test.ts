import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRunConfig, prepareSchedulerConfig, type RunOptions } from '../../src/cli/commands/run-config.js';

describe('approve and resume scheduler settings', () => {
  const snapshot = JSON.stringify({
    snapshotVersion: 1,
    config: { targetBranch: 'release', maxParallelTasks: 2, resourceSampling: { enabled: true } },
  });

  function prepare(options: RunOptions) {
    const projectRoot = mkdtempSync(join(tmpdir(), 'bridge-config-'));
    try {
      const resolved = loadRunConfig({ projectRoot, executionConfigSnapshot: snapshot }, options);
      return prepareSchedulerConfig(resolved, options, true);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  }

  it('retains snapshot settings without CLI overrides', () => {
    expect(prepare({})).toMatchObject({
      targetBranch: 'release', maxParallelTasks: 2, resourceSamplingEnabled: true, governanceEnabled: true,
    });
  });

  it('passes explicit CLI overrides through to the scheduler', () => {
    expect(prepare({ targetBranch: 'topic', maxParallelTasks: 16, executionMode: 'simple' })).toMatchObject({
      targetBranch: 'topic', maxParallelTasks: 16, executionMode: 'simple',
    });
  });

  it.each([0, 1.5, 17, NaN])('rejects an invalid CLI parallelism of %s', (maxParallelTasks) => {
    expect(prepare({ maxParallelTasks })).toBeNull();
  });
});
