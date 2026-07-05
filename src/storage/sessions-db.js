/**
 * Persistent session storage backed by bun:sqlite at ~/.plainagent/sessions.db.
 *
 * Schema:
 *   sessions(id, cwd, started_at, ended_at, status, summary, prompt_count, tool_count)
 *   prompts(id, session_id, prompt_text, ts)
 *     — the raw user prompt text echoed at submit time.
 *   tool_calls(id, session_id, tool_call_id, tool_name, input_json, output_json, is_error, ts, duration_ms, subagent_id)
 *     — every tool invocation (improver tools, orchestrator tools, subagent tools).
 *   events(id, session_id, ts, kind, ref_id, data_json)
 *     — chronological stream of small/medium events: files (refs), separator,
 *       phase_start/phase_end, subagent (full card state), error, feedback.
 *   phase_artifacts(id, session_id, phase, kind, ts, content)
 *     — large text artifacts per (phase, kind) tuple: improved_prompt, context,
 *       approach (improving), result (orchestrating).
 *
 * Notes:
 * - Per-cwd filtering so users only see sessions started in their current directory.
 * - JSON payloads are truncated at 32KB to keep the DB reasonable for verbose tool output.
 * - WAL mode is enabled so concurrent reads don't block writes.
 * - New tables are additive; existing DBs without them still work (legacy load
 *   falls back to prompts + tool_calls only).
 */

import { Database } from 'bun:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, existsSync } from 'node:fs';

const DB_DIR = join(homedir(), '.plainagent');
const DB_PATH = join(DB_DIR, 'sessions.db');

const MAX_JSON_CHARS = 32000;
// Phase artifacts (improved prompts, final results) routinely exceed 4 KB,
// so we give them a generous cap. Same 32 KB ceiling as other payloads so
// the DB stays bounded.
const MAX_ARTIFACT_CHARS = 32000;
const MAX_SESSIONS_LIST = 200;
const MAX_TOOL_CALLS_PER_SESSION = 5000;
const MAX_EVENTS_PER_SESSION = 5000;
const MAX_ARTIFACTS_PER_SESSION = 200;

let _db = null;

function ensureDir() {
  try { if (!existsSync(DB_DIR)) mkdirSync(DB_DIR, { recursive: true }); } catch { /* ignore */ }
}

function now() { return Date.now(); }

function newSessionId() {
  return `${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function getDb() {
  if (_db) return _db;
  ensureDir();
  _db = new Database(DB_PATH, { create: true });
  _db.exec('PRAGMA journal_mode = WAL');
  _db.exec('PRAGMA synchronous = NORMAL');
  _db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    cwd TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    status TEXT NOT NULL DEFAULT 'running',
    summary TEXT,
    prompt_count INTEGER NOT NULL DEFAULT 0,
    tool_count INTEGER NOT NULL DEFAULT 0
  )`);
  _db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_cwd ON sessions(cwd, started_at DESC)`);
  _db.exec(`CREATE TABLE IF NOT EXISTS prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    prompt_text TEXT NOT NULL,
    ts INTEGER NOT NULL
  )`);
  _db.exec(`CREATE INDEX IF NOT EXISTS idx_prompts_session ON prompts(session_id, ts)`);
  _db.exec(`CREATE TABLE IF NOT EXISTS tool_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    tool_call_id TEXT,
    tool_name TEXT NOT NULL,
    input_json TEXT,
    output_json TEXT,
    is_error INTEGER,
    ts INTEGER NOT NULL,
    duration_ms INTEGER,
    subagent_id TEXT
  )`);
  _db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_calls_session ON tool_calls(session_id, ts)`);
  // Additive schema: events stream + phase artifacts. Older DBs simply lack
  // these tables and loadSession falls back gracefully.
  _db.exec(`CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    ref_id TEXT,
    data_json TEXT
  )`);
  _db.exec(`CREATE INDEX IF NOT EXISTS idx_events_session_ref ON events(session_id, kind, ref_id)`);
  _db.exec(`CREATE INDEX IF NOT EXISTS idx_events_session_ts ON events(session_id, ts)`);
  _db.exec(`CREATE TABLE IF NOT EXISTS phase_artifacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    phase TEXT NOT NULL,
    kind TEXT NOT NULL,
    ts INTEGER NOT NULL,
    content TEXT NOT NULL
  )`);
  _db.exec(`CREATE INDEX IF NOT EXISTS idx_artifacts_session ON phase_artifacts(session_id, phase, kind)`);
  _db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_unique ON phase_artifacts(session_id, phase, kind)`);
  return _db;
}

function truncate(value) {
  if (value === null || value === undefined) return { json: null };
  let s;
  if (typeof value === 'string') {
    s = value;
  } else {
    try { s = JSON.stringify(value); } catch { s = String(value); }
  }
  if (s.length <= MAX_JSON_CHARS) return { json: s };
  return { json: s.slice(0, MAX_JSON_CHARS) + '\n[...truncated]' };
}

function truncateArtifact(value) {
  if (value === null || value === undefined) return null;
  let s;
  if (typeof value === 'string') s = value;
  else { try { s = JSON.stringify(value); } catch { s = String(value); } }
  if (s.length <= MAX_ARTIFACT_CHARS) return s;
  return s.slice(0, MAX_ARTIFACT_CHARS) + '\n[...truncated]';
}

// In-process map: toolCallId -> rowId so we can update the same row on tool-finished
const _pendingByCallId = new Map();

export function startSession({ cwd }) {
  const db = getDb();
  const id = newSessionId();
  try {
    db.prepare('INSERT INTO sessions (id, cwd, started_at, status) VALUES (?, ?, ?, ?)')
      .run(id, cwd, now(), 'running');
  } catch (err) {
    // Edge case: if WAL is locked or other transient error, surface
    console.warn('[sessions-db] startSession failed:', err.message);
    return null;
  }
  return id;
}

export function endSession(id, { status = 'completed', summary = null } = {}) {
  if (!id) return;
  const db = getDb();
  try {
    db.prepare('UPDATE sessions SET ended_at = ?, status = ?, summary = ? WHERE id = ?')
      .run(now(), status, summary, id);
  } catch (err) {
    console.warn('[sessions-db] endSession failed:', err.message);
  }
}

// Re-open a previously-closed session so it can be appended to again.
export function reopenSession(id) {
  if (!id) return;
  const db = getDb();
  try {
    db.prepare("UPDATE sessions SET status = 'active', ended_at = NULL, summary = NULL WHERE id = ?").run(id);
  } catch (err) {
    console.warn('[sessions-db] reopenSession failed:', err.message);
  }
}

// Drop a session only if it has no prompts, no tool calls, and no events.
export function deleteSessionIfEmpty(id) {
  if (!id) return false;
  const db = getDb();
  try {
    const row = db.prepare('SELECT prompt_count, tool_count FROM sessions WHERE id = ?').get(id);
    if (!row) return false;
    if (row.prompt_count === 0 && row.tool_count === 0) {
      let hasEvents = false;
      try {
        const ev = db.prepare('SELECT 1 FROM events WHERE session_id = ? LIMIT 1').get(id);
        hasEvents = !!ev;
      } catch { /* events table may not exist; treat as empty */ }
      if (!hasEvents) {
        db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
        return true;
      }
    }
  } catch (err) {
    console.warn('[sessions-db] deleteSessionIfEmpty failed:', err.message);
  }
  return false;
}

export function isSessionEmpty(id) {
  if (!id) return true;
  const db = getDb();
  try {
    const row = db.prepare('SELECT prompt_count, tool_count FROM sessions WHERE id = ?').get(id);
    if (!row) return true;
    if (row.prompt_count > 0 || row.tool_count > 0) return false;
    try {
      const ev = db.prepare('SELECT 1 FROM events WHERE session_id = ? LIMIT 1').get(id);
      if (ev) return false;
      const pa = db.prepare('SELECT 1 FROM phase_artifacts WHERE session_id = ? LIMIT 1').get(id);
      if (pa) return false;
    } catch { /* missing tables treated as empty */ }
    return true;
  } catch { return true; }
}

export function recordPrompt({ sessionId, text }) {
  if (!sessionId || !text) return;
  const db = getDb();
  try {
    db.prepare('INSERT INTO prompts (session_id, prompt_text, ts) VALUES (?, ?, ?)')
      .run(sessionId, text, now());
    db.prepare('UPDATE sessions SET prompt_count = (SELECT COUNT(*) FROM prompts WHERE session_id = ?) WHERE id = ?')
      .run(sessionId, sessionId);
  } catch (err) {
    console.warn('[sessions-db] recordPrompt failed:', err.message);
  }
}

export function recordToolCallStart({ sessionId, toolCallId, toolName, input, subagentId = null }) {
  if (!sessionId || !toolName) return null;
  const db = getDb();
  const t = truncate(input);
  const ts = now();
  let rowId;
  try {
    const result = db.prepare(
      'INSERT INTO tool_calls (session_id, tool_call_id, tool_name, input_json, ts, subagent_id) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(sessionId, toolCallId || null, toolName, t.json, ts, subagentId);
    rowId = Number(result.lastInsertRowid);
    db.prepare('UPDATE sessions SET tool_count = (SELECT COUNT(*) FROM tool_calls WHERE session_id = ?) WHERE id = ?')
      .run(sessionId, sessionId);
  } catch (err) {
    console.warn('[sessions-db] recordToolCallStart failed:', err.message);
    return null;
  }
  if (toolCallId && rowId) _pendingByCallId.set(`${sessionId}:${toolCallId}`, rowId);
  return rowId;
}

export function recordToolCallEnd({ sessionId, toolCallId, output, isError, durationMs }) {
  if (!sessionId) return;
  const rowId = toolCallId ? _pendingByCallId.get(`${sessionId}:${toolCallId}`) : null;
  if (toolCallId) _pendingByCallId.delete(`${sessionId}:${toolCallId}`);
  if (!rowId) return;
  const db = getDb();
  const t = truncate(output);
  try {
    db.prepare('UPDATE tool_calls SET output_json = ?, is_error = ?, duration_ms = ? WHERE id = ?')
      .run(t.json, isError ? 1 : 0, durationMs ?? null, rowId);
  } catch (err) {
    console.warn('[sessions-db] recordToolCallEnd failed:', err.message);
  }
}

export function listSessions({ cwd, limit = 50 } = {}) {
  const db = getDb();
  if (!cwd) return [];
  try {
    return db.prepare(
      `SELECT id, cwd, started_at, ended_at, status, summary, prompt_count, tool_count
       FROM sessions WHERE cwd = ? ORDER BY started_at DESC LIMIT ?`
    ).all(cwd, Math.min(Math.max(1, limit), MAX_SESSIONS_LIST));
  } catch (err) {
    console.warn('[sessions-db] listSessions failed:', err.message);
    return [];
  }
}

export function loadSession(id) {
  if (!id) return null;
  const db = getDb();
  try {
    const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    if (!session) return null;
    const prompts = db.prepare('SELECT prompt_text, ts FROM prompts WHERE session_id = ? ORDER BY ts ASC').all(id);
    const toolCalls = db.prepare(
      'SELECT tool_name, input_json, output_json, is_error, ts, duration_ms, subagent_id FROM tool_calls WHERE session_id = ? ORDER BY ts ASC LIMIT ?'
    ).all(id, MAX_TOOL_CALLS_PER_SESSION);
    // events/artifacts tables are additive; older DBs lack them. Wrap in
    // try/catch so legacy reads never throw on missing tables.
    let events = [];
    let phaseArtifacts = [];
    try {
      events = db.prepare(
        'SELECT ts, kind, ref_id, data_json FROM events WHERE session_id = ? ORDER BY ts ASC LIMIT ?'
      ).all(id, MAX_EVENTS_PER_SESSION);
    } catch (err) {
      if (!/no such table/i.test(err.message)) console.warn('[sessions-db] loadSession events failed:', err.message);
    }
    try {
      phaseArtifacts = db.prepare(
        'SELECT phase, kind, ts, content FROM phase_artifacts WHERE session_id = ? ORDER BY ts ASC LIMIT ?'
      ).all(id, MAX_ARTIFACTS_PER_SESSION);
    } catch (err) {
      if (!/no such table/i.test(err.message)) console.warn('[sessions-db] loadSession artifacts failed:', err.message);
    }
    return { session, prompts, toolCalls, events, phaseArtifacts };
  } catch (err) {
    console.warn('[sessions-db] loadSession failed:', err.message);
    return null;
  }
}

// Append (insert) a chronological event. `ref_id` lets later updates find
// this row (e.g. subagent started → then updated on completion). When called
// with `mergeRef: true` and the (session, kind, refId) already exists, that
// row is JSON-merged with the new data instead of appending — useful for
// subagent state updates that arrive at the same key.
export function recordEvent({ sessionId, kind, data = null, refId = null, mergeRef = false }) {
  if (!sessionId || !kind) return null;
  const db = getDb();
  // For mergeable events (subagent), update the existing row in place to avoid
  // unbounded row growth on every inner-tool update.
  if (mergeRef && refId != null) {
    const updated = updateEventByRef({ sessionId, kind, refId, data });
    if (updated) return null;
  }
  const t = truncate(data);
  try {
    const result = db.prepare(
      'INSERT INTO events (session_id, ts, kind, ref_id, data_json) VALUES (?, ?, ?, ?, ?)'
    ).run(sessionId, now(), kind, refId, t.json);
    return Number(result.lastInsertRowid);
  } catch (err) {
    if (!/no such table/i.test(err.message)) {
      console.warn('[sessions-db] recordEvent failed:', err.message);
    }
    return null;
  }
}

// Update an existing event row in place by (session_id, kind, ref_id).
// If a previous JSON payload exists, the new data is shallow-merged over it
// (object keys overwritten) so callers can update individual fields without
// re-sending the whole card state. Returns true if a row was updated.
export function updateEventByRef({ sessionId, kind, refId, data }) {
  if (!sessionId || !kind || !refId) return false;
  const db = getDb();
  const t = truncate(data);
  let merged = t.json;
  try {
    const existing = db.prepare(
      'SELECT data_json FROM events WHERE session_id = ? AND kind = ? AND ref_id = ? LIMIT 1'
    ).get(sessionId, kind, refId);
    if (existing?.data_json && typeof data === 'object' && data !== null && !Array.isArray(data)) {
      let prev = {};
      try { prev = JSON.parse(existing.data_json) || {}; } catch { prev = {}; }
      prev = { ...prev, ...data };
      merged = truncate(prev).json;
    }
  } catch {
    /* fall through with t.json */
  }
  try {
    const result = db.prepare(
      'UPDATE events SET data_json = ?, ts = ? WHERE session_id = ? AND kind = ? AND ref_id = ?'
    ).run(merged, now(), sessionId, kind, refId);
    return result.changes > 0;
  } catch (err) {
    if (!/no such table/i.test(err.message)) {
      console.warn('[sessions-db] updateEventByRef failed:', err.message);
    }
    return false;
  }
}

// Upsert a large artifact (improved_prompt, context, approach, result).
// Uniqueness is on (session_id, phase, kind) — re-running a phase replaces the
// previous artifact of the same kind.
export function recordPhaseArtifact({ sessionId, phase, kind, content }) {
  if (!sessionId || !phase || !kind) return;
  const text = truncateArtifact(content);
  if (text === null) return;
  const db = getDb();
  try {
    db.prepare(
      `INSERT INTO phase_artifacts (session_id, phase, kind, ts, content)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (session_id, phase, kind) DO UPDATE SET
         ts = excluded.ts,
         content = excluded.content`
    ).run(sessionId, phase, kind, now(), text);
  } catch (err) {
    if (!/no such table/i.test(err.message)) {
      console.warn('[sessions-db] recordPhaseArtifact failed:', err.message);
    }
  }
}

export function deleteSession(id) {
  if (!id) return;
  const db = getDb();
  try {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  } catch (err) {
    console.warn('[sessions-db] deleteSession failed:', err.message);
  }
}

export function closeDb() {
  if (_db) {
    try { _db.close(); } catch { /* ignore */ }
    _db = null;
  }
}
