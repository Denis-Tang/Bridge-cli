import { resolve } from 'node:path';
import { CodexTechnicalClarifier } from '../adapters/codex-technical-clarifier.js';
import { PiRpcWorker } from '../adapters/pi-rpc-worker.js';
import type { PiWorkerConfig, PiWorkerExecutionResult } from '../adapters/pi-worker-types.js';
import type { StateStore } from '../state/state-store.js';
import type { StructuredTaskSpec } from '../types/m2-types.js';
import { QUOTA_UNIT, QUOTA_PRICING_PLACEHOLDER } from '../types/m4-types.js';
import { startCostReservationHeartbeat, stopCostReservationHeartbeat } from './cost-heartbeat.js';
import type { ProviderCostGate } from './stage-integration.js';
import type { SchedulerConfig } from './stage-scheduler.js';
import { SqliteLedgerSink } from './token-telemetry.js';

interface PiInvocation {
  store: StateStore;
  config: SchedulerConfig;
  ids: { runId: string; stageId: string; taskId: string; attemptId: string };
  spec: StructuredTaskSpec;
  worktreePath: string;
  implementationPrompt: string;
  attemptStartedAt: string;
  costGate: ProviderCostGate;
  signal?: AbortSignal;
  nextEventId(runId: string, prefix: string): string;
}

// Audit only outcome metadata. The optional inference probe has its own reservation.
function guardChecks({ config, store, ids, nextEventId }: PiInvocation): PiWorkerConfig['guardSelfCheck'] {
  const { runId, attemptId } = ids;
  const callId = `${runId}-guard-block-probe`;
  const id = `${callId}-cost`;
  const ownerId = `${runId}:${attemptId}:guard-block-probe`;
  return {
    markerDir: resolve(config.projectRoot, '.brainctl-dev/guard-selfcheck'),
    verifiedPiVersion: config.workerConfig?.verifiedPiVersion ?? '0.82.1',
    onResult: async ({ ok, piVersion, verifiedPiVersion, versionMismatch, durationMs, failureCategory, stderrHash }) => {
      await store.createEvent({
        id: nextEventId(runId, 'ev-guard-selfcheck'), ...ids, eventType: 'pi_guard_selfcheck',
        eventData: { ok, piVersion, verifiedPiVersion, versionMismatch, durationMs, failureCategory, stderrHash },
      });
    },
    inferenceProbe: {
      enabled: config.workerConfig?.allowInferenceProbe === true,
      model: config.workerConfig?.model || 'deepseek/deepseek-v4-flash',
      reserveCost: async () => {
        const budget = config.costBudget;
        if (!budget || !store.reserveCost) return { allowed: false, reason: 'cost_budget_missing' };
        const { allowed, reason } = await store.reserveCost({
          id, ...ids, callType: 'pi_worker', callId, currency: QUOTA_UNIT,
          budgetLimit: budget.limit, reservedCost: budget.maxPiCallCost,
          pricingVersion: QUOTA_PRICING_PLACEHOLDER, ownerId, heartbeatAt: new Date().toISOString(),
        });
        return { allowed, reason };
      },
      settleCost: async (outcome, terminationEvidence) =>
        store.finalizeCostReservation?.({ id, outcome, ownerId, terminationEvidence }) ?? false,
      cacheGet: async (version) => store.getGuardProbeCache?.(version) ?? null,
      cacheSet: async (version, outcome, failureCategory) => {
        await store.setGuardProbeCache?.(version, outcome, failureCategory, new Date().toISOString());
      },
      onResult: async ({ ok, outcome, failureCategory, piVersion, durationMs, stderrHash }) => {
        await store.createEvent({
          id: nextEventId(runId, 'ev-guard-block-probe'), ...ids, eventType: 'pi_guard_block_probe',
          eventData: { ok, outcome, failureCategory, piVersion, durationMs, stderrHash },
        });
      },
    },
  };
}

/** Start one already-authorized Pi call and settle its lease on success or failure. */
export async function invokePi(input: PiInvocation): Promise<PiWorkerExecutionResult> {
  const { config, store, ids, spec, worktreePath, implementationPrompt, attemptStartedAt, costGate, signal, nextEventId } = input;
  const { runId, taskId, attemptId } = ids;
  const { reservationId } = costGate;
  const ledgerSink = config.governanceEnabled ? new SqliteLedgerSink(store) : null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  const cfg: PiWorkerConfig = {
    workerId: 'bc-' + attemptId,
    command: config.workerConfig?.command || 'pi',
    args: config.workerConfig?.args ?? ['--mode', 'rpc'],
    model: config.workerConfig?.model || undefined,
    workingDirectory: worktreePath,
    sessionDirectory: resolve(config.projectRoot, config.sessionDir),
    rawLogPath: resolve(config.projectRoot, config.logDir, runId + '_' + taskId + '.log'),
    timeoutMs: config.workerConfig?.timeoutMs ?? config.workerTimeoutMs,
    allowRealPiExecution: true,
    // Production Provider execution cannot bypass the 95% understanding gate.
    // The override remains only for injected, non-provider test runners.
    requireClarification: config.piProcessRunner
      ? (config.requireWorkerClarification ?? false)
      : true,
    env: config.privacyService?.buildProviderEnv('pi', undefined, config.workerConfig?.model),
    clarificationResponder: new CodexTechnicalClarifier({
      command: config.reviewerConfig?.command || 'codex',
      // `--json` surfaces provider usage (DeepSeek) on turn.completed; no
      // `--ignore-user-config` so the custom provider in ~/.codex/config.toml
      // is actually used (otherwise codex falls back to OpenAI → 401).
      args: config.reviewerConfig?.args ?? ['exec', '--ephemeral', '--sandbox', 'read-only', '--ignore-rules', '--json', '-'],
      timeoutMs: config.reviewerConfig?.timeoutMs ?? 120_000,
      env: config.privacyService?.buildProviderEnv('codex'),
      signal,
    }, config.codexProcessRunner, {
      // H3: the 95%-understanding gate spends real Codex calls. Give them a
      // ledger record so the gate's added cost is at least visible.
      ledgerSink,
      invocationContext: ledgerSink
        ? {
          ...ids,
          callType: 'codex_clarification', callId: `${attemptId}-clarify`,
          model: config.reviewerConfig?.model || 'codex-cli',
        }
        : null,
    }),
    onProcessSpawn: async (spawnedPid) => {
      if (reservationId && store.markCostReservationSpawned) {
        await store.markCostReservationSpawned(reservationId, costGate.ownerId ?? '', new Date().toISOString());
      }
      // R2: refresh the one-shot lease while the worker is running.
      heartbeatTimer = reservationId && store.heartbeatCostReservation
        ? startCostReservationHeartbeat({
            reservationId,
            ownerId: costGate.ownerId ?? '',
            workerTimeoutMs: config.workerTimeoutMs,
            overrideIntervalMs: config.costReservationHeartbeatMs,
            heartbeat: (id, owner, at, lease) => store.heartbeatCostReservation!(id, owner, at, lease),
          })
        : null;
      await store.updateAttemptResult(attemptId, { piPid: spawnedPid, startedAt: attemptStartedAt });
      await store.createEvent({
        id: nextEventId(runId, 'ev-attempt-spawned'), ...ids,
        eventType: 'attempt_started',
        eventData: { pid: spawnedPid },
      });
    },
    guardSelfCheck: guardChecks(input),
  };
  const pi = new PiRpcWorker(cfg, config.piProcessRunner, {
    ledgerSink,
    invocationContext: ledgerSink ? {
      ...ids, callType: 'pi_worker', callId: attemptId, model: config.workerConfig?.model || 'configured-worker',
    } : null,
  });
  let terminationEvidence = 'pi_runner_threw_after_spawn_unknown';
  try {
    const result = await pi.executeTask({ taskSpec: spec, implementationPrompt, worktreePath, runId });
    terminationEvidence = 'provider_money_usage_unavailable';
    return result;
  } finally {
    stopCostReservationHeartbeat(heartbeatTimer);
    if (reservationId) {
      await store.finalizeCostReservation?.({
        id: reservationId, outcome: 'unavailable', ownerId: costGate.ownerId, terminationEvidence,
      });
    }
  }
}
