import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { syntheticReport } from '../../tools/ab-demo.mjs';

const dir = mkdtempSync(join(tmpdir(), 'bridge-ab-'));
const reportPath = join(dir, 'report.json');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function cli(...args: string[]) {
  return spawnSync(process.execPath, ['tools/validate-real-provider-ab-report.mjs', ...args], { encoding: 'utf8' });
}

// Simulate the input labels for validator tests only. All data stays in tmpdir.
function fixture() {
  const report = syntheticReport();
  report.reportMeta.dataClassification = 'confirmed';
  for (const run of report.runs) {
    run.usage.codex.status = run.usage.pi.status = run.usage.totalTokensStatus = run.cost.status = 'confirmed';
  }
  return report;
}

function check(report: unknown, expectedExit = 1) {
  writeFileSync(reportPath, JSON.stringify(report));
  const result = cli('--report', reportPath, '--json');
  expect(result.status, result.stderr).toBe(expectedExit);
  return JSON.parse(result.stdout);
}

describe('offline A/B comparison', () => {
  it('keeps synthetic demo results distinct from real acceptance', () => {
    const demo = cli('--demo', '--json');
    expect(demo.status).toBe(0);
    expect(JSON.parse(demo.stdout)).toMatchObject({ status: 'SYNTHETIC', dataClassification: 'synthetic' });
    expect(cli('--demo').stdout).toContain('No provider measurements');
    expect(check(syntheticReport()).status).toBe('FAIL');
  });

  it('uses all repeats and accepts exactly 30% input savings with less than 30% call savings', () => {
    const result = check(fixture(), 0);
    expect(result.modes['sequential-baseline'].codexInputTokens).toEqual({ median: 100, min: 99, max: 101 });
    expect(result.modes['token-efficient'].weightedCost.median).toBeCloseTo(2.1);
    expect(result.efficiency.codexInputReduction).toBeCloseTo(0.3);
    expect(result.efficiency.codexCallReduction).toBeCloseTo(0.2);
    expect(result.efficiency.passed).toBe(true);
  });

  it('retains actual ratios when the threshold is missed and handles a zero baseline', () => {
    const report = fixture();
    for (const run of report.runs) {
      run.usage.totalTokens -= run.usage.codex.inputTokens;
      run.usage.codex.inputTokens = 0;
    }
    const result = check(report);
    expect(result.efficiency).toMatchObject({ codexInputReduction: null, passed: false });
    expect(result.efficiency.codexCallReduction).toBeCloseTo(0.2);
    for (const run of report.runs.filter((r) => r.mode === 'token-efficient')) run.usage.codex.callCount = 7;
    expect(check(report, 0).efficiency.passed).toBe(true);
  });

  it('keeps failures in the distribution, counts cancellations separately and blocks the gate', () => {
    const report = fixture();
    report.runs[0].correctness.runStatus = 'failed';
    report.runs[0].timing.recoveryTimeMs = 30;
    report.runs[1].correctness.runStatus = 'cancelled';
    report.runs[1].timing.recoveryTimeMs = 500;
    const result = check(report);
    expect(result.modes['sequential-baseline']).toMatchObject({
      repeats: 3, failed: 1, cancelled: 1, recoveryTimeMs: { median: 15, min: 0, max: 30 },
    });
    expect(result.correctness).toBe(false);
    expect(result.efficiency.passed).toBeNull();
  });

  it('never converts unknown usage or unconfirmed cost to zero', () => {
    const report = fixture();
    report.runs[8].usage.codex.status = 'unavailable';
    report.runs[8].usage.codex.inputTokens = null;
    report.runs[8].cost.status = 'estimated';
    const result = check(report);
    expect(result.modes['token-efficient'].codexInputTokens).toBeNull();
    expect(result.modes['token-efficient'].weightedCost).toBeNull();
    expect(result.efficiency.codexInputReduction).toBeNull();
  });

  it.each([
    ['duplicate_repeat', (r) => { r.repeatNumber = 1; }],
    ['inconsistent_calls', (r) => { r.usage.codex.callCount = 0; }],
    ['inconsistent_total', (r) => { r.usage.totalTokens -= 1; }],
    ['fingerprint_mismatch', (r) => { r.qualityGateFingerprint = '0'.repeat(64); }],
    ['cross_mode_inconsistency', (r) => { r.modelInfo.model = 'another-model'; }],
    ['correctness_fail', (r) => { r.correctness.hasPaused = true; }],
    ['token_classification_mixed', (r) => { r.usage.pi.status = 'synthetic'; }],
  ] as const)('rejects %s', (category, mutate) => {
    const report = fixture();
    mutate(report.runs[8]);
    expect(check(report).failures).toContainEqual(expect.objectContaining({ mode: 'token-efficient', category }));
  });

  it('requires contiguous repeat numbers per mode but accepts extra unordered rounds', () => {
    const report = fixture();
    const last = report.runs[8];
    last.repeatNumber = 4;
    expect(check(report).failures).toContainEqual(expect.objectContaining({ category: 'missing_repeat' }));
    report.runs.push({ ...report.runs[7], runId: 'extra', repeatNumber: 3 });
    expect(check(report, 0).modes['token-efficient'].repeats).toBe(4);
  });

  it('validates actual calendar dates and clock times and avoids double-counting cache tokens', () => {
    const report = fixture();
    report.reportMeta.generatedAt = '2024-02-30T12:00:00Z';
    report.runs[0].timestamp = '2024-02-29T24:00:00Z';
    expect(check(report).failures.map((f: { path: string }) => f.path))
      .toEqual(['/reportMeta/generatedAt', '/runs[0]/timestamp']);
    report.reportMeta.generatedAt = report.runs[0].timestamp = '2024-02-29T00:30:00+08:00';
    report.runs[0].usage.codex.cacheTokens = 40;
    expect(check(report, 0).status).toBe('PASS');
  });

  it('rejects absent modes, malformed runs and unsafe evidence paths without reflecting free text', () => {
    const report = fixture();
    report.runs.splice(6);
    report.runs[0].evidencePaths = ['evidence/../sensitive.log', 'C:/sensitive.log', 'evidence/sensitive.exe', 'evidence\\sensitive.log'];
    report.runs[1].mode = 'sensitive';
    report.runs.push(null);
    const result = check(report);
    expect(result.failures).toContainEqual(expect.objectContaining({ category: 'missing_mode' }));
    for (const i of [0, 1, 2, 3]) {
      expect(result.failures).toContainEqual(expect.objectContaining({ path: `/runs[0]/evidencePaths[${i}]` }));
    }
    expect(JSON.stringify(result)).not.toContain('sensitive');
  });

  it('distinguishes bad arguments from unreadable input', () => {
    expect(cli('--demo', '--report', reportPath).status).toBe(2);
    const result = cli('--report', join(dir, 'sensitive.json'), '--json');
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).not.toContain('sensitive');
    expect(JSON.parse(result.stdout).status).toBe('FAIL');
  });
});
