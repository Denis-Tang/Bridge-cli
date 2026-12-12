import { Command } from 'commander';
import { prepareRecovery, adoptRecoveryAtomically } from '../../core/recovery.js';
import { SqliteStateStore } from '../../state/sqlite-store.js';
import { SqliteMigrationRunner } from '../../state/sqlite-migration-runner.js';
import { readSqliteConfigFromEnv } from '../../state/sqlite-config.js';

// Retain existing imports for callers of the recovery API.
export {
  adoptRecoveryAtomically, autoAdoptVerifiableCommitEvidence, LEGACY_PROVENANCE_SENTINEL,
  readRecoveryContextReadOnly, validateRecoveryScope,
  type AutoAdoptOutcome, type RecoveryScopeDecision,
} from '../../core/recovery.js';

export const recoverCommand = new Command('recover')
  .description('安全接纳已存在的恢复成果；不会绕过质量门、Review 或集成')
  .addCommand(new Command('attempt')
    .description('把现有 commit 接纳为 worker_completed，随后使用 resume 继续')
    .argument('<attempt-id>', '需要恢复的 attempt ID')
    .requiredOption('--commit <sha>', '待接纳 commit')
    .option('--project <path>', '目标项目路径；默认使用 run 中保存的 projectRoot')
    .option('--db <path>', 'SQLite 状态库路径；优先于 BRAINCTL_SQLITE_PATH')
    .option('--worktree <path>', '包含该 commit 的现有干净 worktree；默认使用 attempt.worktreePath')
    .option('--branch <name>', '该 worktree 的分支；默认使用 attempt.branchName')
    .option('--source <type>', '恢复来源: manual 或 codex_recovery', 'manual')
    .option('--allow-scope-expansion', '显式批准超出 estimatedWritePaths 但仍在 allowedPaths 内的范围扩展')
    .option('--decision-note <text>', '范围扩展裁决说明；与 --allow-scope-expansion 联用')
    .action(async (attemptId: string, options: {
      commit: string; project?: string; db?: string; worktree?: string; branch?: string;
      source: string; allowScopeExpansion?: boolean; decisionNote?: string;
    }) => {
      if (options.source !== 'manual' && options.source !== 'codex_recovery') throw new Error('--source must be manual or codex_recovery');
      if (options.allowScopeExpansion && !options.decisionNote?.trim()) throw new Error('--allow-scope-expansion requires --decision-note');

      const configured = readSqliteConfigFromEnv(options.project, options.db);
      const dbPath = configured.path;
      const candidate = await prepareRecovery(attemptId, {
        source: options.source, dbPath, commit: options.commit,
        projectRoot: options.project, worktree: options.worktree, branch: options.branch,
        approvedScopeNote: options.allowScopeExpansion === true ? options.decisionNote : undefined,
      });

      // Never open for writes or apply migrations until all external checks pass.
      const store = SqliteStateStore.create(dbPath);
      let recoveryPauseId: string;
      try {
        new SqliteMigrationRunner(configured, store.getDatabase()).applyPending();
        recoveryPauseId = adoptRecoveryAtomically(store, candidate);
      } finally {
        await store.close();
      }

      console.log(`Recovery candidate adopted as worker_completed: ${attemptId}`);
      console.log(`Commit: ${candidate.commit}`);
      console.log(`Recovery pause confirmation: ${recoveryPauseId}`);
      console.log(`Next: brainctl resume ${candidate.runId} --confirm-pause ${recoveryPauseId} --allow-real-project --db "${dbPath}"`);
    }));
