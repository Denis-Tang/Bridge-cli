import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbCommand } from '../../src/cli/commands/db.js';
import { doctorCommand } from '../../src/cli/commands/doctor.js';
import { SqliteStateStore } from '../../src/state/sqlite-store.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

describe('read-only migration inspection', () => {
  let root: string;
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bridge db '));
    previousExitCode = process.exitCode;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('BRAINCTL_SQLITE_PATH', '');
  });

  afterEach(() => {
    process.exitCode = previousExitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  async function output(...args: string[]) {
    vi.mocked(console.log).mockClear();
    const command = args[0] === 'doctor' ? doctorCommand : dbCommand;
    for (const cmd of [command, ...command.commands]) {
      for (const flag of ['project', 'db', 'apply', 'dryRun']) cmd.setOptionValue(flag, undefined);
    }
    await command.parseAsync([...args.slice(1), '--project', root], { from: 'user' });
    return vi.mocked(console.log).mock.calls.map(([line]) => line).join('\n');
  }

  it('previews bundled SQL without creating the database or its parent directory', async () => {
    expect(await output('db', 'status')).toContain('数据库文件尚未创建');
    const dryRun = await output('db', 'migrate', '--dry-run');
    expect(dryRun).toContain('待迁移: 15');
    expect(dryRun).toContain('015_backfill_legacy_attempt_provenance');
    expect(readdirSync(root)).toEqual([]);
  });

  it('uses project configuration and a project-relative database without initializing schema or WAL', async () => {
    const configDir = join(root, '.brainctl');
    const dbDir = join(configDir, 'state');
    mkdirSync(dbDir, { recursive: true });
    writeFileSync(join(configDir, 'project.json'), JSON.stringify({
      schemaVersion: 1, projectId: 'external-project', projectRoot: '.', defaultBaseBranch: 'main',
    }));
    const path = join(dbDir, 'brainctl.sqlite');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE unrelated(id INTEGER)');
    db.close();
    const bytes = readFileSync(path);
    const writer = vi.spyOn(SqliteStateStore, 'create');
    const doctor = await output('doctor');
    expect(doctor).toContain('Bridge repository: bridge-orchestrator');
    expect(doctor).toContain('projectId=external-project');
    expect(doctor).toContain('SQLite path: ' + path);
    expect(doctor).toContain('migrations: 0 applied, 15 pending');
    expect(await output('db', 'status')).toContain('待迁移: 15');
    expect(await output('db', 'migrate', '--dry-run')).toContain('待迁移: 15');
    expect(writer).not.toHaveBeenCalled();
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(readdirSync(dbDir)).toEqual(['brainctl.sqlite']);
  });

  it('honors --db over the environment, shows applied times and leaves a migrated database untouched', async () => {
    vi.stubEnv('BRAINCTL_SQLITE_PATH', 'from-env.sqlite');
    const path = join(root, 'chosen.sqlite');
    expect(await output('db', 'status')).toContain(join(root, 'from-env.sqlite'));
    expect(await output('db', 'migrate', '--apply', '--db', 'chosen.sqlite')).toContain('成功应用 15');
    const bytes = readFileSync(path);
    const status = await output('db', 'status', '--db', 'chosen.sqlite');
    expect(status).toContain('已迁移: 15');
    expect(status).not.toContain('unknown');
    expect(await output('db', 'migrate', '--dry-run', '--db', path)).toContain('待迁移: 0');
    expect(await output('doctor', '--db', 'chosen.sqlite')).toContain('migrations: 15 applied, 0 pending');
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(readdirSync(root)).toEqual(['chosen.sqlite']);
  });

  it('reports a corrupt migration history instead of treating it as a fresh database', async () => {
    const path = join(root, 'broken.sqlite');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE schema_migrations(version TEXT)');
    db.close();
    const bytes = readFileSync(path);
    const text = await output('db', 'migrate', '--dry-run', '--db', path);
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(console.error)).toHaveBeenCalledWith(expect.stringContaining('no such column'));
    expect(text).not.toContain('待迁移: 15');
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(readdirSync(root)).toEqual(['broken.sqlite']);
  });
});
