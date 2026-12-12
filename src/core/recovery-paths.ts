import { createHash } from 'node:crypto';

// SQLite lock creation and recovery share the same case-insensitive identity.
export function normalizeLockPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.').join('/').toLowerCase();
}

export function lockId(runId: string, taskId: string, filePath: string): string {
  return runId + '-lk-' + taskId + '-' + createHash('sha256').update(normalizeLockPath(filePath)).digest('hex');
}

// The adoption proof preserves Git path case, unlike a lock identity.
export function canonicalPathList(paths: string[]): string[] {
  return [...new Set(paths.map((value) => value.replace(/\\/g, '/').replace(/^\.\//, '')))].sort();
}

export function hashPathList(paths: string[]): string {
  return createHash('sha256').update(canonicalPathList(paths).join('\n')).digest('hex');
}
