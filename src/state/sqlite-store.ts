import { existsSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import type {
  StateStore, StateQueryStore, CreateRunInput, RunRecord, CreateTaskInput, TaskRecord,
  CreateResourceSampleInput, CreateDispatchDecisionInput,
  CreateApprovalDecisionInput, CreateTokenLedgerEntryInput,
  CreateBudgetPolicyInput, CreateRiskAssessmentInput, TokenUsageSummary,
  ReviewRetryInput, RunConvergenceFailureInput, CreateAttemptProvenanceInput,
  AtomicApplyInput, AtomicApplyResult, AcquirePathLocksInput, AcquirePathLocksResult,
  ClaimActualPathsInput, ClaimActualPathsResult, CreateCostReservationInput,
  CostReservationResult, FinalizeCostReservationInput, WriteOffCostReservationInput,
} from './state-store.js';
import type { PrivacyService } from '../privacy/privacy-service.js';
import type {
  StageRecord, CreateStageInput,
  AttemptRecord, CreateAttemptInput,
  PathLockRecord, CreatePathLockInput,
  ReviewRecord, CreateReviewInput,
  IntegrationBatchRecord, CreateIntegrationBatchInput,
  EventRecord, CreateEventInput,
  ActualPathClaimRecord, AttemptProvenanceRecord,
} from '../types/m2-types.js';
import type { ResourceSampleRecord, DispatchDecisionRecord } from '../types/m3-types.js';
import type {
  ApprovalDecision, TokenLedgerEntry, BudgetPolicy, RiskAssessment, CostReservation,
} from '../types/m4-types.js';
import type {
  ReconciliationReportRecord,
  ReconciliationFindingRecord,
  CreateReconciliationReportInput,
  CreateReconciliationFindingInput,
} from '../types/m5-types.js';
import {
  assertTransitionRun,
  assertTransitionStage,
  assertTransitionTask,
  assertTransitionAttempt,
  TERMINAL_RUN_STATUSES,
  TERMINAL_STAGE_STATUSES,
  TERMINAL_TASK_STATUSES,
  TERMINAL_ATTEMPT_STATUSES,
  type RunStatus,
  type StageStatus,
  type TaskStatus,
  type AttemptStatus,
} from '../core/state-machine.js';
import type {
  PauseRecord,
  CreateStagePauseInput,
  ResolveStagePauseInput,
} from '../types/pause-types.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { SqliteConfig } from './sqlite-config.js';
import { loadMigrationFiles, SqliteMigrationRunner, type MigrationPlan } from './sqlite-migration-runner.js';
import { updateStatus, withImmediateUpdate } from './sqlite-transitions.js';
import { evaluateG1Approvals } from '../core/decision-gate.js';
import {
  mapRowToRunRecord, mapRowToStageRecord, mapRowToAttemptRecord, mapRowToReviewRecord,
  mapRowToIntegrationBatchRecord, mapRowToEventRecord, mapRowToTaskRecord,
} from './sqlite-rows.js';
import * as pauses from './sqlite-pauses.js';
import * as locks from './sqlite-locks.js';
import * as resources from './sqlite-resources.js';
import * as governance from './sqlite-governance.js';
import * as ledger from './sqlite-ledger.js';
import * as costs from './sqlite-costs.js';
import * as reconciliation from './sqlite-reconciliation.js';

// Use createRequire to load node:sqlite (avoids bundler resolution issues)
let DatabaseSyncCtor: typeof DatabaseSync | undefined;
function getDatabaseSync(): typeof DatabaseSync {
  if (!DatabaseSyncCtor) {
    const require = createRequire(import.meta.url);
    DatabaseSyncCtor = (require('node:sqlite') as typeof import('node:sqlite')).DatabaseSync;
  }
  return DatabaseSyncCtor;
}

/**
 * SQLite implementation of StateStore using Node.js built-in `node:sqlite`.
 */
export class SqliteStateStore implements StateStore {
  private constructor(
    private readonly dbPath: string,
    private readonly db: DatabaseSync,
    private readonly privacyService: PrivacyService | null = null,
  ) {}

  /**
   * Static factory method: create and initialize a SqliteStateStore.
   */
  static create(
    dbPath: string,
    privacyService?: PrivacyService | null,
    options: { busyTimeoutMs?: number } = {},
  ): SqliteStateStore {
    mkdirSync(dirname(dbPath), { recursive: true });
    const DatabaseSync = getDatabaseSync();
    const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
    const db = new DatabaseSync(dbPath, { timeout: busyTimeoutMs });
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA foreign_keys=ON');
    db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyTimeoutMs))}`);
    return new SqliteStateStore(dbPath, db, privacyService);
  }

  static openReadonly(dbPath: string, options: { busyTimeoutMs?: number } = {}): StateQueryStore {
    return new SqliteStateStore(dbPath, this.openReadonlyDatabase(dbPath, options));
  }

  /** Inspect migration history without creating a database, its parent directory or a tracking table. */
  static inspectMigrations(config: SqliteConfig): MigrationPlan {
    if (!existsSync(config.path)) return { applied: [], pending: loadMigrationFiles() };
    const db = this.openReadonlyDatabase(config.path);
    try {
      return new SqliteMigrationRunner(config, db).getPlan();
    } finally {
      db.close();
    }
  }

  private static openReadonlyDatabase(dbPath: string, options: { busyTimeoutMs?: number } = {}): DatabaseSync {
    const DatabaseSync = getDatabaseSync();
    const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
    const walExists = existsSync(`${dbPath}-wal`);
    const shmExists = existsSync(`${dbPath}-shm`);
    if (walExists !== shmExists) {
      throw new Error('SQLite WAL sidecar set is incomplete; read-only open refused');
    }
    const readPath = walExists
      ? dbPath
      : (() => {
          const url = pathToFileURL(dbPath);
          url.searchParams.set('immutable', '1');
          return url;
        })();
    const db = new DatabaseSync(readPath, { readOnly: true, timeout: busyTimeoutMs });
    try {
      db.exec('PRAGMA query_only=ON');
      db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyTimeoutMs))}`);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /**
   * Get the raw DatabaseSync instance (for migration runner access).
   */
  getDatabase(): any {
    return this.db;
  }

  /**
   * Get the database file path.
   */
  getPath(): string {
    return this.dbPath;
  }

  /**
   * Close the database connection.
   */
  async close(): Promise<void> {
    this.db.close();
  }

  /**
   * Create a new run record.
   */
  async createRun(input: CreateRunInput): Promise<RunRecord> {
    const runColumns = this.db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
    const hasSnapshotColumn = runColumns.some((column) => column.name === 'execution_config_snapshot');
    let stmt = hasSnapshotColumn
      ? this.db.prepare(`
        INSERT INTO runs (id, project_id, project_root, request_text, status, codex_thread_id, execution_config_snapshot, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      : this.db.prepare(`
        INSERT INTO runs (id, project_id, project_root, request_text, status, codex_thread_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
    const now = new Date().toISOString();
    // ── Privacy: prepare request text for encrypted storage ──
    let storedRequestText: string = input.requestText;
    let encryptedRequestText: string | null = null;
    if (this.privacyService) {
      const prepared = this.privacyService.prepareForPersistence(input.requestText, 'request_text');
      // request_text is NOT NULL, so store a marker if plaintext is null
      storedRequestText = prepared.plaintext ?? (prepared.status === 'encrypted' ? '[ENCRYPTED]' : '[UNAVAILABLE]');
      encryptedRequestText = prepared.encrypted;
    }
    // Check if encrypted_request_text column exists
    const hasEncryptedRequestCol = runColumns.some((column) => column.name === 'encrypted_request_text');
    if (hasSnapshotColumn && hasEncryptedRequestCol) {
      stmt = this.db.prepare(`
        INSERT INTO runs (id, project_id, project_root, request_text, encrypted_request_text, status, codex_thread_id, execution_config_snapshot, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(input.id, input.projectId, input.projectRoot, storedRequestText, encryptedRequestText, input.status || 'planning', input.codexThreadId || null, input.executionConfigSnapshot ?? null, now, now);
    } else if (hasEncryptedRequestCol) {
      stmt = this.db.prepare(`
        INSERT INTO runs (id, project_id, project_root, request_text, encrypted_request_text, status, codex_thread_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(input.id, input.projectId, input.projectRoot, storedRequestText, encryptedRequestText, input.status || 'planning', input.codexThreadId || null, now, now);
    } else if (hasSnapshotColumn) {
      stmt.run(input.id, input.projectId, input.projectRoot, storedRequestText, input.status || 'planning', input.codexThreadId || null, input.executionConfigSnapshot ?? null, now, now);
    } else {
      stmt.run(input.id, input.projectId, input.projectRoot, storedRequestText, input.status || 'planning', input.codexThreadId || null, now, now);
    }
    return {
      id: input.id,
      projectId: input.projectId,
      projectRoot: input.projectRoot,
      requestText: storedRequestText ?? '',
      status: input.status || 'planning',
      codexThreadId: input.codexThreadId || null,
      executionConfigSnapshot: input.executionConfigSnapshot ?? null,
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * Get a run by ID.
   */
  async getRun(runId: string): Promise<RunRecord | null> {
    const stmt = this.db.prepare('SELECT * FROM runs WHERE id = ?');
    const row = stmt.get(runId);
    if (!row) return null;
    return mapRowToRunRecord(row);
  }

  async listRecentRuns(): Promise<RunRecord[]> {
    const rows = this.db.prepare('SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT 10').all();
    return rows.map(mapRowToRunRecord);
  }

  async listOpenRunsForProject(projectRoot: string): Promise<RunRecord[]> {
    const rows = this.db.prepare(
      "SELECT * FROM runs WHERE project_root = ? AND status NOT IN ('completed', 'failed', 'canceled') ORDER BY created_at DESC, id DESC"
    ).all(projectRoot);
    return rows.map(mapRowToRunRecord);
  }

  /** Claim the published plan once, even if two CLI processes race to run it. */
  startApprovedRun(runId: string, stageId: string): boolean {
    return withImmediateUpdate(this.db, () => {
      if (!evaluateG1Approvals(governance.listApprovalDecisions(this.db, runId)).approvable) return false;
      const now = new Date().toISOString();
      const run = this.db.prepare(`
        UPDATE runs SET status = 'running', updated_at = ?
        WHERE id = ? AND status = 'planning'
          AND EXISTS (SELECT 1 FROM events WHERE run_id = runs.id AND event_type = 'plan_created')
          AND EXISTS (SELECT 1 FROM tasks WHERE run_id = runs.id)
          AND NOT EXISTS (SELECT 1 FROM runs AS other WHERE other.project_root = runs.project_root
            AND other.status NOT IN ('planning', 'completed', 'failed', 'canceled'))
      `).run(now, runId);
      if (Number(run.changes) !== 1) return false;
      const stage = this.db.prepare(`
        UPDATE stages SET status = 'ready', updated_at = ?
        WHERE id = ? AND run_id = ? AND status = 'pending'
          AND stage_number = (SELECT MIN(stage_number) FROM stages WHERE run_id = ?)
      `).run(now, stageId, runId, runId);
      if (Number(stage.changes) !== 1) return false;
      this.insertEvent({
        id: runId + '-ev-approved', runId, stageId,
        eventType: 'run_approved', eventData: { approvedAt: now, stageId },
      });
      return true;
    });
  }

  /**
   * Update run status with terminal state protection.
   */
  async updateRunStatus(runId: string, status: RunStatus, updatedAt: string): Promise<boolean> {
    return updateStatus(this.db, 'runs', runId, status, updatedAt,
      TERMINAL_RUN_STATUSES, (current, next) => {
        assertTransitionRun(current, next);
        if (next !== 'completed') return;
        const unfinished = this.db.prepare(
          "SELECT id, status FROM stages WHERE run_id = ? AND status NOT IN ('completed', 'canceled') LIMIT 1"
        ).get(runId);
        if (unfinished) {
          throw new Error(`Run ${runId} cannot complete while Stage ${unfinished.id} is ${unfinished.status}`);
        }
      });
  }

  async failRunForConvergenceAtomically(input: RunConvergenceFailureInput): Promise<boolean> {
    return withImmediateUpdate(this.db, () => {
      const row = this.db.prepare('SELECT status FROM runs WHERE id = ?').get(input.runId) as { status?: string } | undefined;
      if (!row) return false;
      const current = String(row.status) as RunStatus;
      if (current === 'canceled') return false;
      if (current === 'failed') return true;
      if (current !== 'completed') {
        assertTransitionRun(current, 'failed');
      }
      const result = this.db.prepare(
        "UPDATE runs SET status = 'failed', finished_at = ?, updated_at = ? WHERE id = ? AND status = ?"
      ).run(input.failedAt, input.failedAt, input.runId, current);
      if (Number(result.changes) !== 1) return false;
      this.db.prepare(`INSERT INTO events
        (id, run_id, stage_id, task_id, attempt_id, event_type, event_data_json, created_at)
        VALUES (?, ?, NULL, NULL, NULL, 'run_convergence_failed', ?, ?)`)
        .run(`${input.runId}-ev-convergence-fail-${randomUUID()}`, input.runId,
          JSON.stringify({ reason: input.reason, previousStatus: current, terminalOverride: current === 'completed' }), input.failedAt);
      return true;
    });
  }

  /**
   * Create a new task record.
   */
  async createTask(input: CreateTaskInput): Promise<TaskRecord> {
    const stmt = this.db.prepare(`
      INSERT INTO tasks (id, run_id, title, status, spec_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const now = new Date().toISOString();
    stmt.run(
      input.id,
      input.runId,
      input.title,
      input.status,
      input.specJson ? JSON.stringify(input.specJson) : null,
      now,
      now,
    );
    return {
      id: input.id,
      runId: input.runId,
      title: input.title,
      status: input.status,
      specJson: input.specJson || null,
      branchName: null,
      worktreePath: null,
      workerId: null,
      commitHash: null,
      retryCount: 0,
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * Get a task by ID.
   */
  async getTask(taskId: string): Promise<TaskRecord | null> {
    const stmt = this.db.prepare('SELECT * FROM tasks WHERE id = ?');
    const row = stmt.get(taskId);
    if (!row) return null;
    return mapRowToTaskRecord(row);
  }

  /**
   * List all tasks for a given run.
   */
  async listTasks(runId: string): Promise<TaskRecord[]> {
    const stmt = this.db.prepare('SELECT * FROM tasks WHERE run_id = ? ORDER BY created_at ASC');
    const rows = stmt.all(runId);
    return rows.map(mapRowToTaskRecord);
  }

  /**
   * Get a run by project ID (active runs only).
   */
  async getActiveRunByProject(projectRoot: string): Promise<RunRecord | null> {
    const stmt = this.db.prepare(
      "SELECT * FROM runs WHERE project_root = ? AND status NOT IN ('completed', 'failed', 'canceled') ORDER BY created_at DESC LIMIT 1"
    );
    const row = stmt.get(projectRoot);
    if (!row) return null;
    return mapRowToRunRecord(row);
  }

  async updateRunFinishedAt(runId: string, finishedAt: string): Promise<boolean> {
    const existing = await this.getRun(runId);
    if (!existing) return false;
    const stmt = this.db.prepare('UPDATE runs SET finished_at = ?, updated_at = ? WHERE id = ?');
    stmt.run(finishedAt, finishedAt, runId);
    return true;
  }

  async updateTaskStatus(taskId: string, status: TaskStatus, updatedAt: string): Promise<boolean> {
    return updateStatus(this.db, 'tasks', taskId, status, updatedAt,
      TERMINAL_TASK_STATUSES, assertTransitionTask);
  }

  async updateTaskRetryCount(taskId: string, retryCount: number, updatedAt: string): Promise<boolean> {
    const stmt = this.db.prepare('UPDATE tasks SET retry_count = ?, updated_at = ? WHERE id = ?');
    stmt.run(retryCount, updatedAt, taskId);
    return true;
  }

  async listTasksByStage(stageId: string): Promise<TaskRecord[]> {
    const attemptStmt = this.db.prepare(
      'SELECT DISTINCT task_id FROM task_attempts WHERE stage_id = ?'
    );
    const attemptRows = attemptStmt.all(stageId);
    const taskIds = attemptRows.map((r) => String(r.task_id));
    if (taskIds.length === 0) return [];
    const placeholders = taskIds.map(() => '?').join(',');
    const tasksStmt = this.db.prepare(
      'SELECT * FROM tasks WHERE id IN (' + placeholders + ') ORDER BY created_at ASC'
    );
    const rows = tasksStmt.all(...taskIds);
    return rows.map(mapRowToTaskRecord);
  }

  // Stage operations

  async createStage(input: CreateStageInput): Promise<StageRecord> {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      'INSERT INTO stages (id, run_id, stage_number, title, status, base_commit, integration_branch, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    stmt.run(
      input.id, input.runId, input.stageNumber, input.title,
      input.status || 'pending', input.baseCommit || null, input.integrationBranch || null,
      now, now,
    );
    return {
      id: input.id, runId: input.runId, stageNumber: input.stageNumber,
      title: input.title, status: input.status || 'pending',
      baseCommit: input.baseCommit || null, integrationBranch: input.integrationBranch || null,
      createdAt: now, updatedAt: now, startedAt: null, finishedAt: null,
    };
  }

  async getStage(stageId: string): Promise<StageRecord | null> {
    const stmt = this.db.prepare('SELECT * FROM stages WHERE id = ?');
    const row = stmt.get(stageId);
    if (!row) return null;
    return mapRowToStageRecord(row);
  }

  async updateStageStatus(stageId: string, status: StageStatus, updatedAt: string): Promise<boolean> {
    return updateStatus(this.db, 'stages', stageId, status, updatedAt,
      TERMINAL_STAGE_STATUSES, (current, next) => {
        if (current === 'paused' && next === 'ready') {
          throw new Error('Paused Stage can only leave paused through resolveStagePause');
        }
        assertTransitionStage(current, next);
      });
  }

  async updateStageBaseCommit(stageId: string, commit: string): Promise<boolean> {
    const now = new Date().toISOString();
    const stmt = this.db.prepare('UPDATE stages SET base_commit = ?, updated_at = ? WHERE id = ?');
    stmt.run(commit, now, stageId);
    return true;
  }

  async updateStageIntegrationBranch(stageId: string, branch: string): Promise<boolean> {
    const now = new Date().toISOString();
    const stmt = this.db.prepare('UPDATE stages SET integration_branch = ?, updated_at = ? WHERE id = ?');
    stmt.run(branch, now, stageId);
    return true;
  }

  async listStages(runId: string): Promise<StageRecord[]> {
    const stmt = this.db.prepare('SELECT * FROM stages WHERE run_id = ? ORDER BY stage_number ASC');
    const rows = stmt.all(runId);
    return rows.map(mapRowToStageRecord);
  }

  async createStagePause(input: CreateStagePauseInput): Promise<PauseRecord> {
    const stage = await this.getStage(input.stageId);
    pauses.createStagePause(this.db, stage, input);
    const record = await this.getPauseRecord(input.id);
    if (!record) throw new Error(`PauseRecord ${input.id} was not persisted`);
    return record;
  }

  async getPauseRecord(pauseId: string): Promise<PauseRecord | null> {
    return pauses.getPauseRecord(this.db, pauseId);
  }

  async getActivePauseForStage(stageId: string): Promise<PauseRecord | null> {
    return pauses.getActivePauseForStage(this.db, stageId);
  }

  async getLatestResolvedPauseForAttempt(attemptId: string): Promise<PauseRecord | null> {
    const rows = this.db.prepare(
      `SELECT * FROM events
       WHERE attempt_id = ? AND event_type = 'stage_paused'
       ORDER BY created_at DESC, id DESC`
    ).all(attemptId);

    for (const row of rows) {
      let eventData: Record<string, unknown> | null = null;
      try {
        if (row.event_data_json) {
          eventData = JSON.parse(String(row.event_data_json)) as Record<string, unknown>;
        }
      } catch {
        continue;
      }
      const pauseId = eventData?.pauseId;
      if (typeof pauseId !== 'string' || pauseId.trim() === '') continue;
      const pause = await this.getPauseRecord(pauseId);
      if (!pause || pause.category !== 'product_decision' || !pause.resolvedAt) continue;
      if (!(pause.resolutionNote?.trim() ?? '')) continue;
      return pause;
    }
    return null;
  }

  async resolveStagePause(input: ResolveStagePauseInput): Promise<boolean> {
    return pauses.resolveStagePause(this.db, input);
  }

  // Attempt operations

  async createAttempt(input: CreateAttemptInput): Promise<AttemptRecord> {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      'INSERT INTO task_attempts (id, task_id, stage_id, attempt_number, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    stmt.run(input.id, input.taskId, input.stageId, input.attemptNumber, input.status || 'pending', now, now);
    return {
      id: input.id, taskId: input.taskId, stageId: input.stageId,
      attemptNumber: input.attemptNumber, status: input.status || 'pending',
      piPid: null, startedAt: null, stoppedAt: null, worktreePath: null,
      branchName: null, promptHash: null, workerResultJson: null, exitReason: null,
      logPath: null, rawLogPath: null, resultSource: 'pi', adoptedCommit: null,
      adoptionMetadataJson: null, createdAt: now, updatedAt: now,
    };
  }

  async getAttempt(attemptId: string): Promise<AttemptRecord | null> {
    const stmt = this.db.prepare('SELECT * FROM task_attempts WHERE id = ?');
    const row = stmt.get(attemptId);
    if (!row) return null;
    return mapRowToAttemptRecord(row);
  }

  async updateAttemptStatus(attemptId: string, status: AttemptStatus, updatedAt: string): Promise<boolean> {
    return updateStatus(this.db, 'task_attempts', attemptId, status, updatedAt,
      TERMINAL_ATTEMPT_STATUSES, assertTransitionAttempt);
  }

  async retryReviewAtomically(input: ReviewRetryInput): Promise<boolean> {
    return withImmediateUpdate(this.db, () => {
      const attempt = this.db.prepare('SELECT status FROM task_attempts WHERE id = ? AND task_id = ? AND stage_id = ?')
        .get(input.attemptId, input.taskId, input.stageId) as { status?: string } | undefined;
      const task = this.db.prepare('SELECT status, run_id FROM tasks WHERE id = ?')
        .get(input.taskId) as { status?: string; run_id?: string } | undefined;
      if (!attempt || !task || String(task.run_id) !== input.runId) return false;
      if (attempt.status === 'worker_completed' && task.status === 'worker_completed') return true;
      if (attempt.status !== 'reviewing' || task.status !== 'reviewing') return false;
      const attemptUpdate = this.db.prepare(
        "UPDATE task_attempts SET status = 'worker_completed', updated_at = ? WHERE id = ? AND status = 'reviewing'"
      ).run(input.updatedAt, input.attemptId);
      const taskUpdate = this.db.prepare(
        "UPDATE tasks SET status = 'worker_completed', updated_at = ? WHERE id = ? AND status = 'reviewing'"
      ).run(input.updatedAt, input.taskId);
      if (Number(attemptUpdate.changes) !== 1 || Number(taskUpdate.changes) !== 1) return false;
      this.db.prepare(`INSERT INTO events
        (id, run_id, stage_id, task_id, attempt_id, event_type, event_data_json, created_at)
        VALUES (?, ?, ?, ?, ?, 'review_retry_scheduled', ?, ?)`)
        .run(`${input.runId}-ev-review-retry-${randomUUID()}`, input.runId, input.stageId, input.taskId, input.attemptId,
          JSON.stringify({ reason: input.reason, fromStatus: 'reviewing', toStatus: 'worker_completed' }), input.updatedAt);
      return true;
    });
  }

  async updateAttemptResult(attemptId: string, u: Partial<Pick<AttemptRecord, 'piPid' | 'startedAt' | 'stoppedAt' | 'worktreePath' | 'branchName' | 'promptHash' | 'workerResultJson' | 'exitReason' | 'logPath' | 'rawLogPath' | 'resultSource' | 'adoptedCommit' | 'adoptionMetadataJson'>>): Promise<boolean> {
    const existing = await this.getAttempt(attemptId);
    if (!existing) return false;
    const now = new Date().toISOString();
    const sets: string[] = ['updated_at = ?'];
    const values: SQLInputValue[] = [now];
    // Check if encrypted column exists
    const attemptColumns = this.db.prepare('PRAGMA table_info(task_attempts)').all() as Array<{ name: string }>;
    const hasEncryptedCol = attemptColumns.some((column) => column.name === 'encrypted_worker_result_json');
    for (const [key, value] of Object.entries(u)) {
      if (value !== undefined) {
        // ── Privacy: encrypt workerResultJson if applicable ──
        if (key === 'workerResultJson' && this.privacyService && hasEncryptedCol && typeof value === 'string') {
          const prepared = this.privacyService.prepareForPersistence(value as string, 'worker_result');
          const col = 'worker_result_json';
          const plaintext = prepared.plaintext ?? (prepared.status === 'encrypted' ? '[ENCRYPTED]' : null);
          sets.push(col + ' = ?');
          values.push(plaintext);
          sets.push('encrypted_worker_result_json = ?');
          values.push(prepared.encrypted);
        } else {
          // Convert camelCase to snake_case for column names
          const col = key.replace(/([A-Z])/g, (m) => '_' + m.toLowerCase()).toLowerCase();
          sets.push(col + ' = ?');
          values.push(value);
        }
      }
    }
    values.push(attemptId);
    const stmt = this.db.prepare('UPDATE task_attempts SET ' + sets.join(', ') + ' WHERE id = ?');
    stmt.run(...values);
    return true;
  }

  async listAttempts(taskId: string): Promise<AttemptRecord[]> {
    const stmt = this.db.prepare('SELECT * FROM task_attempts WHERE task_id = ? ORDER BY attempt_number ASC');
    const rows = stmt.all(taskId);
    return rows.map(mapRowToAttemptRecord);
  }

  async listAttemptsByStage(stageId: string): Promise<AttemptRecord[]> {
    const stmt = this.db.prepare('SELECT * FROM task_attempts WHERE stage_id = ? ORDER BY created_at ASC');
    const rows = stmt.all(stageId);
    return rows.map(mapRowToAttemptRecord);
  }

  async getLatestAttempt(taskId: string): Promise<AttemptRecord | null> {
    const stmt = this.db.prepare(
      'SELECT * FROM task_attempts WHERE task_id = ? ORDER BY attempt_number DESC LIMIT 1'
    );
    const row = stmt.get(taskId);
    if (!row) return null;
    return mapRowToAttemptRecord(row);
  }

  async recordAttemptProvenance(input: CreateAttemptProvenanceInput): Promise<AttemptProvenanceRecord> {
    const comparable = {
      attemptId: input.attemptId, runId: input.runId, stageId: input.stageId, taskId: input.taskId,
      baseCommit: input.baseCommit, expectedBranch: input.expectedBranch, expectedWorktree: input.expectedWorktree,
      taskPacketHash: input.taskPacketHash, implementationPromptHash: input.implementationPromptHash,
      workerId: input.workerId, sessionId: input.sessionId,
    };
    const now = new Date().toISOString();
    this.db.prepare(`INSERT OR IGNORE INTO attempt_provenance
      (attempt_id, run_id, stage_id, task_id, base_commit, expected_branch, expected_worktree,
       task_packet_hash, implementation_prompt_hash, worker_id, session_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.attemptId, input.runId, input.stageId, input.taskId, input.baseCommit,
        input.expectedBranch, input.expectedWorktree, input.taskPacketHash, input.implementationPromptHash,
        input.workerId, input.sessionId, now);
    const existing = await this.getAttemptProvenance(input.attemptId);
    if (!existing) throw new Error(`attempt provenance insert failed for ${input.attemptId}`);
    const { createdAt: _createdAt, ...persisted } = existing;
    if (JSON.stringify(persisted) !== JSON.stringify(comparable)) {
      throw new Error(`attempt provenance mismatch for immutable attempt ${input.attemptId}`);
    }
    return existing;
  }

  async getAttemptProvenance(attemptId: string): Promise<AttemptProvenanceRecord | null> {
    const row = this.db.prepare('SELECT * FROM attempt_provenance WHERE attempt_id = ?').get(attemptId);
    if (!row) return null;
    return {
      attemptId: String(row.attempt_id), runId: String(row.run_id), stageId: String(row.stage_id), taskId: String(row.task_id),
      baseCommit: String(row.base_commit), expectedBranch: String(row.expected_branch), expectedWorktree: String(row.expected_worktree),
      taskPacketHash: String(row.task_packet_hash), implementationPromptHash: String(row.implementation_prompt_hash),
      workerId: String(row.worker_id), sessionId: String(row.session_id), createdAt: String(row.created_at),
    };
  }

  // Path lock operations

  async createPathLock(input: CreatePathLockInput): Promise<PathLockRecord> {
    return locks.createPathLock(this.db, input);
  }

  async acquirePathLocksAtomic(input: AcquirePathLocksInput): Promise<AcquirePathLocksResult> {
    return locks.acquirePathLocksAtomic(this.db, input);
  }

  async claimActualPathsAtomic(input: ClaimActualPathsInput): Promise<ClaimActualPathsResult> {
    return locks.claimActualPathsAtomic(this.db, input);
  }

  async listActualPathClaims(stageId: string): Promise<ActualPathClaimRecord[]> {
    return locks.listActualPathClaims(this.db, stageId);
  }

  async releaseActualPathClaimsForStage(stageId: string, releasedAt: string): Promise<number> {
    return locks.releaseActualPathClaimsForStage(this.db, stageId, releasedAt);
  }

  async getPathLock(lockId: string): Promise<PathLockRecord | null> {
    return locks.getPathLock(this.db, lockId);
  }

  async releasePathLock(lockId: string, releasedAt: string): Promise<boolean> {
    return locks.releasePathLock(this.db, lockId, releasedAt);
  }

  async getActiveLocksForRun(runId: string): Promise<PathLockRecord[]> {
    return locks.getActiveLocksForRun(this.db, runId);
  }

  async getConflictingLocks(taskId: string, filePaths: string[], runId: string): Promise<PathLockRecord[]> {
    return locks.getConflictingLocks(this.db, taskId, filePaths, runId);
  }

  // Review operations

  async createReview(input: CreateReviewInput): Promise<ReviewRecord> {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      'INSERT INTO reviews (id, attempt_id, task_id, reviewer_type, status, rework_count, merge_allowed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    stmt.run(input.id, input.attemptId, input.taskId, input.reviewerType, input.status || 'pending', 0, 0, now);
    return {
      id: input.id, attemptId: input.attemptId, taskId: input.taskId,
      reviewerType: input.reviewerType, status: input.status || 'pending',
      reviewJson: null, findingsJson: null, requiredReworkJson: null,
      reworkCount: 0, mergeAllowed: false, startedAt: null, finishedAt: null,
      reviewedThroughCommit: null, finalCommit: null, coverageStatus: 'partial',
      reviewerUnavailable: false, errorCategory: null, exitCode: null,
      durationMs: null, stderrHash: null, createdAt: now,
    };
  }

  async getReview(reviewId: string): Promise<ReviewRecord | null> {
    const stmt = this.db.prepare('SELECT * FROM reviews WHERE id = ?');
    const row = stmt.get(reviewId);
    if (!row) return null;
    return mapRowToReviewRecord(row);
  }

  async updateReviewResult(reviewId: string, u: Partial<Pick<ReviewRecord, 'status' | 'reviewJson' | 'findingsJson' | 'requiredReworkJson' | 'reworkCount' | 'mergeAllowed' | 'startedAt' | 'finishedAt' | 'reviewedThroughCommit' | 'finalCommit' | 'coverageStatus' | 'reviewerUnavailable' | 'errorCategory' | 'exitCode' | 'durationMs' | 'stderrHash'>>): Promise<boolean> {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(u)) {
      if (value !== undefined) {
        const dbKey = key === 'mergeAllowed' ? 'merge_allowed' : key.replace(/([A-Z])/g, '_$1').toLowerCase();
        sets.push(dbKey + ' = ?');
        values.push(value === true ? 1 : value === false ? 0 : value);
      }
    }
    if (sets.length === 0) return false;
    values.push(reviewId);
    const stmt = this.db.prepare('UPDATE reviews SET ' + sets.join(', ') + ' WHERE id = ?');
    stmt.run(...values);
    return true;
  }

  async listReviewsByAttempt(attemptId: string): Promise<ReviewRecord[]> {
    const stmt = this.db.prepare('SELECT * FROM reviews WHERE attempt_id = ? ORDER BY created_at ASC');
    const rows = stmt.all(attemptId);
    return rows.map(mapRowToReviewRecord);
  }

  async listReviewsByTask(taskId: string): Promise<ReviewRecord[]> {
    const stmt = this.db.prepare('SELECT * FROM reviews WHERE task_id = ? ORDER BY created_at ASC');
    const rows = stmt.all(taskId);
    return rows.map(mapRowToReviewRecord);
  }

  // Integration batch operations

  async createIntegrationBatch(input: CreateIntegrationBatchInput): Promise<IntegrationBatchRecord> {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      'INSERT INTO integration_batches (id, stage_id, run_id, status, integration_branch, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    stmt.run(input.id, input.stageId, input.runId, 'pending', input.integrationBranch, now);
    return {
      id: input.id, stageId: input.stageId, runId: input.runId,
      status: 'pending', integrationBranch: input.integrationBranch,
      baseCommit: null, mergeCommitHash: null, targetMergeCommit: null, conflictsJson: null,
      createdAt: now, finishedAt: null, reviewedThroughCommit: null, finalCommit: null,
      reviewCoverageStatus: 'partial', reviewerUnavailable: false, reviewMetadataJson: null,
    };
  }

  async getIntegrationBatch(batchId: string): Promise<IntegrationBatchRecord | null> {
    const stmt = this.db.prepare('SELECT * FROM integration_batches WHERE id = ?');
    const row = stmt.get(batchId);
    if (!row) return null;
    return mapRowToIntegrationBatchRecord(row);
  }

  async updateIntegrationBatch(batchId: string, u: Partial<Pick<IntegrationBatchRecord, 'status' | 'baseCommit' | 'mergeCommitHash' | 'targetMergeCommit' | 'conflictsJson' | 'finishedAt' | 'reviewedThroughCommit' | 'finalCommit' | 'reviewCoverageStatus' | 'reviewerUnavailable' | 'reviewMetadataJson'>>): Promise<boolean> {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(u)) {
      if (value !== undefined) {
        const dbKey = key.replace(/([A-Z])/g, '_$1').toLowerCase();
        sets.push(dbKey + ' = ?');
        values.push(value === true ? 1 : value === false ? 0 : value);
      }
    }
    if (sets.length === 0) return false;
    values.push(batchId);
    const stmt = this.db.prepare('UPDATE integration_batches SET ' + sets.join(', ') + ' WHERE id = ?');
    stmt.run(...values);
    return true;
  }

  async listIntegrationBatches(stageId: string): Promise<IntegrationBatchRecord[]> {
    const stmt = this.db.prepare('SELECT * FROM integration_batches WHERE stage_id = ? ORDER BY created_at ASC');
    const rows = stmt.all(stageId);
    return rows.map(mapRowToIntegrationBatchRecord);
  }

  // Event operations

  async createEvent(input: CreateEventInput): Promise<EventRecord> {
    return this.insertEvent(input);
  }

  private insertEvent(input: CreateEventInput): EventRecord {
    const now = new Date().toISOString();
    // ── Privacy: sanitize event data and set privacy_profile ──
    let eventDataJson: string | null = null;
    let privacyProfile: string | null = null;
    if (input.eventData) {
      if (this.privacyService) {
        const sanitized = this.privacyService.summarizeEvent(input.eventData);
        eventDataJson = JSON.stringify(sanitized);
        privacyProfile = this.privacyService.profile.profile;
      } else {
        eventDataJson = JSON.stringify(input.eventData);
      }
    }
    // Check if privacy_profile column exists
    const eventColumns = this.db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>;
    const hasPrivacyProfileCol = eventColumns.some((column) => column.name === 'privacy_profile');
    if (hasPrivacyProfileCol) {
      const stmt = this.db.prepare(
        'INSERT INTO events (id, run_id, stage_id, task_id, attempt_id, event_type, event_data_json, privacy_profile, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      stmt.run(
        input.id, input.runId, input.stageId || null, input.taskId || null,
        input.attemptId || null, input.eventType,
        eventDataJson, privacyProfile, now,
      );
    } else {
      const stmt = this.db.prepare(
        'INSERT INTO events (id, run_id, stage_id, task_id, attempt_id, event_type, event_data_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      );
      stmt.run(
        input.id, input.runId, input.stageId || null, input.taskId || null,
        input.attemptId || null, input.eventType,
        eventDataJson, now,
      );
    }
    return {
      id: input.id, runId: input.runId, stageId: input.stageId || null,
      taskId: input.taskId || null, attemptId: input.attemptId || null,
      eventType: input.eventType, eventDataJson,
      createdAt: now,
    };
  }

  async listEvents(runId: string, eventType?: string): Promise<EventRecord[]> {
    let rows: Record<string, unknown>[];
    if (eventType) {
      const stmt = this.db.prepare('SELECT * FROM events WHERE run_id = ? AND event_type = ? ORDER BY created_at ASC');
      rows = stmt.all(runId, eventType);
    } else {
      const stmt = this.db.prepare('SELECT * FROM events WHERE run_id = ? ORDER BY created_at ASC');
      rows = stmt.all(runId);
    }
    return rows.map(mapRowToEventRecord);
  }

  // Resource sampling and dispatch

  async insertResourceSample(input: CreateResourceSampleInput): Promise<ResourceSampleRecord> {
    return resources.insertResourceSample(this.db, input);
  }

  async getRecentResourceSamples(limit = 20): Promise<ResourceSampleRecord[]> {
    return resources.getRecentResourceSamples(this.db, limit);
  }

  async cleanupResourceSamples(retentionDays = 7): Promise<number> {
    return resources.cleanupResourceSamples(this.db, retentionDays);
  }

  async insertDispatchDecision(input: CreateDispatchDecisionInput): Promise<DispatchDecisionRecord> {
    return resources.insertDispatchDecision(this.db, input);
  }

  async getRecentDispatchDecisions(limit = 20): Promise<DispatchDecisionRecord[]> {
    return resources.getRecentDispatchDecisions(this.db, limit);
  }

  // Approval decisions

  async createApprovalDecision(input: CreateApprovalDecisionInput): Promise<ApprovalDecision> {
    return governance.createApprovalDecision(this.db, input);
  }

  async getApprovalDecision(id: string): Promise<ApprovalDecision | null> {
    return governance.getApprovalDecision(this.db, id);
  }

  async updateApprovalDecisionStatus(id: string, status: string, updatedAt: string): Promise<boolean> {
    if (!await this.getApprovalDecision(id)) return false;
    return governance.updateApprovalDecisionStatus(this.db, id, status, updatedAt);
  }

  async listApprovalDecisions(runId: string, status?: string): Promise<ApprovalDecision[]> {
    return governance.listApprovalDecisions(this.db, runId, status);
  }

  async getPendingApprovals(runId: string): Promise<ApprovalDecision[]> {
    return governance.getPendingApprovals(this.db, runId);
  }

  // Token ledger and cost reservations

  async insertTokenLedgerEntry(input: CreateTokenLedgerEntryInput): Promise<TokenLedgerEntry> {
    return ledger.insertTokenLedgerEntry(this.db, input);
  }

  async updateTokenLedgerEntry(id: string, updates: Partial<Pick<TokenLedgerEntry, 'status' | 'actualTotal' | 'actualInput' | 'actualOutput' | 'actualCacheHit' | 'model' | 'durationMs'>>): Promise<boolean> {
    if (!await this.getTokenLedgerEntry(id)) return false;
    return ledger.updateTokenLedgerEntry(this.db, id, updates);
  }

  async getTokenLedgerEntry(id: string): Promise<TokenLedgerEntry | null> {
    return ledger.getTokenLedgerEntry(this.db, id);
  }

  async listTokenLedgerEntries(runId: string, callType?: string): Promise<TokenLedgerEntry[]> {
    return ledger.listTokenLedgerEntries(this.db, runId, callType);
  }

  async getTokenUsageSummary(runId: string): Promise<TokenUsageSummary> {
    return ledger.summarizeTokenUsage(await this.listTokenLedgerEntries(runId));
  }

  async reserveCost(input: CreateCostReservationInput): Promise<CostReservationResult> {
    return costs.reserveCost(this.db, input);
  }

  async settleCostReservation(id: string, actualCost: number | null): Promise<boolean> {
    return this.finalizeCostReservation({
      id,
      outcome: actualCost == null ? 'unavailable' : 'confirmed',
      actualCost,
      terminationEvidence: actualCost == null ? 'provider_cost_unavailable' : 'trusted_actual_cost',
    });
  }

  async markCostReservationSpawned(id: string, ownerId: string, spawnedAt: string): Promise<boolean> {
    return costs.markCostReservationSpawned(this.db, id, ownerId, spawnedAt);
  }

  async heartbeatCostReservation(
    id: string,
    ownerId: string,
    heartbeatAt: string,
    leaseExpiresAt: string,
  ): Promise<boolean> {
    return costs.heartbeatCostReservation(this.db, id, ownerId, heartbeatAt, leaseExpiresAt);
  }

  async finalizeCostReservation(
    input: FinalizeCostReservationInput,
  ): Promise<boolean> {
    return costs.finalizeCostReservation(this.db, input);
  }

  /**
   * R2: manual, explicit, auditable write-off of an `unavailable` reservation.
   *
   * Semantics: "money may have been spent, but the user decided it no longer
   * occupies the budget". This is DISTINCT from `released` (which proves no
   * money was spent). Only `status='unavailable'` may be written off;
   * `reserved`/`spawned` are refused so a live call can never be written off.
   * A non-blank decision note is mandatory (fail closed), and the amount,
   * note, time and reservation id are persisted as an auditable event.
   */
  async writeOffCostReservation(input: WriteOffCostReservationInput): Promise<boolean> {
    return costs.writeOffCostReservation(this.db, input);
  }

  async reconcileStaleCostReservations(runId: string, now: string): Promise<number> {
    return costs.reconcileStaleCostReservations(this.db, runId, now, input => this.finalizeCostReservation(input));
  }

  async listCostReservations(runId: string): Promise<CostReservation[]> {
    return costs.listCostReservations(this.db, runId);
  }

  // Persistent guard probe cache, keyed by full Pi CLI version
  async getGuardProbeCache(piVersion: string): Promise<{ outcome: string; failureCategory: string | null; checkedAt: string } | null> {
    try {
      const row = this.db.prepare(
        'SELECT outcome, failure_category, checked_at FROM pi_guard_probe_cache WHERE pi_version = ?'
      ).get(piVersion) as { outcome: string; failure_category: string | null; checked_at: string } | undefined;
      if (!row) return null;
      return { outcome: row.outcome, failureCategory: row.failure_category, checkedAt: row.checked_at };
    } catch (error) {
      if (error instanceof Error && error.message.includes('no such table')) return null;
      throw error;
    }
  }

  async setGuardProbeCache(piVersion: string, outcome: string, failureCategory: string | null, checkedAt: string): Promise<void> {
    try {
      this.db.prepare(`
        INSERT INTO pi_guard_probe_cache (pi_version, outcome, failure_category, checked_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(pi_version) DO UPDATE SET outcome = excluded.outcome, failure_category = excluded.failure_category, checked_at = excluded.checked_at
      `).run(piVersion, outcome, failureCategory, checkedAt);
    } catch (error) {
      if (error instanceof Error && error.message.includes('no such table')) return;
      throw error;
    }
  }

  // Budget policies

  async createBudgetPolicy(input: CreateBudgetPolicyInput): Promise<BudgetPolicy> {
    return governance.createBudgetPolicy(this.db, input);
  }

  async getBudgetPolicy(id: string): Promise<BudgetPolicy | null> {
    return governance.getBudgetPolicy(this.db, id);
  }

  async updateBudgetPolicy(id: string, tokenLimit: number, action: string): Promise<boolean> {
    return governance.updateBudgetPolicy(this.db, id, tokenLimit, action);
  }

  async listBudgetPolicies(runId?: string | null): Promise<BudgetPolicy[]> {
    return governance.listBudgetPolicies(this.db, runId);
  }

  async getEffectiveBudgetPolicy(policyType: string, runId?: string | null): Promise<BudgetPolicy | null> {
    return governance.getEffectiveBudgetPolicy(this.db, policyType, runId);
  }

  // Risk assessments

  async createRiskAssessment(input: CreateRiskAssessmentInput): Promise<RiskAssessment> {
    return governance.createRiskAssessment(this.db, input);
  }

  async getRiskAssessment(id: string): Promise<RiskAssessment | null> {
    return governance.getRiskAssessment(this.db, id);
  }

  async resolveRiskAssessment(id: string, resolvedAt: string): Promise<boolean> {
    return governance.resolveRiskAssessment(this.db, id, resolvedAt);
  }

  async listRiskAssessments(runId: string): Promise<RiskAssessment[]> {
    return governance.listRiskAssessments(this.db, runId);
  }

  // Reconciliation

  async insertReconciliationReport(input: CreateReconciliationReportInput): Promise<ReconciliationReportRecord> {
    return reconciliation.insertReconciliationReport(this.db, input);
  }

  async getLatestReconciliationReport(runId: string): Promise<ReconciliationReportRecord | null> {
    return reconciliation.getLatestReconciliationReport(this.db, runId);
  }

  async insertReconciliationFinding(input: CreateReconciliationFindingInput): Promise<ReconciliationFindingRecord> {
    return reconciliation.insertReconciliationFinding(this.db, input);
  }

  async listReconciliationFindings(reportId: string): Promise<ReconciliationFindingRecord[]> {
    return reconciliation.listReconciliationFindings(this.db, reportId);
  }

  async listReconciliationReports(runId: string): Promise<ReconciliationReportRecord[]> {
    return reconciliation.listReconciliationReports(this.db, runId);
  }

  async listNonTerminalRuns(): Promise<RunRecord[]> {
    const stmt = this.db.prepare(
      "SELECT * FROM runs WHERE status NOT IN ('completed', 'failed', 'canceled') ORDER BY created_at ASC"
    );
    const rows = stmt.all();
    return rows.map(mapRowToRunRecord);
  }

  async applyReconciliationAtomically(input: AtomicApplyInput): Promise<AtomicApplyResult> {
    return reconciliation.applyReconciliationAtomically(this.db, input);
  }
}
