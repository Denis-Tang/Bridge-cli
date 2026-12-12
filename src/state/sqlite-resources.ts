import type { DatabaseSync } from 'node:sqlite';
import type { ResourceSampleRecord, DispatchDecisionRecord } from '../types/m3-types.js';
import type { CreateResourceSampleInput, CreateDispatchDecisionInput } from './state-store.js';

export function insertResourceSample(db: DatabaseSync, input: CreateResourceSampleInput): ResourceSampleRecord {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO resource_samples
     (id, run_id, timestamp, cpu_pct, mem_total_mb, mem_used_mb, mem_pct,
      pi_active, budget, dispatch_paused, pause_reason,
      degraded, degrade_reason, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  stmt.run(
    input.id,
    input.runId || null,
    input.timestamp,
    input.cpuPct,
    input.memTotalMb ?? null,
    input.memUsedMb ?? null,
    input.memPct ?? null,
    input.piActive,
    input.budget,
    input.dispatchPaused ?? 0,
    input.pauseReason || null,
    input.degraded ?? 0,
    input.degradeReason || null,
    input.source,
    now,
  );
  return {
    id: input.id,
    runId: input.runId || null,
    timestamp: input.timestamp,
    cpuPct: input.cpuPct,
    memTotalMb: input.memTotalMb ?? null,
    memUsedMb: input.memUsedMb ?? null,
    memPct: input.memPct ?? null,
    piActive: input.piActive,
    budget: input.budget,
    dispatchPaused: input.dispatchPaused ?? 0,
    pauseReason: input.pauseReason || null,
    degraded: input.degraded ?? 0,
    degradeReason: input.degradeReason || null,
    source: input.source,
    createdAt: now,
  };
}

export function getRecentResourceSamples(db: DatabaseSync, limit = 20): ResourceSampleRecord[] {
  const stmt = db.prepare(
    'SELECT * FROM resource_samples ORDER BY created_at DESC LIMIT ?'
  );
  const rows = stmt.all(limit);
  return rows.map(mapRowToResourceSampleRecord);
}

export function cleanupResourceSamples(db: DatabaseSync, retentionDays = 7): number {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const cutoffStr = cutoff.toISOString();
  const stmt = db.prepare(
    'DELETE FROM resource_samples WHERE created_at < ?'
  );
  const result = stmt.run(cutoffStr);
  return typeof result.changes === 'number' ? result.changes : 0;
}

export function insertDispatchDecision(db: DatabaseSync, input: CreateDispatchDecisionInput): DispatchDecisionRecord {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO dispatch_decisions
     (id, run_id, timestamp, decision_type, reason, previous_budget, new_budget, sample_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  stmt.run(
    input.id,
    input.runId || null,
    input.timestamp,
    input.decisionType,
    input.reason,
    input.previousBudget,
    input.newBudget,
    input.sampleJson || null,
    now,
  );
  return {
    id: input.id,
    runId: input.runId || null,
    timestamp: input.timestamp,
    decisionType: input.decisionType,
    reason: input.reason,
    previousBudget: input.previousBudget,
    newBudget: input.newBudget,
    sampleJson: input.sampleJson || null,
    createdAt: now,
  };
}

export function getRecentDispatchDecisions(db: DatabaseSync, limit = 20): DispatchDecisionRecord[] {
  const stmt = db.prepare(
    'SELECT * FROM dispatch_decisions ORDER BY created_at DESC LIMIT ?'
  );
  const rows = stmt.all(limit);
  return rows.map(mapRowToDispatchDecisionRecord);
}

function mapRowToResourceSampleRecord(row: Record<string, unknown>): ResourceSampleRecord {
  return {
    id: String(row.id),
    runId: row.run_id ? String(row.run_id) : null,
    timestamp: String(row.timestamp),
    cpuPct: Number(row.cpu_pct),
    memTotalMb: row.mem_total_mb != null ? Number(row.mem_total_mb) : null,
    memUsedMb: row.mem_used_mb != null ? Number(row.mem_used_mb) : null,
    memPct: row.mem_pct != null ? Number(row.mem_pct) : null,
    piActive: Number(row.pi_active),
    budget: Number(row.budget),
    dispatchPaused: Number(row.dispatch_paused ?? 0),
    pauseReason: row.pause_reason ? String(row.pause_reason) : null,
    degraded: Number(row.degraded ?? 0),
    degradeReason: row.degrade_reason ? String(row.degrade_reason) : null,
    source: String(row.source),
    createdAt: String(row.created_at),
  };
}

function mapRowToDispatchDecisionRecord(row: Record<string, unknown>): DispatchDecisionRecord {
  return {
    id: String(row.id),
    runId: row.run_id ? String(row.run_id) : null,
    timestamp: String(row.timestamp),
    decisionType: String(row.decision_type),
    reason: String(row.reason),
    previousBudget: Number(row.previous_budget),
    newBudget: Number(row.new_budget),
    sampleJson: row.sample_json ? String(row.sample_json) : null,
    createdAt: String(row.created_at),
  };
}
