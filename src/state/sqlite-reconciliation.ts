import type { DatabaseSync } from 'node:sqlite';
import {
  assertTransitionAttempt, assertTransitionStage, TERMINAL_STAGE_STATUSES, type AttemptStatus, type StageStatus,
} from '../core/state-machine.js';
import type {
  ReconciliationReportRecord, ReconciliationFindingRecord, CreateReconciliationReportInput, CreateReconciliationFindingInput,
} from '../types/m5-types.js';
import type { AtomicApplyInput, AtomicApplyResult } from './state-store.js';

export function insertReconciliationReport(db: DatabaseSync, input: CreateReconciliationReportInput, now = new Date().toISOString()): ReconciliationReportRecord {
  const stmt = db.prepare(
    `INSERT INTO reconciliation_reports
     (id, run_id, phase, initiated_by, total_findings, blocking_count,
      applied_count, skipped_count, summary_json, started_at, finished_at, created_at)
     VALUES (?, ?, 'applied', 'user_direct', ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  stmt.run(
    input.id, input.runId,
    input.totalFindings, input.blockingCount, input.appliedCount, input.skippedCount,
    input.summaryJson, input.startedAt, input.finishedAt || null, now,
  );
  return {
    id: input.id,
    runId: input.runId,
    phase: 'applied',
    initiatedBy: 'user_direct',
    totalFindings: input.totalFindings,
    blockingCount: input.blockingCount,
    appliedCount: input.appliedCount,
    skippedCount: input.skippedCount,
    summaryJson: input.summaryJson,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt || null,
    createdAt: now,
  };
}

export function getLatestReconciliationReport(db: DatabaseSync, runId: string): ReconciliationReportRecord | null {
  const stmt = db.prepare(
    'SELECT * FROM reconciliation_reports WHERE run_id = ? ORDER BY created_at DESC LIMIT 1'
  );
  const row = stmt.get(runId);
  if (!row) return null;
  return mapRowToReconciliationReportRecord(row);
}

export function insertReconciliationFinding(db: DatabaseSync, input: CreateReconciliationFindingInput, now = new Date().toISOString()): ReconciliationFindingRecord {
  const stmt = db.prepare(
    `INSERT INTO reconciliation_findings
     (id, report_id, run_id, entity_type, entity_id, kind, severity, status,
      proposal, applied_action, evidence_hash, created_at, applied_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  stmt.run(
    input.id, input.reportId, input.runId,
    input.entityType, input.entityId, input.kind, input.severity, input.status,
    input.proposal, input.appliedAction || null, input.evidenceHash,
    now, input.appliedAt || null,
  );
  return {
    id: input.id,
    reportId: input.reportId,
    runId: input.runId,
    entityType: input.entityType,
    entityId: input.entityId,
    kind: input.kind,
    severity: input.severity,
    status: input.status,
    proposal: input.proposal,
    appliedAction: input.appliedAction || null,
    evidenceHash: input.evidenceHash,
    createdAt: now,
    appliedAt: input.appliedAt || null,
  };
}

export function listReconciliationFindings(db: DatabaseSync, reportId: string): ReconciliationFindingRecord[] {
  const stmt = db.prepare(
    'SELECT * FROM reconciliation_findings WHERE report_id = ? ORDER BY created_at ASC'
  );
  const rows = stmt.all(reportId);
  return rows.map(mapRowToReconciliationFindingRecord);
}

export function listReconciliationReports(db: DatabaseSync, runId: string): ReconciliationReportRecord[] {
  const stmt = db.prepare(
    'SELECT * FROM reconciliation_reports WHERE run_id = ? ORDER BY created_at DESC'
  );
  const rows = stmt.all(runId);
  return rows.map(mapRowToReconciliationReportRecord);
}

export function applyReconciliationAtomically(db: DatabaseSync, input: AtomicApplyInput): AtomicApplyResult {
  const now = new Date().toISOString();
  let appliedCount = 0;
  let skippedCount = 0;
  const appliedActions: AtomicApplyResult['appliedActions'] = [];

  // ── BEGIN IMMEDIATE transaction ──
  db.exec('BEGIN IMMEDIATE');

  try {
    // Execute each safe action
    for (const action of input.actions) {
      const result = executeAtomicAction(db, action, now);
      appliedActions.push(result);
      if (result.success) appliedCount++;
      else skippedCount++;
    }

    const report = insertReconciliationReport(db, input.reportInput, now);
    for (const finding of input.findingInputs) insertReconciliationFinding(db, finding, now);

    // Persist events
    for (const ev of input.eventInputs) {
      const evStmt = db.prepare(
        `INSERT INTO events (id, run_id, stage_id, task_id, attempt_id, event_type, event_data_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      evStmt.run(
        ev.id, ev.runId, ev.stageId || null, ev.taskId || null,
        ev.attemptId || null, ev.eventType,
        ev.eventData ? JSON.stringify(ev.eventData) : null, now,
      );
    }

    // COMMIT
    db.exec('COMMIT');

    // Re-read persisted records
    const reportRecordStmt = db.prepare(
      'SELECT * FROM reconciliation_reports WHERE id = ?'
    );
    const reportRow = reportRecordStmt.get(input.reportInput.id);
    const reportRecord = reportRow ? mapRowToReconciliationReportRecord(reportRow) : report;
    const findingRecords = listReconciliationFindings(db, input.reportInput.id);

    const eventRows = input.eventInputs.map((ev) => ({
      id: ev.id, runId: ev.runId, stageId: ev.stageId || null,
      taskId: ev.taskId || null, attemptId: ev.attemptId || null,
      eventType: ev.eventType,
      eventDataJson: ev.eventData ? JSON.stringify(ev.eventData) : null,
      createdAt: now,
    }));

    return {
      reportRecord, findingRecords, eventRecords: eventRows,
      appliedActions, appliedCount, skippedCount,
    };
  } catch (err) {
    // ── ROLLBACK on any failure ──
    try { db.exec('ROLLBACK'); } catch { /* best effort */ }
    throw err;
  }
}

function executeAtomicAction(
  db: DatabaseSync,
  action: AtomicApplyInput['actions'][0],
  now: string,
): { actionType: string; targetEntityId: string; success: boolean; error?: string } {
  try {
    switch (action.actionType) {
      case 'mark_attempt_interrupted': {
        const existing = db.prepare('SELECT status FROM task_attempts WHERE id = ?')
          .get(action.targetEntityId);
        if (!existing) return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Attempt not found' };
        const current = String(existing.status);
        if (current === 'interrupted') return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true };
        if (['approved', 'failed', 'canceled'].includes(current)) {
          return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: `Attempt is terminal: ${current}` };
        }
        const changed = db.prepare(
          'UPDATE task_attempts SET status = ?, exit_reason = ?, stopped_at = ?, updated_at = ? WHERE id = ? AND status = ?'
        ).run('interrupted', `reconciled: ${action.metadata.reason || 'unknown'}`, now, now, action.targetEntityId, current);
        return Number(changed.changes) === 1
          ? { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true }
          : { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Attempt status changed concurrently' };
      }

      case 'release_lock': {
        const lock = db.prepare('SELECT status FROM path_locks WHERE id = ?')
          .get(action.targetEntityId);
        if (!lock) return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Lock not found' };
        if (lock.status === 'released') return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true };
        if (lock.status !== 'locked') return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: `Unexpected lock status: ${String(lock.status)}` };
        const changed = db.prepare("UPDATE path_locks SET status = 'released', released_at = ? WHERE id = ? AND status = 'locked'")
          .run(now, action.targetEntityId);
        return Number(changed.changes) === 1
          ? { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true }
          : { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Lock status changed concurrently' };
      }

      case 'mark_stage_paused': {
        const existing = db.prepare('SELECT status FROM stages WHERE id = ?')
          .get(action.targetEntityId);
        if (!existing) return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Stage not found' };
        const current = String(existing.status) as StageStatus;
        if (current === 'paused') return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true };
        if (TERMINAL_STAGE_STATUSES.includes(current)) {
          return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: `Stage is terminal: ${current}` };
        }
        assertTransitionStage(current, 'paused');
        const changed = db.prepare("UPDATE stages SET status = 'paused', updated_at = ? WHERE id = ? AND status = ?")
          .run(now, action.targetEntityId, current);
        return Number(changed.changes) === 1
          ? { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true }
          : { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Stage status changed concurrently' };
      }

      case 'mark_attempt_canceled': {
        const existing = db.prepare('SELECT status FROM task_attempts WHERE id = ?')
          .get(action.targetEntityId);
        if (!existing) return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Attempt not found' };
        const current = String(existing.status);
        if (current === 'canceled') return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true };
        if (['approved', 'failed', 'interrupted'].includes(current)) {
          return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: `Attempt is terminal: ${current}` };
        }
        const changed = db.prepare(
          "UPDATE task_attempts SET status = 'canceled', exit_reason = ?, stopped_at = ?, updated_at = ? WHERE id = ? AND status = ?"
        ).run(`reconciled: ${action.metadata.reason || 'canceled_run_recovery'}`, now, now, action.targetEntityId, current);
        return Number(changed.changes) === 1
          ? { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true }
          : { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Attempt status changed concurrently' };
      }

      case 'mark_stage_canceled': {
        const existing = db.prepare('SELECT status FROM stages WHERE id = ?')
          .get(action.targetEntityId);
        if (!existing) return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Stage not found' };
        const current = String(existing.status) as StageStatus;
        if (current === 'canceled') return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true };
        if (TERMINAL_STAGE_STATUSES.includes(current)) {
          return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: `Stage is terminal: ${current}` };
        }
        assertTransitionStage(current, 'canceled');
        const changed = db.prepare("UPDATE stages SET status = 'canceled', updated_at = ? WHERE id = ? AND status = ?")
          .run(now, action.targetEntityId, current);
        return Number(changed.changes) === 1
          ? { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true }
          : { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Stage status changed concurrently' };
      }

      case 'update_integration_batch_completed': {
        const batch = db.prepare('SELECT status FROM integration_batches WHERE id = ?')
          .get(action.targetEntityId);
        if (!batch) return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Integration batch not found' };
        const current = String(batch.status);
        if (current === 'completed') return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true };
        if (current === 'failed') return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Integration batch is failed' };
        const changed = db.prepare("UPDATE integration_batches SET status = 'completed', finished_at = ? WHERE id = ? AND status = ?")
          .run(now, action.targetEntityId, current);
        return Number(changed.changes) === 1
          ? { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true }
          : { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Integration batch status changed concurrently' };
      }

      case 'update_approval_expired': {
        const approval = db.prepare('SELECT status FROM approval_decisions WHERE id = ?')
          .get(action.targetEntityId);
        if (!approval) return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Approval not found' };
        if (approval.status === 'expired') return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true };
        if (approval.status !== 'pending') return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: `Approval is not pending: ${String(approval.status)}` };
        const changed = db.prepare("UPDATE approval_decisions SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'")
          .run(now, action.targetEntityId);
        return Number(changed.changes) === 1
          ? { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true }
          : { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Approval status changed concurrently' };
      }

      case 'update_attempt_status_by_review': {
        const attempt = db.prepare('SELECT task_id, status FROM task_attempts WHERE id = ?')
          .get(action.targetEntityId);
        if (!attempt) {
          return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Attempt not found' };
        }
        const reviews = db.prepare('SELECT status FROM reviews WHERE task_id = ? ORDER BY created_at DESC LIMIT 1')
          .all(attempt.task_id);
        const latestReview = reviews[0];
        if (!latestReview) {
          return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'No review found' };
        }
        const newStatus = String(latestReview.status);
        if (newStatus === 'approved' || newStatus === 'rework_required') {
          const current = String(attempt.status) as AttemptStatus;
          if (current === newStatus) return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true };
          assertTransitionAttempt(current, newStatus);
          const changed = db.prepare('UPDATE task_attempts SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
            .run(newStatus, now, action.targetEntityId, current);
          return Number(changed.changes) === 1
            ? { actionType: action.actionType, targetEntityId: action.targetEntityId, success: true }
            : { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: 'Attempt status changed concurrently' };
        }
        return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: `Unexpected review status: ${newStatus}` };
      }

      default:
        return { actionType: action.actionType, targetEntityId: action.targetEntityId, success: false, error: `Unknown action: ${action.actionType}` };
    }
  } catch (err) {
    return {
      actionType: action.actionType, targetEntityId: action.targetEntityId, success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function mapRowToReconciliationReportRecord(row: Record<string, unknown>): ReconciliationReportRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    phase: 'applied',
    initiatedBy: 'user_direct',
    totalFindings: Number(row.total_findings),
    blockingCount: Number(row.blocking_count),
    appliedCount: Number(row.applied_count),
    skippedCount: Number(row.skipped_count),
    summaryJson: String(row.summary_json),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    createdAt: String(row.created_at),
  };
}

function mapRowToReconciliationFindingRecord(row: Record<string, unknown>): ReconciliationFindingRecord {
  return {
    id: String(row.id),
    reportId: String(row.report_id),
    runId: String(row.run_id),
    entityType: String(row.entity_type) as ReconciliationFindingRecord['entityType'],
    entityId: String(row.entity_id),
    kind: String(row.kind) as ReconciliationFindingRecord['kind'],
    severity: String(row.severity) as ReconciliationFindingRecord['severity'],
    status: String(row.status) as ReconciliationFindingRecord['status'],
    proposal: String(row.proposal),
    appliedAction: row.applied_action ? String(row.applied_action) : null,
    evidenceHash: String(row.evidence_hash),
    createdAt: String(row.created_at),
    appliedAt: row.applied_at ? String(row.applied_at) : null,
  };
}
