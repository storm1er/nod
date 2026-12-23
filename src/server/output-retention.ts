import { constants, type Dirent } from 'node:fs';
import { lstat, open, readdir, readFile, realpath, unlink } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { ToolOutputRetentionDays } from '../shared/account.ts';

const legacyOutputPattern = /\.nod\/outputs\/([0-9a-f]{64})(?=[.-])/g;
const serializedConversationStart =
  /(?:^|\n\n)\[(?:User|Assistant|Assistant tool calls|Tool result)\]: /;
const maxRecoveryFileBytes = 16 * 1024 * 1024;
const readChunkBytes = 64 * 1024;

export function toolOutputRetentionMs(days: ToolOutputRetentionDays): number {
  return days === 0 ? 0 : days * 86_400_000;
}

function collectLegacyHashes(text: string, into: Set<string>, added?: string[]) {
  if (!text.includes('.nod/outputs/')) return;
  legacyOutputPattern.lastIndex = 0;
  for (let match = legacyOutputPattern.exec(text); match; match = legacyOutputPattern.exec(text)) {
    const hash = match[1]!;
    if (!into.has(hash)) {
      into.add(hash);
      added?.push(hash);
    }
  }
}

function collectTextContentHashes(content: unknown, into: Set<string>) {
  if (typeof content === 'string') {
    collectLegacyHashes(content, into);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const part of content) {
    if (
      part &&
      typeof part === 'object' &&
      (part as { type?: unknown }).type === 'text' &&
      typeof (part as { text?: unknown }).text === 'string'
    )
      collectLegacyHashes((part as { text: string }).text, into);
  }
}

function recoverySummaryPrefix(text: string): string {
  const match = serializedConversationStart.exec(text);
  return match ? text.slice(0, match.index) : text;
}

async function readSafeTextFile(path: string): Promise<string> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maxRecoveryFileBytes) return '';
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.allocUnsafe(Math.min(readChunkBytes, info.size));
    while (total < maxRecoveryFileBytes) {
      const limit = Math.min(buffer.length, maxRecoveryFileBytes - total);
      const { bytesRead } = await handle.read(buffer, 0, limit, null);
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
      total += bytesRead;
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => {});
  }
}

function parseSessionRows(text: string): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') rows.push(parsed as Record<string, unknown>);
    } catch {}
  }
  return rows;
}

const absent =
  <T>(fallback: T) =>
  (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  };

export async function protectedLegacyRecoveryOutputs(sessionRoot: string): Promise<Set<string>> {
  const keep = new Set<string>();
  const directories = await readdir(sessionRoot, { withFileTypes: true }).catch(absent([]));
  for (const entry of directories) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const directory = join(sessionRoot, entry.name);
    const files = await readdir(directory, { withFileTypes: true }).catch(absent([]));
    let latest: { path: string; mtimeMs: number } | undefined;
    for (const file of files) {
      if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith('.jsonl')) continue;
      const path = join(directory, file.name);
      const info = await lstat(path).catch(absent(undefined));
      if (!info || info.isSymbolicLink() || !info.isFile()) continue;
      if (!latest || info.mtimeMs > latest.mtimeMs) latest = { path, mtimeMs: info.mtimeMs };
    }
    if (!latest) continue;
    const text = await readFile(latest.path, 'utf8').catch(absent(''));
    if (!text.includes('.nod/outputs/')) continue;
    const rows = parseSessionRows(text);
    const roles = new Map<string, string>();
    for (const row of rows) {
      if (typeof row.id !== 'string') continue;
      if (row.type === 'message') {
        const message = row.message as { role?: unknown } | undefined;
        if (typeof message?.role === 'string') roles.set(row.id, message.role);
      } else if (row.type === 'custom_message') {
        roles.set(row.id, 'custom');
      } else if (row.type === 'compaction') {
        roles.set(row.id, 'compaction');
      }
    }
    for (const row of rows) {
      if (row.type === 'compaction') {
        if (typeof row.summary === 'string') collectLegacyHashes(row.summary, keep);
      } else if (row.type === 'message') {
        const message = row.message as { role?: unknown; content?: unknown } | undefined;
        if (message?.role === 'assistant') collectTextContentHashes(message.content, keep);
        else if (message?.role !== 'toolResult') collectLegacyHashes(JSON.stringify(message), keep);
      } else if (row.type === 'custom_message') {
        collectLegacyHashes(JSON.stringify(row), keep);
      } else if (row.type === 'context_edit') {
        const targetId = typeof row.targetId === 'string' ? row.targetId : undefined;
        const role = targetId ? roles.get(targetId) : undefined;
        if (role === 'assistant') collectTextContentHashes(row.content, keep);
        else if (role !== 'toolResult') collectLegacyHashes(JSON.stringify(row), keep);
      }
    }
  }
  return keep;
}

function outputFileStem(name: string): string | undefined {
  const match = /^([0-9a-f]{64})(?:[.-]|$)/.exec(name);
  return match?.[1];
}

async function resolveSafeDirectory(
  root: string,
  realRoot: string,
  segments: string[],
): Promise<string | undefined> {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    const info = await lstat(current).catch(() => undefined);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return undefined;
  }
  const real = await realpath(current).catch(() => undefined);
  if (!real || !real.startsWith(realRoot + sep)) return undefined;
  return real;
}

async function expandProtectedOutputs(
  root: string,
  realRoot: string,
  baseSegments: string[],
  outputsDirectory: string,
  entries: Dirent[],
  initialKeep?: ReadonlySet<string>,
): Promise<Set<string>> {
  const protectedStems = new Set(initialKeep);
  const recoveryDirectory = await resolveSafeDirectory(root, realRoot, [
    ...baseSegments,
    '.nod',
    'recovery',
  ]);
  if (recoveryDirectory) {
    const recoveryEntries = await readdir(recoveryDirectory, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of recoveryEntries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const text = await readSafeTextFile(join(recoveryDirectory, entry.name));
      collectLegacyHashes(recoverySummaryPrefix(text), protectedStems);
    }
  }
  if (!protectedStems.size) return protectedStems;
  const filesByStem = new Map<string, string[]>();
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const stem = outputFileStem(entry.name);
    if (!stem) continue;
    const list = filesByStem.get(stem);
    if (list) list.push(entry.name);
    else filesByStem.set(stem, [entry.name]);
  }
  const scanned = new Set<string>();
  const queue = [...protectedStems];
  while (queue.length > 0) {
    const stem = queue.pop()!;
    if (scanned.has(stem)) continue;
    scanned.add(stem);
    const names = filesByStem.get(stem);
    if (!names) continue;
    for (const name of names) {
      const text = await readSafeTextFile(join(outputsDirectory, name));
      collectLegacyHashes(recoverySummaryPrefix(text), protectedStems, queue);
    }
  }
  return protectedStems;
}

async function pruneOutputsDirectory(
  root: string,
  realRoot: string,
  baseSegments: string[],
  maxAgeMs: number,
  now: number,
  keep?: ReadonlySet<string>,
): Promise<number> {
  const directory = await resolveSafeDirectory(root, realRoot, [
    ...baseSegments,
    '.nod',
    'outputs',
  ]);
  if (!directory) return 0;
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const protectedStems = await expandProtectedOutputs(
    root,
    realRoot,
    baseSegments,
    directory,
    entries,
    keep,
  );
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (protectedStems.size) {
      const stem = outputFileStem(entry.name);
      if (stem && protectedStems.has(stem)) continue;
    }
    const file = join(directory, entry.name);
    const fileInfo = await lstat(file).catch(() => undefined);
    if (!fileInfo || fileInfo.isSymbolicLink() || !fileInfo.isFile()) continue;
    if (now - fileInfo.mtimeMs < maxAgeMs) continue;
    await unlink(file)
      .then(() => {
        removed += 1;
      })
      .catch(() => {});
  }
  return removed;
}

async function listSubdirectories(
  root: string,
  realRoot: string,
  segments: string[],
): Promise<string[]> {
  const directory = await resolveSafeDirectory(root, realRoot, segments);
  if (!directory) return [];
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name);
}

async function pruneWorkspaceOutputs(
  root: string,
  realRoot: string,
  baseSegments: string[],
  maxAgeMs: number,
  now: number,
  keep?: ReadonlySet<string>,
): Promise<number> {
  let removed = await pruneOutputsDirectory(root, realRoot, baseSegments, maxAgeMs, now, keep);
  const runs = await listSubdirectories(root, realRoot, [...baseSegments, '.nod', 'runs']);
  for (const run of runs)
    removed += await pruneOutputsDirectory(
      root,
      realRoot,
      [...baseSegments, '.nod', 'runs', run],
      maxAgeMs,
      now,
      keep,
    );
  return removed;
}

export async function pruneToolOutputs(
  workspaceRoot: string,
  maxAgeMs: number,
  now = Date.now(),
  keep?: ReadonlySet<string>,
): Promise<number> {
  if (maxAgeMs <= 0) return 0;
  const realRoot = await realpath(workspaceRoot).catch(absent(undefined));
  if (!realRoot) return 0;
  const threads = await readdir(realRoot, { withFileTypes: true }).catch(absent([]));
  let removed = 0;
  for (const thread of threads) {
    if (!thread.isDirectory() || thread.isSymbolicLink()) continue;
    removed += await pruneWorkspaceOutputs(realRoot, realRoot, [thread.name], maxAgeMs, now, keep);
    for (const group of ['tasks', 'bots'] as const) {
      const children = await listSubdirectories(realRoot, realRoot, [thread.name, group]);
      for (const child of children) {
        removed += await pruneWorkspaceOutputs(
          realRoot,
          realRoot,
          [thread.name, group, child],
          maxAgeMs,
          now,
          keep,
        );
        if (group === 'bots') {
          const botTasks = await listSubdirectories(realRoot, realRoot, [
            thread.name,
            'bots',
            child,
            'tasks',
          ]);
          for (const task of botTasks)
            removed += await pruneWorkspaceOutputs(
              realRoot,
              realRoot,
              [thread.name, 'bots', child, 'tasks', task],
              maxAgeMs,
              now,
              keep,
            );
        }
      }
    }
  }
  return removed;
}

export function startToolOutputRetention(
  prune: (maxAgeMs: number) => Promise<number>,
  readRetentionMs: () => Promise<number> | number,
  intervalMs = 6 * 60 * 60 * 1000,
): { stop(): void; trigger(): void } {
  let active = false;
  let queued = false;
  let stopped = false;
  const run = () => {
    if (stopped) return;
    if (active) {
      queued = true;
      return;
    }
    active = true;
    void Promise.resolve()
      .then(() => readRetentionMs())
      .then((maxAgeMs) => (maxAgeMs > 0 ? prune(maxAgeMs) : 0))
      .catch(() => {})
      .finally(() => {
        active = false;
        if (queued && !stopped) {
          queued = false;
          run();
        }
      });
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    trigger: run,
  };
}
