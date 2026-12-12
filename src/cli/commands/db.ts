import { Command } from 'commander';
import { existsSync } from 'node:fs';
import { readSqliteConfigFromEnv, type SqliteConfig } from '../../state/sqlite-config.js';
import { SqliteMigrationRunner } from '../../state/sqlite-migration-runner.js';
import { SqliteStateStore } from '../../state/sqlite-store.js';

export const dbCommand = new Command('db')
  .description('数据库迁移管理 (SQLite)');

interface DatabaseOptions {
  project?: string;
  db?: string;
}

function databaseCommand(name: string): Command {
  return dbCommand.command(name)
    .option('--project <path>', '用于解析相对数据库路径的项目根目录')
    .option('--db <path>', 'SQLite 状态库路径，优先于 BRAINCTL_SQLITE_PATH');
}

databaseCommand('status')
  .description('只读查看数据库迁移状态')
  .action((options: DatabaseOptions) => inspectDatabase(options, false));

databaseCommand('migrate')
  .description('执行数据库迁移 (SQLite)')
  .option('--dry-run', '只读预览待执行迁移，不创建数据库或表')
  .option('--apply', '实际执行迁移（建表）')
  .action(async (options: DatabaseOptions & { dryRun?: boolean; apply?: boolean }) => {
    if (options.dryRun) {
      inspectDatabase(options, true);
    } else if (options.apply) {
      await applyMigrations(readSqliteConfigFromEnv(options.project, options.db));
    } else {
      console.log('  请指定执行模式。使用 bridge db migrate --dry-run 预览，或加 --apply 执行迁移。');
    }
  });

function inspectDatabase(options: DatabaseOptions, dryRun: boolean): void {
  const config = readSqliteConfigFromEnv(options.project, options.db);
  const exists = existsSync(config.path);
  console.log('═'.repeat(50));
  console.log(dryRun ? '  brainctl db migrate --dry-run' : '  brainctl db status — 迁移状态');
  console.log(`  数据库文件: ${config.path}`);
  if (!exists) console.log('  数据库文件尚未创建。');
  try {
    const plan = SqliteStateStore.inspectMigrations(config);
    console.log(`  已迁移: ${plan.applied.length}`);
    console.log(`  待迁移: ${plan.pending.length}`);

    if (!dryRun && plan.applied.length > 0) {
      console.log('\n  已应用的迁移:');
      for (const m of plan.applied) {
        console.log(`    ✓ ${m.version}_${m.name} (${m.appliedAt ?? 'unknown'})`);
      }
    }
    if (plan.pending.length > 0) {
      console.log(dryRun ? '\n  将按以下顺序执行迁移:' : '\n  待应用的迁移:');
      for (const m of plan.pending) {
        console.log(`    ○ ${m.version}_${m.name}${dryRun ? ' (' + m.checksum.slice(0, 12) + '...)' : ''}`);
      }
      console.log('\n  使用 bridge db migrate --apply 执行迁移，沿用当前 --project 或 --db。');
    } else {
      console.log('  ✓ 数据库已是最新，无需迁移。');
    }
  } catch (err) {
    console.error('  ✗ 错误: ' + (err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  }
  console.log('═'.repeat(50));
}

async function applyMigrations(config: SqliteConfig): Promise<void> {
  console.log('═'.repeat(50));
  console.log('  brainctl db migrate --apply');
  console.log(`  数据库文件: ${config.path}`);
  let store: SqliteStateStore | undefined;
  try {
    store = SqliteStateStore.create(config.path);
    const applied = new SqliteMigrationRunner(config, store.getDatabase()).applyPending();
    if (applied.length === 0) {
      console.log('  ✓ 数据库已是最新，无需迁移。');
    } else {
      console.log(`  ✓ 成功应用 ${applied.length} 个迁移:`);
      for (const m of applied) console.log(`    ✓ ${m.version}_${m.name}`);
    }
  } catch (err) {
    console.error('  ✗ 迁移失败: ' + (err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  } finally {
    await store?.close();
  }
  console.log('═'.repeat(50));
}
