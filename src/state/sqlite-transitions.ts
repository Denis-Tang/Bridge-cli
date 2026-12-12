import type { DatabaseSync } from 'node:sqlite';

/**
 * Run synchronous conditional writes under one writer lock. A rejected update
 * must roll back any prior changes, including writes to related tables.
 */
export function withImmediateUpdate(db: DatabaseSync, update: () => boolean): boolean {
  db.exec('BEGIN IMMEDIATE');
  try {
    const changed = update();
    db.exec(changed ? 'COMMIT' : 'ROLLBACK');
    return changed;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
    throw error;
  }
}

/** Shared compare-and-set for ordinary state transitions. */
export function updateStatus<S extends string>(
  db: DatabaseSync,
  table: 'runs' | 'stages' | 'tasks' | 'task_attempts',
  id: string,
  status: S,
  updatedAt: string,
  terminal: readonly S[],
  assertTransition: (from: S, to: S) => void,
): boolean {
  return withImmediateUpdate(db, () => {
    const row = db.prepare(`SELECT status FROM ${table} WHERE id = ?`).get(id);
    if (!row) return false;
    const current = String(row.status) as S;
    if (current === status) return true;
    if (terminal.includes(current)) return false;
    assertTransition(current, status);
    const result = db.prepare(
      `UPDATE ${table} SET status = ?, updated_at = ? WHERE id = ? AND status = ?`
    ).run(status, updatedAt, id, current);
    return Number(result.changes) === 1;
  });
}
