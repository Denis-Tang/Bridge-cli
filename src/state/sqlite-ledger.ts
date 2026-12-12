import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { TokenLedgerEntry } from '../types/m4-types.js';
import type { CreateTokenLedgerEntryInput, TokenUsageSummary } from './state-store.js';

export function insertTokenLedgerEntry(db: DatabaseSync, input: CreateTokenLedgerEntryInput): TokenLedgerEntry {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO token_ledger
     (id, run_id, stage_id, task_id, attempt_id, call_type, call_id,
      estimated_total, estimated_input, estimated_output,
      actual_total, actual_input, actual_output, actual_cache_hit,
      prompt_hash, model, duration_ms, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  stmt.run(
    input.id, input.runId, input.stageId || null, input.taskId || null,
    input.attemptId || null, input.callType, input.callId,
    input.estimatedTotal ?? null, input.estimatedInput ?? null, input.estimatedOutput ?? null,
    input.actualTotal ?? null, input.actualInput ?? null, input.actualOutput ?? null,
    input.actualCacheHit ?? null,
    input.promptHash || null, input.model || null, input.durationMs ?? null,
    input.status || 'estimated', now,
  );
  return {
    id: input.id, runId: input.runId,
    stageId: input.stageId || null, taskId: input.taskId || null, attemptId: input.attemptId || null,
    callType: input.callType as TokenLedgerEntry['callType'], callId: input.callId,
    estimatedTotal: input.estimatedTotal ?? null,
    estimatedInput: input.estimatedInput ?? null,
    estimatedOutput: input.estimatedOutput ?? null,
    actualTotal: input.actualTotal ?? null,
    actualInput: input.actualInput ?? null,
    actualOutput: input.actualOutput ?? null,
    actualCacheHit: input.actualCacheHit ?? null,
    promptHash: input.promptHash || null,
    model: input.model || null,
    durationMs: input.durationMs ?? null,
    isSynthetic: false,
    status: (input.status || 'estimated') as TokenLedgerEntry['status'],
    createdAt: now,
  };
}

export function updateTokenLedgerEntry(db: DatabaseSync, id: string, updates: Partial<Pick<TokenLedgerEntry, 'status' | 'actualTotal' | 'actualInput' | 'actualOutput' | 'actualCacheHit' | 'model' | 'durationMs'>>): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined) {
      const col = key.replace(/([A-Z])/g, '_$1').toLowerCase();
      sets.push(col + ' = ?');
      values.push(value);
    }
  }
  if (sets.length === 0) return false;
  values.push(id);
  const stmt = db.prepare('UPDATE token_ledger SET ' + sets.join(', ') + ' WHERE id = ?');
  stmt.run(...values);
  return true;
}

export function getTokenLedgerEntry(db: DatabaseSync, id: string): TokenLedgerEntry | null {
  const stmt = db.prepare('SELECT * FROM token_ledger WHERE id = ?');
  const row = stmt.get(id);
  if (!row) return null;
  return mapRowToTokenLedgerEntry(row);
}

export function listTokenLedgerEntries(db: DatabaseSync, runId: string, callType?: string): TokenLedgerEntry[] {
  let rows: Record<string, unknown>[];
  if (callType) {
    const stmt = db.prepare(
      'SELECT * FROM token_ledger WHERE run_id = ? AND call_type = ? ORDER BY created_at ASC'
    );
    rows = stmt.all(runId, callType);
  } else {
    const stmt = db.prepare(
      'SELECT * FROM token_ledger WHERE run_id = ? ORDER BY created_at ASC'
    );
    rows = stmt.all(runId);
  }
  return rows.map(mapRowToTokenLedgerEntry);
}

export function summarizeTokenUsage(entries: TokenLedgerEntry[]): TokenUsageSummary {
  const summary: TokenUsageSummary = {
    codexPlan: { estimated: 0, actual: 0 },
    codexReview: { estimated: 0, actual: 0 },
    piWorker: { estimated: 0, actual: 0 },
    totalEstimated: 0,
    totalActual: 0,
  };

  // Per-entry effective usage — each entry contributes exactly once.
  // Confirmed → actualTotal (confirmed value).
  // Estimated/unavailable → estimatedTotal (conservative estimate).
  for (const e of entries) {
    const isConfirmed = e.status === 'confirmed' && e.actualTotal != null;
    const effective = isConfirmed ? (e.actualTotal ?? 0) : (e.estimatedTotal ?? 0);

    const target = e.callType === 'codex_plan' ? summary.codexPlan
      : e.callType === 'codex_review' ? summary.codexReview
      : summary.piWorker;

    if (isConfirmed) {
      target.actual += effective;
      summary.totalActual += effective;
    } else {
      target.estimated += effective;
      summary.totalEstimated += effective;
    }
  }

  return summary;
}

function mapRowToTokenLedgerEntry(row: Record<string, unknown>): TokenLedgerEntry {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    stageId: row.stage_id ? String(row.stage_id) : null,
    taskId: row.task_id ? String(row.task_id) : null,
    attemptId: row.attempt_id ? String(row.attempt_id) : null,
    callType: String(row.call_type) as TokenLedgerEntry['callType'],
    callId: String(row.call_id),
    estimatedTotal: row.estimated_total != null ? Number(row.estimated_total) : null,
    estimatedInput: row.estimated_input != null ? Number(row.estimated_input) : null,
    estimatedOutput: row.estimated_output != null ? Number(row.estimated_output) : null,
    actualTotal: row.actual_total != null ? Number(row.actual_total) : null,
    actualInput: row.actual_input != null ? Number(row.actual_input) : null,
    actualOutput: row.actual_output != null ? Number(row.actual_output) : null,
    actualCacheHit: row.actual_cache_hit != null ? Number(row.actual_cache_hit) : null,
    promptHash: row.prompt_hash ? String(row.prompt_hash) : null,
    model: row.model ? String(row.model) : null,
    durationMs: row.duration_ms != null ? Number(row.duration_ms) : null,
    status: String(row.status) as TokenLedgerEntry['status'],
    createdAt: String(row.created_at),
  };
}
