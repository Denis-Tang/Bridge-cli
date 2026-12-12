import type { DatabaseSync } from 'node:sqlite';
import type { ApprovalDecision, BudgetPolicy, RiskAssessment } from '../types/m4-types.js';
import type { CreateApprovalDecisionInput, CreateBudgetPolicyInput, CreateRiskAssessmentInput } from './state-store.js';

export function createApprovalDecision(db: DatabaseSync, input: CreateApprovalDecisionInput): ApprovalDecision {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO approval_decisions
     (id, run_id, gate, decision_type, scope, status, approved_by, expires_at, metadata_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  stmt.run(
    input.id, input.runId, input.gate, input.decisionType, input.scope,
    input.status || 'pending', input.approvedBy || 'user',
    input.expiresAt || null,
    input.metadata ? JSON.stringify(input.metadata) : null,
    now, now,
  );
  return {
    id: input.id, runId: input.runId, gate: input.gate as ApprovalDecision['gate'],
    decisionType: input.decisionType as ApprovalDecision['decisionType'],
    scope: input.scope as ApprovalDecision['scope'],
    status: (input.status || 'pending') as ApprovalDecision['status'],
    approvedBy: (input.approvedBy || 'user') as ApprovalDecision['approvedBy'],
    approvedAt: null, expiresAt: input.expiresAt || null,
    revokedAt: null, revokeReason: null,
    metadata: input.metadata || {},
    createdAt: now, updatedAt: now,
  };
}

export function getApprovalDecision(db: DatabaseSync, id: string): ApprovalDecision | null {
  const stmt = db.prepare('SELECT * FROM approval_decisions WHERE id = ?');
  const row = stmt.get(id);
  if (!row) return null;
  return mapRowToApprovalDecision(row);
}

export function updateApprovalDecisionStatus(db: DatabaseSync, id: string, status: string, updatedAt: string): boolean {
  // A concurrent revoke must not be overwritten by a stale pending read.
  const stmt = db.prepare(`UPDATE approval_decisions SET status = ?, updated_at = ?
    WHERE id = ? AND (? <> 'approved' OR (status = 'pending'
      AND (expires_at IS NULL OR julianday(expires_at) > julianday('now'))))`);
  return Number(stmt.run(status, updatedAt, id, status).changes) === 1;
}

export function listApprovalDecisions(db: DatabaseSync, runId: string, status?: string): ApprovalDecision[] {
  let rows: Record<string, unknown>[];
  if (status) {
    const stmt = db.prepare(
      'SELECT * FROM approval_decisions WHERE run_id = ? AND status = ? ORDER BY created_at ASC'
    );
    rows = stmt.all(runId, status);
  } else {
    const stmt = db.prepare(
      'SELECT * FROM approval_decisions WHERE run_id = ? ORDER BY created_at ASC'
    );
    rows = stmt.all(runId);
  }
  return rows.map(mapRowToApprovalDecision);
}

export function getPendingApprovals(db: DatabaseSync, runId: string): ApprovalDecision[] {
  return listApprovalDecisions(db, runId, 'pending');
}

export function createBudgetPolicy(db: DatabaseSync, input: CreateBudgetPolicyInput): BudgetPolicy {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO budget_policies
     (id, run_id, scope, policy_type, token_limit, action_on_exceed, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  stmt.run(
    input.id, input.runId || null, input.scope, input.policyType,
    input.tokenLimit, input.actionOnExceed || 'pause', now, now,
  );
  return {
    id: input.id, runId: input.runId || null,
    scope: input.scope as BudgetPolicy['scope'],
    policyType: input.policyType as BudgetPolicy['policyType'],
    tokenLimit: input.tokenLimit,
    actionOnExceed: (input.actionOnExceed || 'pause') as BudgetPolicy['actionOnExceed'],
    createdAt: now, updatedAt: now,
  };
}

export function getBudgetPolicy(db: DatabaseSync, id: string): BudgetPolicy | null {
  const stmt = db.prepare('SELECT * FROM budget_policies WHERE id = ?');
  const row = stmt.get(id);
  if (!row) return null;
  return mapRowToBudgetPolicy(row);
}

export function updateBudgetPolicy(db: DatabaseSync, id: string, tokenLimit: number, action: string): boolean {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    'UPDATE budget_policies SET token_limit = ?, action_on_exceed = ?, updated_at = ? WHERE id = ?'
  );
  stmt.run(tokenLimit, action, now, id);
  return true;
}

export function listBudgetPolicies(db: DatabaseSync, runId?: string | null): BudgetPolicy[] {
  let rows: Record<string, unknown>[];
  if (runId === undefined) {
    // List all
    const stmt = db.prepare('SELECT * FROM budget_policies ORDER BY created_at ASC');
    rows = stmt.all();
  } else if (runId === null) {
    // Global only
    const stmt = db.prepare('SELECT * FROM budget_policies WHERE run_id IS NULL ORDER BY created_at ASC');
    rows = stmt.all();
  } else {
    // Specific run + global
    const stmt = db.prepare(
      'SELECT * FROM budget_policies WHERE run_id = ? OR run_id IS NULL ORDER BY run_id NULLS LAST, created_at ASC'
    );
    rows = stmt.all(runId);
  }
  return rows.map(mapRowToBudgetPolicy);
}

export function getEffectiveBudgetPolicy(db: DatabaseSync, policyType: string, runId?: string | null): BudgetPolicy | null {
  // Priority: most recent per-run (run_id = specified run) > global (run_id IS NULL)
  if (runId) {
    const stmt = db.prepare(
      `SELECT * FROM budget_policies
       WHERE policy_type = ? AND (run_id = ? OR run_id IS NULL)
       ORDER BY CASE WHEN run_id IS NULL THEN 1 ELSE 0 END, created_at DESC, id DESC
       LIMIT 1`
    );
    const row = stmt.get(policyType, runId);
    if (row) return mapRowToBudgetPolicy(row);
  }
  // Fallback: global only
  const stmt = db.prepare(
    'SELECT * FROM budget_policies WHERE policy_type = ? AND run_id IS NULL LIMIT 1'
  );
  const row = stmt.get(policyType);
  return row ? mapRowToBudgetPolicy(row) : null;
}

export function createRiskAssessment(db: DatabaseSync, input: CreateRiskAssessmentInput): RiskAssessment {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO risk_assessments
     (id, run_id, stage_id, assessment_type, risk_level, findings_json, trigger, resolved, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`
  );
  stmt.run(
    input.id, input.runId, input.stageId || null,
    input.assessmentType, input.riskLevel,
    input.findingsJson || null,
    input.trigger || 'auto',
    now,
  );
  return {
    id: input.id, runId: input.runId, stageId: input.stageId || null,
    assessmentType: input.assessmentType as RiskAssessment['assessmentType'],
    riskLevel: input.riskLevel as RiskAssessment['riskLevel'],
    findingsJson: input.findingsJson || null,
    trigger: (input.trigger || 'auto') as RiskAssessment['trigger'],
    resolved: false, resolvedAt: null,
    createdAt: now,
  };
}

export function getRiskAssessment(db: DatabaseSync, id: string): RiskAssessment | null {
  const stmt = db.prepare('SELECT * FROM risk_assessments WHERE id = ?');
  const row = stmt.get(id);
  if (!row) return null;
  return mapRowToRiskAssessment(row);
}

export function resolveRiskAssessment(db: DatabaseSync, id: string, resolvedAt: string): boolean {
  const stmt = db.prepare(
    'UPDATE risk_assessments SET resolved = 1, resolved_at = ? WHERE id = ?'
  );
  stmt.run(resolvedAt, id);
  return true;
}

export function listRiskAssessments(db: DatabaseSync, runId: string): RiskAssessment[] {
  const stmt = db.prepare(
    'SELECT * FROM risk_assessments WHERE run_id = ? ORDER BY created_at ASC'
  );
  const rows = stmt.all(runId);
  return rows.map(mapRowToRiskAssessment);
}

function mapRowToApprovalDecision(row: Record<string, unknown>): ApprovalDecision {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    gate: String(row.gate) as ApprovalDecision['gate'],
    decisionType: String(row.decision_type) as ApprovalDecision['decisionType'],
    scope: String(row.scope) as ApprovalDecision['scope'],
    status: String(row.status) as ApprovalDecision['status'],
    approvedBy: String(row.approved_by) as ApprovalDecision['approvedBy'],
    approvedAt: row.approved_at ? String(row.approved_at) : null,
    expiresAt: row.expires_at ? String(row.expires_at) : null,
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    revokeReason: row.revoke_reason ? String(row.revoke_reason) : null,
    metadata: row.metadata_json ? (parseJsonField(String(row.metadata_json)) || {}) : {},
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapRowToBudgetPolicy(row: Record<string, unknown>): BudgetPolicy {
  return {
    id: String(row.id),
    runId: row.run_id ? String(row.run_id) : null,
    scope: String(row.scope) as BudgetPolicy['scope'],
    policyType: String(row.policy_type) as BudgetPolicy['policyType'],
    tokenLimit: Number(row.token_limit),
    actionOnExceed: String(row.action_on_exceed) as BudgetPolicy['actionOnExceed'],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapRowToRiskAssessment(row: Record<string, unknown>): RiskAssessment {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    stageId: row.stage_id ? String(row.stage_id) : null,
    assessmentType: String(row.assessment_type) as RiskAssessment['assessmentType'],
    riskLevel: String(row.risk_level) as RiskAssessment['riskLevel'],
    findingsJson: row.findings_json ? String(row.findings_json) : null,
    trigger: String(row.trigger) as RiskAssessment['trigger'],
    resolved: row.resolved === 1 || row.resolved === true,
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    createdAt: String(row.created_at),
  };
}

function parseJsonField(value: string): Record<string, unknown> | null {
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return null;
  }
}
