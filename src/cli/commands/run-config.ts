import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import type { SchedulerResolvedConfig } from '../../core/config-resolver.js';
import { loadRuntimeProjectConfig, schedulerConfigFromResolved } from '../../core/project-runtime-config.js';
import type { RunRecord } from '../../state/state-store.js';

export interface RunOptions {
  adaptiveConcurrency?: boolean;
  maxParallelTasks?: number;
  targetBranch?: string;
  executionMode?: string;
}

// Resolve before preflight. The core resolver applies CLI > run snapshot > project.
export function loadRunConfig(
  run: Pick<RunRecord, 'projectRoot' | 'executionConfigSnapshot'>,
  options: RunOptions,
): SchedulerResolvedConfig {
  return loadRuntimeProjectConfig(run.projectRoot, {
    snapshotText: run.executionConfigSnapshot,
    cliOverrides: {
      targetBranch: options.targetBranch,
      maxParallelTasks: options.maxParallelTasks,
      resourceSamplingEnabled: options.adaptiveConcurrency === true ? true : undefined,
      executionMode: options.executionMode,
    },
  }).resolved;
}

// Validate before marking the run active or resolving a paused stage.
export function prepareSchedulerConfig(
  resolved: SchedulerResolvedConfig,
  options: RunOptions,
  governanceEnabled: boolean,
) {
  const { maxParallelTasks } = resolved;
  if (options.maxParallelTasks !== undefined && (!Number.isInteger(maxParallelTasks) || maxParallelTasks < 1 || maxParallelTasks > 16)) {
    console.log('  ✗ --max-parallel-tasks must be between 1 and 16');
    return null;
  }
  if (options.adaptiveConcurrency) {
    console.log(`  自适应并发: 启用 (max ${maxParallelTasks} tasks)`);
  }

  const targetBranch = resolved.targetBranch || execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: resolve(resolved.projectRoot),
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  console.log(`  目标分支: ${targetBranch}`);
  console.log(`  执行模式: ${resolved.executionMode}`);
  return schedulerConfigFromResolved({ ...resolved, targetBranch }, governanceEnabled);
}
