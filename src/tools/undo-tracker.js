/**
 * Undo/redo tracker for plainagent.
 *
 * Tracks mutations from write_file, edit_file, delete_file, and run_command
 * (using before/after directory scans + diffs). Stores a bounded history in
 * memory and supports undo/redo. All state lives at module scope so the
 * tracker is a singleton accessible from any agent (orchestrator, sub-agent)
 * and any UI tree without prop-drilling.
 *
 * Why a singleton: write-tools.js executes inside async agents that are
 * constructed per-prompt and have no convenient channel back to the App
 * component. A module-level instance is the lowest-overhead way to share
 * state between those call sites and the UI.
 */

import { existsSync, statSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, readdirSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { hashFile, hashText } from '../utils/hash.js';

const MAX_FILE_BYTES = 1024 * 1024;          // 1MB per file: don't snapshot larger content
const MAX_DIR_ENTRIES_PER_SCAN = 5000;      // safety cap on scan size
const MAX_HISTORY = 100;                    // past + future combined cap per session
const MAX_INLINED_CONTENT_BYTES = 200 * 1024; // 200KB cap per file inline

const SKIP_DIR_NAMES = new Set([
  'node_modules', '.git', '.svn', '.hg',
  'dist', 'build', 'out', 'target', 'coverage',
  '.next', '.nuxt', '.cache', '.turbo', '.parcel-cache',
  '.pnpm-store', '.DS_Store', '.idea', '.vscode',
]);

function isPathSafeToScan(rel) {
  if (!rel || rel.startsWith('..')) return false;
  if (rel.split(/[\\/]/).some(seg => seg.startsWith('.') && seg !== '.')) return false;
  return true;
}

const past = [];
const future = [];

function newId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
}

function summarizeChanges(changes) {
  let created = 0, modified = 0, removed = 0;
  for (const c of changes) {
    if (c.action === 'create') created++;
    else if (c.action === 'delete') removed++;
    else modified++;
  }
  const parts = [];
  if (created) parts.push(`+${created}`);
  if (modified) parts.push(`~${modified}`);
  if (removed) parts.push(`-${removed}`);
  return parts.join(' ') || 'no changes';
}

function entrySummary(entry) {
  return summarizeChanges(entry.changes);
}

function snapshotFileContent(absPath) {
  try {
    if (!existsSync(absPath)) return { exists: false, content: null, hash: null, size: 0, isLarge: false };
    const stat = statSync(absPath);
    if (!stat.isFile()) return { exists: false, content: null, hash: null, size: 0, isLarge: false };
    const tooBig = stat.size > MAX_INLINED_CONTENT_BYTES;
    let content = null;
    if (!tooBig) {
      try { content = readFileSync(absPath, 'utf-8'); } catch { content = null; }
    }
    return {
      exists: true,
      content,
      hash: hashFile(absPath),
      size: stat.size,
      mtime: stat.mtimeMs,
      isLarge: tooBig,
    };
  } catch {
    return { exists: false, content: null, hash: null, size: 0, isLarge: false };
  }
}

const noSnapshot = { __noop: true };

function snapshotDir(rootDir) {
  const result = {};
  if (!rootDir || !existsSync(rootDir)) return result;
  let count = 0;
  function walk(dir) {
    if (count >= MAX_DIR_ENTRIES_PER_SCAN) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (count >= MAX_DIR_ENTRIES_PER_SCAN) return;
      if (SKIP_DIR_NAMES.has(e.name)) continue;
      if (e.name.startsWith('.') && e.name !== '.') continue;
      const full = join(dir, e.name);
      let rel;
      try { rel = relative(rootDir, full); } catch { continue; }
      if (!isPathSafeToScan(rel)) continue;
      if (e.isDirectory()) {
        walk(full);
        continue;
      }
      if (!e.isFile()) continue;
      result[rel] = snapshotFileContent(full);
      count++;
    }
  }
  walk(rootDir);
  return result;
}

function diffSnapshots(before, after, rootDir) {
  const changes = [];
  for (const [rel, b] of Object.entries(before)) {
    const a = after[rel];
    if (!b || !b.exists) continue;
    const absPath = resolve(rootDir, rel);
    if (!a || !a.exists) {
      changes.push({ path: absPath, action: 'delete', beforeContent: b.content, beforeHash: b.hash });
    } else if (b.hash && a.hash && b.hash === a.hash) {
      // Identical content per blake3 — skip
      continue;
    } else if (b.isLarge || a.isLarge) {
      // Large file: we don't have content. Hash + size tells us it changed.
      if (b.hash !== a.hash || b.size !== a.size || b.mtime !== a.mtime) {
        changes.push({ path: absPath, action: 'modify', beforeContent: null, afterContent: null, beforeHash: b.hash, afterHash: a.hash, large: true });
      }
    } else if (a.content !== b.content) {
      changes.push({
        path: absPath,
        action: 'modify',
        beforeContent: b.content,
        afterContent: a.content,
        beforeHash: b.hash,
        afterHash: a.hash,
      });
    }
  }
  for (const [rel, a] of Object.entries(after)) {
    if (!a || !a.exists) continue;
    if (!before[rel]) {
      changes.push({
        path: resolve(rootDir, rel),
        action: 'create',
        beforeContent: null,
        afterContent: a.content,
        afterHash: a.hash,
      });
    }
  }
  return changes;
}

function isErrorResult(result) {
  if (typeof result !== 'string') return false;
  if (result.startsWith('Error')) return true;
  if (result.startsWith('[Sandbox Error]')) return true;
  return false;
}

function recordOperation({ label, cwd, changes }) {
  if (!changes || !changes.length) return null;
  const rootCwd = cwd || process.cwd();
  const safe = [];
  for (const ch of changes) {
    const abs = isAbsoluteString(ch.path) ? ch.path : resolve(rootCwd, ch.path);
    const rel = relative(rootCwd, abs);
    if (rel.startsWith('..') || rel.split(/[\\/]/).some(seg => seg.startsWith('.') && seg !== '.')) {
      // path escapes cwd or has hidden segment; skip
      continue;
    }
    safe.push({ ...ch, path: abs });
  }
  if (!safe.length) return null;
  const entry = { id: newId(), label, timestamp: Date.now(), cwd: rootCwd, changes: safe };
  past.push(entry);
  future.length = 0;
  while (past.length + future.length > MAX_HISTORY) {
    if (past.length > 0) past.shift();
    else future.shift();
  }
  return entry;
}

function isAbsoluteString(p) {
  return typeof p === 'string' && (p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p));
}

function restoreChange(ch, entry) {
  const abs = ch.path;
  const errors = [];
  if (ch.action === 'create') {
    if (existsSync(abs)) {
      try { unlinkSync(abs); } catch (e) { errors.push(`${ch.path}: ${e.message}`); }
    }
    return { errors };
  }
  if (ch.action === 'modify' || ch.action === 'delete') {
    if (ch.large) {
      errors.push(`${ch.path}: large file; content not captured, left as-is`);
      return { errors };
    }
    if (ch.beforeContent === null) {
      return { errors };
    }
    try { mkdirSync(dirname(abs), { recursive: true }); } catch (e) { errors.push(`${ch.path}: mkdir ${e.message}`); }
    try { writeFileSync(abs, ch.beforeContent, 'utf-8'); } catch (e) { errors.push(`${ch.path}: write ${e.message}`); }
  }
  return { errors };
}

function applyEntryForward(ch, entry) {
  const abs = ch.path;
  const errors = [];
  if (ch.action === 'create') {
    if (ch.afterContent === null) return { errors };
    try { mkdirSync(dirname(abs), { recursive: true }); } catch (e) { errors.push(`${ch.path}: mkdir ${e.message}`); }
    try { writeFileSync(abs, ch.afterContent, 'utf-8'); } catch (e) { errors.push(`${ch.path}: write ${e.message}`); }
    return { errors };
  }
  if (ch.action === 'modify') {
    if (ch.large) {
      errors.push(`${ch.path}: large file; not re-applied`);
      return { errors };
    }
    if (ch.afterContent === null) {
      return { errors };
    }
    try { mkdirSync(dirname(abs), { recursive: true }); } catch (e) { errors.push(`${ch.path}: mkdir ${e.message}`); }
    try { writeFileSync(abs, ch.afterContent, 'utf-8'); } catch (e) { errors.push(`${ch.path}: write ${e.message}`); }
    return { errors };
  }
  if (ch.action === 'delete') {
    if (existsSync(abs)) {
      try { unlinkSync(abs); } catch (e) { errors.push(`${ch.path}: ${e.message}`); }
    }
    return { errors };
  }
  return { errors };
}

function undoLast() {
  if (!past.length) return null;
  const entry = past.pop();
  const errors = [];
  for (const ch of [...entry.changes].reverse()) {
    const { errors: e } = restoreChange(ch, entry);
    errors.push(...e);
  }
  future.push(entry);
  return { entry, summary: entrySummary(entry), errors };
}

function redoLast() {
  if (!future.length) return null;
  const entry = future.pop();
  const errors = [];
  for (const ch of entry.changes) {
    const { errors: e } = applyEntryForward(ch, entry);
    errors.push(...e);
  }
  past.push(entry);
  return { entry, summary: entrySummary(entry), errors };
}

function listHistory(max = 50) {
  return past.slice(-Math.max(1, max)).reverse().map((e, idx) => ({
    id: e.id,
    label: e.label,
    timestamp: e.timestamp,
    summary: entrySummary(e),
    pathCount: e.changes.length,
    positionFromTop: past.length - idx,
  }));
}

function lastHistoryEntry() {
  return past[past.length - 1] || null;
}

function lastFutureEntry() {
  return future[future.length - 1] || null;
}

function clear() {
  past.length = 0;
  future.length = 0;
}

function getCurrentSize() {
  return { past: past.length, future: future.length };
}

export const undoTracker = {
  // Recording API used by tool factories
  snapshotFileContent,
  snapshotDir,
  diffSnapshots,
  isErrorResult,
  recordOperation,
  // UI / command API
  undoLast,
  redoLast,
  listHistory,
  lastHistoryEntry,
  lastFutureEntry,
  clear,
  getCurrentSize,
};

export {
  snapshotFileContent,
  snapshotDir,
  diffSnapshots,
  isErrorResult,
  recordOperation,
  undoLast,
  redoLast,
  listHistory,
  lastHistoryEntry,
  lastFutureEntry,
  clear,
  getCurrentSize,
  noSnapshot,
};
