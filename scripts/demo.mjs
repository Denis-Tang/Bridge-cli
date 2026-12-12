// Run the built CLI in a temporary repository, even when launched from a Git hook.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli/brainctl.js', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'bridge-demo-'));
const cwd = join(sandbox, '.brainctl-dev', 'project');
const file = 'artifacts/hello.txt';
const request = 'Hello from Bridge';
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(GIT_|BRAINCTL_)/i.test(key)) delete env[key];
}
env.GIT_CONFIG_GLOBAL = join(sandbox, 'gitconfig');
env.GIT_CONFIG_NOSYSTEM = '1';
const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });

try {
  console.log('Bridge 演示将在临时 Git 仓库执行，不调用模型。');
  mkdirSync(join(cwd, '.brainctl'), { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Bridge Demo');
  git('config', 'user.email', 'demo@example.invalid');
  const gate = {
    name: 'check-greeting',
    command: process.execPath,
    args: ['-e', "require('node:assert/strict').match(require('node:fs').readFileSync(process.argv[1], 'utf8'), /Hello from Bridge/)", file],
  };
  writeFileSync(join(cwd, '.brainctl/project.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'demo', projectRoot: '.', defaultBaseBranch: 'main',
    allowedPaths: ['artifacts/'], qualityGates: { task: [gate], stage: [] },
  }));
  git('add', '.brainctl/project.json');
  git('commit', '-qm', 'Initialize demo');
  execFileSync(process.execPath, [
    cli, 'submit', request, '--project', cwd, '--local-run', '--worker', 'fake',
    '--reviewer', 'local-rule', '--demo-fixture', '--demo-file', file,
  ], { cwd, env, stdio: 'inherit' });

  const content = git('show', `main:${file}`);
  assert.ok(content.includes(request), '演示文件内容不符合预期');
  const report = readFileSync(join(cwd, '.brainctl-dev/obsidian-demo/local-run/04-最终结果.md'), 'utf8');
  assert.match(report, /Local run completed and merged/);
  console.log(`\n已验证 main 分支中的 ${file} 和任务记录。\n${content}`);
} finally {
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 });
}
