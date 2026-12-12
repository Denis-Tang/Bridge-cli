// Deterministic arithmetic fixture only. No model calls, measured data or evidence files.
export function syntheticReport() {
  const timestamp = "2000-01-01T00:00:00Z";
  const status = "synthetic";
  const modes = [
    ["sequential-baseline", 100, 10, 10000],
    ["default-orchestrated", 95, 10, 7000],
    ["token-efficient", 70, 8, 8000],
  ];
  return {
    reportMeta: { reportId: "demo", generatedAt: timestamp, dataClassification: status },
    runs: modes.flatMap(([mode, input, callCount, duration]) => [1, 2, 3].map((repeatNumber) => {
      const runId = `demo-${mode}-${repeatNumber}`;
      const inputTokens = input + repeatNumber - 2;
      return {
        runId, mode, repeatNumber, timestamp,
        modelInfo: { model: "demo", providerVersion: "demo", environmentType: "disposable" },
        taskFingerprint: "a".repeat(64),
        qualityGateFingerprint: "b".repeat(64),
        acceptanceFingerprint: "c".repeat(64),
        correctness: {
          runStatus: "completed", stageStatus: "completed", allTasksMerged: true,
          targetBranchContentCorrect: true, hasConflict: false, hasPaused: false,
          hasWaitingDecision: false, hasMergeBlocked: false, hasLeftoverWorktree: false,
        },
        usage: {
          codex: { inputTokens, outputTokens: 20, cacheTokens: 0, callCount, status },
          pi: { inputTokens: 100, outputTokens: 20, cacheTokens: 0, status },
          totalTokens: inputTokens + 140, totalTokensStatus: status,
        },
        cost: { weightedCost: (inputTokens + 140) / 100, status },
        timing: { wallTimeMs: duration + 100 * (repeatNumber - 2), retryCount: 0, failureCount: 0, recoveryTimeMs: 0 },
        evidencePaths: [`evidence/${runId}/summary.json`],
      };
    })),
  };
}
