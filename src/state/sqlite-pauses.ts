import type { DatabaseSync } from 'node:sqlite';
import { assertTransitionStage } from '../core/state-machine.js';
import type { StageRecord } from '../types/m2-types.js';
import type { CreateStagePauseInput, ResolveStagePauseInput, PauseRecord } from '../types/pause-types.js';
import { withImmediateUpdate } from './sqlite-transitions.js';

export function createStagePause(db: DatabaseSync, stage: StageRecord | null, input: CreateStagePauseInput): void {
  if (!stage || stage.runId !== input.runId) {
    throw new Error(`Stage ${input.stageId} does not belong to run ${input.runId}`);
  }
  assertTransitionStage(stage.status, 'paused');

  const createdAt = input.createdAt ?? new Date().toISOString();
  const requiredApprovalType = input.requiredApprovalType ?? null;
  const decisionId = input.decisionId ?? null;
  if ((requiredApprovalType === null) !== (decisionId === null)) {
    throw new Error('Protected pauses require both requiredApprovalType and decisionId');
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const active = db.prepare(
      'SELECT id FROM pause_records WHERE stage_id = ? AND resolved_at IS NULL'
    ).get(input.stageId) as { id: string } | undefined;
    if (active) {
      throw new Error(`Stage ${input.stageId} already has active pause ${active.id}`);
    }

    const stageUpdate = db.prepare(
      "UPDATE stages SET status = 'paused', updated_at = ? WHERE id = ? AND status = ?"
    ).run(createdAt, input.stageId, stage.status);
    if (Number(stageUpdate.changes) !== 1) {
      throw new Error(`Stage ${input.stageId} changed while pause was being created`);
    }

    db.prepare(
      `INSERT INTO pause_records
       (id, run_id, stage_id, reason_code, category, recoverable,
        required_approval_type, decision_id, evidence_summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      input.id, input.runId, input.stageId, input.reasonCode, input.category,
      input.recoverable ? 1 : 0, requiredApprovalType, decisionId,
      input.evidenceSummary, createdAt,
    );

    const eventData = JSON.stringify({
      pauseId: input.id,
      reason: input.reasonCode,
      category: input.category,
      recoverable: input.recoverable,
      requiredApprovalType,
      decisionId,
      evidenceSummary: input.evidenceSummary,
      ...(input.eventData ?? {}),
    });
    const eventColumns = db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>;
    const hasPrivacyProfile = eventColumns.some((column) => column.name === 'privacy_profile');
    if (hasPrivacyProfile) {
      db.prepare(
        `INSERT INTO events
         (id, run_id, stage_id, task_id, attempt_id, event_type, event_data_json, privacy_profile, created_at)
         VALUES (?, ?, ?, ?, ?, 'stage_paused', ?, ?, ?)`
      ).run(input.eventId, input.runId, input.stageId, input.taskId ?? null, input.attemptId ?? null, eventData, null, createdAt);
    } else {
      db.prepare(
        `INSERT INTO events
         (id, run_id, stage_id, task_id, attempt_id, event_type, event_data_json, created_at)
         VALUES (?, ?, ?, ?, ?, 'stage_paused', ?, ?)`
      ).run(input.eventId, input.runId, input.stageId, input.taskId ?? null, input.attemptId ?? null, eventData, createdAt);
    }

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getPauseRecord(db: DatabaseSync, pauseId: string): PauseRecord | null {
  const row = db.prepare('SELECT * FROM pause_records WHERE id = ?')
    .get(pauseId);
  return row ? mapRowToPauseRecord(row) : null;
}

export function getActivePauseForStage(db: DatabaseSync, stageId: string): PauseRecord | null {
  const row = db.prepare(
    'SELECT * FROM pause_records WHERE stage_id = ? AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 1'
  ).get(stageId);
  return row ? mapRowToPauseRecord(row) : null;
}

export function resolveStagePause(db: DatabaseSync, input: ResolveStagePauseInput): boolean {
  const resolutionNote = typeof input.resolutionNote === 'string'
    ? input.resolutionNote.trim()
    : input.resolutionNote;
  const resolvedAt = input.resolvedAt ?? new Date().toISOString();
  return withImmediateUpdate(db, () => {
    const row = db.prepare(
      'SELECT * FROM pause_records WHERE id = ? AND stage_id = ? AND resolved_at IS NULL'
    ).get(input.pauseId, input.stageId);
    if (!row) return false;
    const pause = mapRowToPauseRecord(row);
    if (!pause.recoverable) return false;

    const { requiredApprovalType, decisionId } = pause;
    if (requiredApprovalType) {
      if (!decisionId || input.approvalDecisionId !== decisionId) return false;
      const approval = db.prepare(
        `SELECT id FROM approval_decisions
         WHERE id = ? AND run_id = ? AND decision_type = ? AND status = 'approved'
           AND (expires_at IS NULL OR julianday(expires_at) > julianday(?))`
      ).get(decisionId, pause.runId, requiredApprovalType, resolvedAt);
      if (!approval) return false;
    }

    const stageUpdate = db.prepare(
      "UPDATE stages SET status = 'ready', updated_at = ? WHERE id = ? AND status = 'paused'"
    ).run(resolvedAt, input.stageId);
    if (Number(stageUpdate.changes) !== 1) return false;
    const pauseUpdate = db.prepare(
      `UPDATE pause_records SET resolved_at = ?, resolution_note = ?
       WHERE id = ? AND stage_id = ? AND resolved_at IS NULL`
    ).run(resolvedAt, resolutionNote, input.pauseId, input.stageId);
    if (Number(pauseUpdate.changes) !== 1) {
      throw new Error(`PauseRecord ${input.pauseId} changed during resolution`);
    }
    return true;
  });
}

function mapRowToPauseRecord(row: Record<string, unknown>): PauseRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    stageId: String(row.stage_id),
    reasonCode: String(row.reason_code),
    category: String(row.category) as PauseRecord['category'],
    recoverable: row.recoverable === 1 || row.recoverable === true,
    requiredApprovalType: row.required_approval_type ? String(row.required_approval_type) : null,
    decisionId: row.decision_id ? String(row.decision_id) : null,
    evidenceSummary: String(row.evidence_summary),
    createdAt: String(row.created_at),
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    resolutionNote: row.resolution_note ? String(row.resolution_note) : null,
  };
}
