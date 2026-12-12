import type { DatabaseSync } from 'node:sqlite';
import { lockId } from '../core/recovery-paths.js';
import type { PathLockRecord, CreatePathLockInput, ActualPathClaimRecord } from '../types/m2-types.js';
import type {
  AcquirePathLocksInput, AcquirePathLocksResult, ClaimActualPathsInput, ClaimActualPathsResult,
} from './state-store.js';
import { claimActualPathsInOpenTransaction, mapActualPathClaimRow } from './actual-path-claims.js';

export function createPathLock(db: DatabaseSync, input: CreatePathLockInput): PathLockRecord {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    'INSERT INTO path_locks (id, run_id, task_id, file_path, lock_type, status, acquired_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  stmt.run(input.id, input.runId, input.taskId, input.filePath, input.lockType || 'exclusive', 'locked', now);
  return {
    id: input.id, runId: input.runId, taskId: input.taskId,
    filePath: input.filePath, lockType: (input.lockType || 'exclusive'),
    status: 'locked', acquiredAt: now, releasedAt: null,
  };
}

export function acquirePathLocksAtomic(db: DatabaseSync, input: AcquirePathLocksInput): AcquirePathLocksResult {
  const violations: string[] = [];
  const normalized = normalizeLockPaths(input.filePaths, violations);
  if (violations.length > 0) {
    return { acquired: false, locks: [], conflicts: [], violations };
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const activeRows = db.prepare(
      "SELECT * FROM path_locks WHERE run_id = ? AND status = 'locked'"
    ).all(input.runId);
    const activeLocks = activeRows.map(mapRowToPathLockRecord);
    const conflicts = activeLocks.filter((lock) => lock.taskId !== input.taskId
      && normalized.some((filePath) => lockPathsOverlap(filePath, normalizePersistedLockPath(lock.filePath))));

    if (conflicts.length > 0) {
      db.exec('ROLLBACK');
      return { acquired: false, locks: [], conflicts, violations: [] };
    }

    const now = new Date().toISOString();
    const insert = db.prepare(
      'INSERT INTO path_locks (id, run_id, task_id, file_path, lock_type, status, acquired_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    const selectById = db.prepare('SELECT * FROM path_locks WHERE id = ?');
    const relock = db.prepare('UPDATE path_locks SET status = ?, acquired_at = ?, released_at = NULL, lock_type = ?, file_path = ? WHERE id = ?');
    const existingByPath = new Map(
      activeLocks
        .filter((lock) => lock.taskId === input.taskId)
        .map((lock) => [normalizePersistedLockPath(lock.filePath), lock]),
    );
    const locks: PathLockRecord[] = [];

    for (const filePath of normalized) {
      const existing = existingByPath.get(filePath);
      if (existing) {
        locks.push(existing);
        continue;
      }
      const id = lockId(input.runId, input.taskId, filePath);
      const oldRow = selectById.get(id);
      if (oldRow) {
        const old = mapRowToPathLockRecord(oldRow);
        if (old.runId !== input.runId || old.taskId !== input.taskId) {
          db.exec('ROLLBACK');
          return { acquired: false, locks: [], conflicts: [old], violations: [] };
        }
        relock.run('locked', now, input.lockType || 'exclusive', filePath, id);
        locks.push({
          ...old,
          filePath,
          lockType: (input.lockType || 'exclusive'),
          status: 'locked',
          acquiredAt: now,
          releasedAt: null,
        });
        continue;
      }
      insert.run(id, input.runId, input.taskId, filePath, input.lockType || 'exclusive', 'locked', now);
      locks.push({
        id,
        runId: input.runId,
        taskId: input.taskId,
        filePath,
        lockType: (input.lockType || 'exclusive'),
        status: 'locked',
        acquiredAt: now,
        releasedAt: null,
      });
    }

    db.exec('COMMIT');
    return { acquired: true, locks, conflicts: [], violations: [] };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export function claimActualPathsAtomic(db: DatabaseSync, input: ClaimActualPathsInput): ClaimActualPathsResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = claimActualPathsInOpenTransaction(db, input);
    if (!result.claimed) {
      db.exec('ROLLBACK');
      return result;
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
    throw error;
  }
}

export function listActualPathClaims(db: DatabaseSync, stageId: string): ActualPathClaimRecord[] {
  const rows = db.prepare('SELECT * FROM actual_path_claims WHERE stage_id = ? ORDER BY created_at, normalized_path')
    .all(stageId);
  return rows.map(mapActualPathClaimRow);
}

export function releaseActualPathClaimsForStage(db: DatabaseSync, stageId: string, releasedAt: string): number {
  const result = db.prepare('UPDATE actual_path_claims SET released_at = ? WHERE stage_id = ? AND released_at IS NULL')
    .run(releasedAt, stageId);
  return Number(result.changes);
}

export function getPathLock(db: DatabaseSync, lockId: string): PathLockRecord | null {
  const stmt = db.prepare('SELECT * FROM path_locks WHERE id = ?');
  const row = stmt.get(lockId);
  if (!row) return null;
  return mapRowToPathLockRecord(row);
}

export function releasePathLock(db: DatabaseSync, lockId: string, releasedAt: string): boolean {
  const stmt = db.prepare('UPDATE path_locks SET status = ?, released_at = ? WHERE id = ?');
  stmt.run('released', releasedAt, lockId);
  return true;
}

export function getActiveLocksForRun(db: DatabaseSync, runId: string): PathLockRecord[] {
  const stmt = db.prepare(
    "SELECT * FROM path_locks WHERE run_id = ? AND status = 'locked' ORDER BY acquired_at ASC"
  );
  const rows = stmt.all(runId);
  return rows.map(mapRowToPathLockRecord);
}

export function getConflictingLocks(db: DatabaseSync, taskId: string, filePaths: string[], runId: string): PathLockRecord[] {
  if (filePaths.length === 0) return [];
  const violations: string[] = [];
  const normalized = normalizeLockPaths(filePaths, violations);
  const rows = db.prepare(
    "SELECT * FROM path_locks WHERE run_id = ? AND status = 'locked' AND task_id != ?"
  ).all(runId, taskId);
  const locks = rows.map(mapRowToPathLockRecord);
  if (violations.length > 0) return locks;
  return locks.filter((lock) => normalized.some((filePath) => lockPathsOverlap(filePath, normalizePersistedLockPath(lock.filePath))));
}

function normalizeLockPaths(filePaths: string[], violations: string[]): string[] {
  const normalized = new Set<string>();
  for (const filePath of filePaths) {
    const result = normalizeLockPath(filePath);
    if (result.ok) normalized.add(result.path);
    else violations.push(`Unsafe lock path '${filePath}': ${result.reason}`);
  }
  return Array.from(normalized).sort();
}

function normalizeLockPath(filePath: string): { ok: true; path: string } | { ok: false; reason: string } {
  const raw = String(filePath || '').replace(/\\/g, '/').trim();
  if (!raw) return { ok: false, reason: 'empty path' };
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('//')) {
    return { ok: false, reason: 'absolute path is forbidden' };
  }
  const parts = raw.split('/').filter((part) => part.length > 0 && part !== '.');
  if (parts.includes('..')) return { ok: false, reason: '.. escape is forbidden' };
  if (parts.length === 0) return { ok: false, reason: 'empty path' };
  return { ok: true, path: parts.join('/').toLowerCase() };
}

function normalizePersistedLockPath(filePath: string): string {
  const result = normalizeLockPath(filePath);
  return result.ok ? result.path : String(filePath).replace(/\\/g, '/').toLowerCase();
}

function lockPathsOverlap(left: string, right: string): boolean {
  if (left === right) return true;
  const leftPrefix = left.endsWith('/') ? left : left + '/';
  const rightPrefix = right.endsWith('/') ? right : right + '/';
  return left.startsWith(rightPrefix) || right.startsWith(leftPrefix);
}

function mapRowToPathLockRecord(row: Record<string, unknown>): PathLockRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    filePath: String(row.file_path),
    lockType: String(row.lock_type) as PathLockRecord['lockType'],
    status: String(row.status) as PathLockRecord['status'],
    acquiredAt: String(row.acquired_at),
    releasedAt: row.released_at ? String(row.released_at) : null,
  };
}
