import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('ships validators without src and ignores schemas supplied by the caller', () => {
  const repo = resolve(import.meta.dirname, '../..');
  const root = mkdtempSync(join(tmpdir(), 'bridge-schemas-'));
  const cwd = join(root, 'project');
  try {
    // Compile just the adapters, so stale files from a local build cannot mask a missing asset.
    symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'junction');
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
      extends: join(repo, 'tsconfig.json'),
      compilerOptions: { outDir: './dist', noCheck: true },
      include: ['project-adapter', 'pi-worker-result-parser'].map(name => join(repo, 'src/adapters', name + '.ts')),
    }));
    execFileSync(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '-p', root]);

    mkdirSync(join(cwd, '.brainctl'), { recursive: true });
    writeFileSync(join(cwd, '.brainctl/project.json'), '{"schemaVersion":99}');
    mkdirSync(join(cwd, 'src/schemas'), { recursive: true });
    const schemas = ['project-brainctl.schema.json', 'worker-result.schema.json'];
    for (const name of schemas) {
      writeFileSync(join(cwd, 'src/schemas', name), '{}');
    }

    const probe = join(root, 'probe.mjs');
    writeFileSync(probe, `
      import assert from 'node:assert/strict';
      import { ProjectAdapter } from './dist/adapters/project-adapter.js';
      import { parseWorkerResult } from './dist/adapters/pi-worker-result-parser.js';
      assert.throws(() => new ProjectAdapter().load('.'), /schemaVersion/);
      assert.match(parseWorkerResult('{"status":"unknown"}').errors.join(' '), /[/]status:/);
    `);
    const run = () => spawnSync(process.execPath, [probe], { cwd, encoding: 'utf8' });
    const installed = run();
    expect(installed.status, installed.stderr).toBe(0);

    for (const name of schemas) {
      const asset = join(root, 'dist/schemas', name);
      renameSync(asset, asset + '.bak');
      const missing = run();
      expect(missing.stderr).toContain('ERR_MODULE_NOT_FOUND');
      expect(missing.stderr).toContain(name);
      renameSync(asset + '.bak', asset);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
