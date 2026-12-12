import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectBridgeRepositoryIdentity, inspectMigrationAssets, parseVersionParts, versionAtLeast } from '../../src/cli/commands/doctor.js';

const tempRoots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'bridge-doctor-identity-'));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('doctor Bridge repository identity', () => {
  it('checks bundled SQL even in an installed package without src', () => {
    const root = tempRoot();
    const dir = join(root, 'dist/state/migrations/sqlite');
    mkdirSync(dir, { recursive: true });
    expect(inspectMigrationAssets(root)).toEqual({ count: 0, expected: 15, complete: false });
    for (let n = 1; n <= 15; n++) {
      writeFileSync(join(dir, String(n).padStart(3, '0') + '_test.sql'), 'SELECT 1;');
    }
    expect(inspectMigrationAssets(root)).toEqual({ count: 15, expected: 15, complete: true });
    renameSync(join(dir, '003_test.sql'), join(dir, '016_test.sql'));
    expect(inspectMigrationAssets(root).complete).toBe(false);
  });

  it('accepts the formal bridge-orchestrator package identity', () => {
    const root = tempRoot();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'bridge-orchestrator' }), 'utf8');

    expect(inspectBridgeRepositoryIdentity(root)).toEqual({
      ok: true,
      packageName: 'bridge-orchestrator',
      warning: null,
    });
  });

  it('warns explicitly when the package name belongs to another checkout', () => {
    const root = tempRoot();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'codex-brain-pi-orchestrator' }), 'utf8');

    const result = inspectBridgeRepositoryIdentity(root);
    expect(result.ok).toBe(false);
    expect(result.packageName).toBe('codex-brain-pi-orchestrator');
    expect(result.warning).toContain('当前目录不是 Bridge 正式仓库');
  });

  it('fails closed when package.json is missing or unreadable', () => {
    const result = inspectBridgeRepositoryIdentity(tempRoot());
    expect(result.ok).toBe(false);
    expect(result.packageName).toBeNull();
    expect(result.warning).toContain('当前目录不是 Bridge 正式仓库');
  });
});

describe('doctor version helpers (task 03B)', () => {
  it('parses semver-ish version strings', () => {
    expect(parseVersionParts('0.140.0')).toEqual([0, 140, 0]);
    expect(parseVersionParts('0.82.1')).toEqual([0, 82, 1]);
    expect(parseVersionParts('1.2.3\n')).toEqual([1, 2, 3]);
    expect(parseVersionParts(null)).toEqual([]);
    expect(parseVersionParts('not-a-version')).toEqual([]);
  });

  it('codex >= 0.140.0 threshold (CONFIG.md)', () => {
    expect(versionAtLeast('0.140.0', 0, 140)).toBe(true);
    expect(versionAtLeast('0.141.0', 0, 140)).toBe(true);
    expect(versionAtLeast('0.139.0', 0, 140)).toBe(false);
    expect(versionAtLeast('1.0.0', 0, 140)).toBe(true);
    expect(versionAtLeast('0.140.0-alpha', 0, 140)).toBe(true); // prefix match
    expect(versionAtLeast(null, 0, 140)).toBe(false);
  });
});
