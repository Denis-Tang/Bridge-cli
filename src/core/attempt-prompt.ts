import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { buildPiWorkerMinimalPrompt, buildPiWorkerPrompt, buildPiWorkerRetryPrompt } from '../adapters/pi-worker-prompt.js';
import { buildMinimalTaskPacket, buildRetryPacket, DEFAULT_TASK_PACKET_CONFIG } from '../adapters/task-packet-builder.js';
import type { StateStore } from '../state/state-store.js';
import type { AttemptRecord, StructuredTaskSpec } from '../types/m2-types.js';
import { isTokenEfficientMode, type ExecutionModeConfig } from './execution-mode.js';
import type { SchedulerConfig } from './stage-scheduler.js';

interface AttemptPromptInput {
  store: StateStore;
  config: Pick<SchedulerConfig, 'taskPacketMaxContextFiles' | 'taskPacketMaxContextChars'>;
  mode: ExecutionModeConfig['mode'];
  nextEventId: (runId: string, prefix: string) => string;
  spec: StructuredTaskSpec;
  worktreePath: string;
  previousAttempt: AttemptRecord | null;
  diffBaseCommit: string;
  runId: string;
  stageId: string;
  attemptId: string;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function readBoundedContextFiles(files: string[], worktreePath: string): Map<string, string> {
  const contents = new Map<string, string>();
  for (const contextFile of files) {
    const normalized = contextFile.replace(/\\/g, '/');
    const segments = normalized.toLowerCase().split('/');
    const sensitive = segments.some((segment) =>
      segment === '.env' || segment.startsWith('.env.') || segment.endsWith('.pem') || segment.endsWith('.key')
      || segment.includes('secret') || segment.includes('credential') || segment.includes('token'),
    );
    if (!normalized || isAbsolute(contextFile) || segments.includes('..') || sensitive) continue;
    const filePath = resolve(worktreePath, contextFile);
    const rel = relative(worktreePath, filePath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    try {
      if (statSync(filePath).size > 1_048_576) continue;
      contents.set(contextFile, readFileSync(filePath, 'utf8'));
    } catch {
      // Pi can request clarification for missing or unreadable context.
    }
  }
  return contents;
}

function parseStringArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function readRetryDiff(worktreePath: string, base: string): string {
  try {
    const diff = execFileSync('git', ['diff', `${base}..HEAD`, '--'], {
      cwd: worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return diff.length > 12_000 ? diff.slice(0, 12_000) + '\n... [diff truncated by brainctl]' : diff;
  } catch {
    return '(无法读取上次累计 diff；请先检查当前 worktree)';
  }
}

export async function buildImplementationPrompt({
  store, config, mode, nextEventId, spec, worktreePath, previousAttempt, diffBaseCommit, runId, stageId, attemptId,
}: AttemptPromptInput): Promise<{ prompt: string; taskPacketHash: string }> {
  if (!isTokenEfficientMode(mode)) {
    return { prompt: buildPiWorkerPrompt({ taskSpec: spec }), taskPacketHash: sha256(canonicalJson(spec)) };
  }

  const event = { runId, stageId, taskId: spec.taskId, attemptId };
  if (previousAttempt && ['failed', 'rework_required'].includes(previousAttempt.status)) {
    const latestReview = (await store.listReviewsByAttempt(previousAttempt.id)).at(-1);
    const requiredRework = parseStringArray(latestReview?.requiredReworkJson);
    const findings = [...parseStringArray(latestReview?.findingsJson), ...requiredRework]
      .slice(0, 12).map((finding) => finding.slice(0, 600));
    const diffDelta = readRetryDiff(worktreePath, diffBaseCommit);
    const resolvedPause = await store.getLatestResolvedPauseForAttempt?.(previousAttempt.id);
    const note = resolvedPause?.resolutionNote?.trim().slice(0, 800);
    const goal = requiredRework.length ? requiredRework.join('; ') : `修复上次失败并完成目标: ${spec.goal}`;
    const packet = buildRetryPacket(
      previousAttempt,
      (previousAttempt.exitReason || '上次 attempt 未通过').slice(0, 1_200),
      findings,
      diffDelta,
      note ? `${goal}\n\n【已批准的产品决策说明】${note}` : goal,
      spec,
    );
    const prompt = buildPiWorkerRetryPrompt(packet);
    await store.createEvent({
      ...event, id: nextEventId(runId, 'ev-retry-packet'), eventType: 'retry_packet_built',
      eventData: { previousAttemptId: previousAttempt.id, findingsCount: findings.length, diffChars: diffDelta.length, promptChars: prompt.length },
    });
    return { prompt, taskPacketHash: sha256(canonicalJson(packet)) };
  }

  const maxContextFiles = config.taskPacketMaxContextFiles ?? DEFAULT_TASK_PACKET_CONFIG.maxContextFiles;
  const files = (spec.contextFiles ?? []).slice(0, maxContextFiles);
  const { packet, overflow } = buildMinimalTaskPacket(spec, readBoundedContextFiles(files, worktreePath), {
    maxContextFiles,
    maxContextFileChars: config.taskPacketMaxContextChars ?? DEFAULT_TASK_PACKET_CONFIG.maxContextFileChars,
    allowContextExpansion: false,
  });
  const prompt = buildPiWorkerMinimalPrompt(packet);
  await store.createEvent({
    ...event, id: nextEventId(runId, 'ev-minimal-packet'), eventType: 'minimal_task_packet_built',
    eventData: { contextFiles: packet.contextFilesSummary.length, overflowCount: overflow.length, promptChars: prompt.length },
  });
  return { prompt, taskPacketHash: sha256(canonicalJson(packet)) };
}
