import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { CostReservation, CallType } from '../types/m4-types.js';
import type {
  CreateCostReservationInput, CostReservationResult, FinalizeCostReservationInput, WriteOffCostReservationInput,
} from './state-store.js';
import { withImmediateUpdate } from './sqlite-transitions.js';

export function reserveCost(db: DatabaseSync, input: CreateCostReservationInput): CostReservationResult {
  if (!(input.budgetLimit > 0) || !(input.reservedCost > 0)) {
    throw new Error('cost budget and reservation must be positive');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`
      SELECT COALESCE(SUM(CASE
        WHEN status = 'confirmed' AND actual_cost IS NOT NULL THEN actual_cost
        WHEN status IN ('reserved', 'unavailable') THEN reserved_cost
        ELSE 0 END), 0) AS committed
      FROM cost_reservations WHERE run_id = ?
    `).get(input.runId) as Record<string, unknown>;
    const committedCost = Number(row.committed ?? 0);
    const remaining = Math.max(0, input.budgetLimit - committedCost);
    if (input.reservedCost > remaining + 1e-9) {
      db.exec('ROLLBACK');
      return { allowed: false, reservation: null, committedCost, remaining,
        reason: `cost_budget_exceeded: ${input.reservedCost} requested, ${remaining} remaining` };
    }
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO cost_reservations
        (id, run_id, stage_id, task_id, attempt_id, call_type, call_id, currency,
         budget_limit, reserved_cost, status, pricing_version, usage_status,
         phase, owner_id, lease_expires_at, heartbeat_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, 'pending',
              'reserved', ?, ?, ?, ?, ?)
    `).run(input.id, input.runId, input.stageId ?? null, input.taskId ?? null,
      input.attemptId ?? null, input.callType, input.callId, input.currency,
      input.budgetLimit, input.reservedCost, input.pricingVersion,
      input.ownerId ?? null, input.leaseExpiresAt ?? null, input.heartbeatAt ?? now, now, now);
    db.exec('COMMIT');
    const inserted = db.prepare('SELECT * FROM cost_reservations WHERE id = ?').get(input.id) as Record<string, unknown>;
    return { allowed: true, reservation: mapRowToCostReservation(inserted),
      committedCost: committedCost + input.reservedCost,
      remaining: Math.max(0, remaining - input.reservedCost) };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    throw error;
  }
}

export function markCostReservationSpawned(db: DatabaseSync, id: string, ownerId: string, spawnedAt: string): boolean {
  const result = db.prepare(`
    UPDATE cost_reservations
    SET phase = 'spawned', spawned_at = ?, heartbeat_at = ?, updated_at = ?
    WHERE id = ? AND status = 'reserved' AND phase = 'reserved'
      AND (owner_id IS NULL OR owner_id = ?)
  `).run(spawnedAt, spawnedAt, spawnedAt, id, ownerId);
  return Number(result.changes) === 1;
}

export function heartbeatCostReservation(
  db: DatabaseSync,
  id: string,
  ownerId: string,
  heartbeatAt: string,
  leaseExpiresAt: string,
): boolean {
  const result = db.prepare(`
    UPDATE cost_reservations SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
    WHERE id = ? AND status = 'reserved' AND (owner_id IS NULL OR owner_id = ?)
  `).run(heartbeatAt, leaseExpiresAt, heartbeatAt, id, ownerId);
  return Number(result.changes) === 1;
}

export function finalizeCostReservation(
  db: DatabaseSync,
  input: FinalizeCostReservationInput,
): boolean {
  if (!input.terminationEvidence.trim()) {
    throw new Error('termination evidence is required');
  }
  if (input.outcome === 'confirmed'
    && (input.actualCost == null || !Number.isFinite(input.actualCost) || input.actualCost < 0)) {
    throw new Error('actual cost must be a finite non-negative number');
  }
  if (input.actualCost != null && (!Number.isFinite(input.actualCost) || input.actualCost < 0)) {
    throw new Error('actual cost must be a finite non-negative number');
  }

  const settledAt = input.settledAt ?? new Date().toISOString();
  const actualCost = input.outcome === 'confirmed' ? input.actualCost ?? null : null;
  return withImmediateUpdate(db, () => {
    const reservation = db.prepare(
      'SELECT * FROM cost_reservations WHERE id = ? AND status = ?'
    ).get(input.id, 'reserved');
    if (!reservation) return false;
    if (reservation.owner_id && input.ownerId && String(reservation.owner_id) !== input.ownerId) return false;
    if (input.outcome === 'released' && reservation.spawned_at != null) return false;

    const usageStatus = input.outcome === 'confirmed'
      ? 'confirmed'
      : input.outcome === 'unavailable' ? 'unavailable' : 'pending';
    const result = db.prepare(`
      UPDATE cost_reservations
      SET status = ?, usage_status = ?, actual_cost = ?, phase = 'settled',
          termination_evidence = ?, settled_at = ?, updated_at = ?
      WHERE id = ? AND status = 'reserved'
    `).run(
      input.outcome,
      usageStatus,
      actualCost,
      input.terminationEvidence,
      settledAt,
      settledAt,
      input.id,
    );
    if (Number(result.changes) !== 1) return false;

    const eventData = JSON.stringify({
      reservationId: input.id,
      outcome: input.outcome,
      terminationEvidence: input.terminationEvidence,
    });
    insertCostEvent(db, reservation, `${input.id}-settled-${Date.now()}`,
      'cost_reservation_settled', eventData, settledAt);
    return true;
  });
}

export function writeOffCostReservation(db: DatabaseSync, input: WriteOffCostReservationInput): boolean {
  const note = typeof input.decisionNote === 'string' ? input.decisionNote.trim() : '';
  if (!note) {
    throw new Error('write-off requires --decision-note (explicit auditable decision)');
  }
  const settledAt = input.writtenOffAt ?? new Date().toISOString();
  return withImmediateUpdate(db, () => {
    const reservation = db.prepare(
      'SELECT * FROM cost_reservations WHERE id = ?'
    ).get(input.id);
    if (!reservation) return false;
    if (String(reservation.status) !== 'unavailable') return false;
    if (reservation.owner_id && input.ownerId && String(reservation.owner_id) !== input.ownerId) return false;
    const result = db.prepare(`
      UPDATE cost_reservations
      SET status = 'written_off', usage_status = 'unavailable', phase = 'settled',
          termination_evidence = 'manual_write_off', settled_at = ?, updated_at = ?
      WHERE id = ? AND status = 'unavailable'
    `).run(settledAt, settledAt, input.id);
    if (Number(result.changes) !== 1) return false;

    const eventData = JSON.stringify({
      reservationId: input.id,
      outcome: 'written_off',
      decisionNote: note,
      writtenOffAmount: Number(reservation.reserved_cost ?? 0),
      settledAt,
    });
    insertCostEvent(db, reservation, `${input.id}-written-off-${Date.now()}`,
      'cost_reservation_written_off', eventData, settledAt);
    return true;
  });
}

export async function reconcileStaleCostReservations(
  db: DatabaseSync,
  runId: string,
  now: string,
  finalize: (input: FinalizeCostReservationInput) => Promise<boolean>,
): Promise<number> {
  const stale = db.prepare(`
    SELECT * FROM cost_reservations
    WHERE run_id = ? AND status = 'reserved' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
    ORDER BY created_at ASC
  `).all(runId, now);
  let settled = 0;
  for (const reservation of stale) {
    let ownerInactive = false;
    if (reservation.attempt_id) {
      const attempt = db.prepare('SELECT status FROM task_attempts WHERE id = ?')
        .get(reservation.attempt_id) as { status: string } | undefined;
      ownerInactive = !attempt || ['approved', 'failed', 'interrupted', 'canceled'].includes(attempt.status);
    } else {
      const run = db.prepare('SELECT status FROM runs WHERE id = ?')
        .get(runId) as { status: string } | undefined;
      ownerInactive = !run || ['completed', 'failed', 'canceled'].includes(run.status);
    }
    const provablyNeverSpawned = reservation.spawned_at == null && String(reservation.phase) === 'reserved';
    const outcome = provablyNeverSpawned && ownerInactive ? 'released' : 'unavailable';
    const changed = await finalize({
      id: String(reservation.id),
      outcome,
      ownerId: reservation.owner_id ? String(reservation.owner_id) : null,
      terminationEvidence: outcome === 'released'
        ? 'expired_lease_owner_inactive_no_spawn_evidence'
        : 'expired_lease_spawn_or_owner_state_unknown',
      settledAt: now,
    });
    if (changed) settled++;
  }
  return settled;
}

export function listCostReservations(db: DatabaseSync, runId: string): CostReservation[] {
  try {
    const rows = db.prepare('SELECT * FROM cost_reservations WHERE run_id = ? ORDER BY created_at ASC').all(runId);
    return rows.map(mapRowToCostReservation);
  } catch (error) {
    if (error instanceof Error && error.message.includes('no such table')) return [];
    throw error;
  }
}

/** Persist the audit record inside the same transaction as the reservation. */
function insertCostEvent(
  db: DatabaseSync,
  reservation: Record<string, SQLOutputValue>,
  eventId: string,
  type: 'cost_reservation_settled' | 'cost_reservation_written_off',
  eventData: string,
  settledAt: string,
): void {
  const hasPrivacyProfile = db.prepare('PRAGMA table_info(events)').all()
    .some(column => column.name === 'privacy_profile');
  const columns = hasPrivacyProfile ? ', privacy_profile' : '';
  const values = hasPrivacyProfile ? ', NULL' : '';
  db.prepare(`
    INSERT INTO events (id, run_id, stage_id, task_id, attempt_id, event_type, event_data_json${columns}, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?${values}, ?)
  `).run(eventId, reservation.run_id, reservation.stage_id ?? null, reservation.task_id ?? null,
    reservation.attempt_id ?? null, type, eventData, settledAt);
}

function mapRowToCostReservation(row: Record<string, unknown>): CostReservation {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    stageId: row.stage_id ? String(row.stage_id) : null,
    taskId: row.task_id ? String(row.task_id) : null,
    attemptId: row.attempt_id ? String(row.attempt_id) : null,
    callType: String(row.call_type) as CallType,
    callId: String(row.call_id),
    currency: String(row.currency) as 'CNY' | 'USD',
    budgetLimit: Number(row.budget_limit),
    reservedCost: Number(row.reserved_cost),
    actualCost: row.actual_cost != null ? Number(row.actual_cost) : null,
    status: String(row.status) as CostReservation['status'],
    pricingVersion: String(row.pricing_version),
    usageStatus: String(row.usage_status) as CostReservation['usageStatus'],
    phase: String(row.phase ?? 'reserved') as CostReservation['phase'],
    spawnedAt: row.spawned_at ? String(row.spawned_at) : null,
    ownerId: row.owner_id ? String(row.owner_id) : null,
    leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : null,
    heartbeatAt: row.heartbeat_at ? String(row.heartbeat_at) : null,
    terminationEvidence: row.termination_evidence ? String(row.termination_evidence) : null,
    settledAt: row.settled_at ? String(row.settled_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
