import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const APPLICATION_ID = 0x444D4258;
export const SCHEMA_VERSION = 1;
export const REQUIRED_TABLES = Object.freeze([
  'tasks', 'operation_receipts', 'events', 'asks', 'evidence_items', 'reminders',
]);

function checkEpochGen(epochGen) {
  if (!Number.isSafeInteger(epochGen) || epochGen < 1) {
    throw new RangeError('epoch_gen must be a positive safe integer');
  }
}

export function getGenerationDbPath(dataDir, epochGen) {
  checkEpochGen(epochGen);
  return join(dataDir, 'generations', String(epochGen), 'DragonMailbox.db');
}

export function getEpochMarkerPath(dataDir) {
  return join(dataDir, 'epoch_gen.json');
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function getPipeName(canonicalDataDir) {
  return String.raw`\\.\pipe\DragonMailbox-lock-${sha256(canonicalDataDir).slice(0, 32)}`;
}

async function canonicalDirectory(dataDir) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = await realpath(dataDir);
  const dir = path === parse(path).root ? path : path.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? dir.toLowerCase() : dir;
}

async function listenForLock(pipeName) {
  const server = createServer(socket => socket.destroy());
  try {
    server.listen(pipeName);
    await once(server, 'listening');
    return server;
  } catch (cause) {
    if (cause.code !== 'EADDRINUSE' && cause.code !== 'EACCES') throw cause;
    const error = new Error(`Directory lock unavailable (${cause.code}): ${cause.message}`, { cause });
    error.code = 'EDATADIRLOCKED';
    throw error;
  }
}

export async function acquireDirectoryLock(dataDir) {
  const canonicalDir = await canonicalDirectory(dataDir);
  const pipeName = getPipeName(canonicalDir);
  const lockFilePath = join(canonicalDir, '.dragonmailbox.lock');
  const server = await listenForLock(pipeName);
  // The pipe owns the lock. A crash may have left an old diagnostic file behind.
  const info = { pid: process.pid, pipeName, acquiredAt: new Date().toISOString() };
  await unlink(lockFilePath).catch(() => {});
  await writeFile(lockFilePath, JSON.stringify(info), { flag: 'wx', mode: 0o600 }).catch(() => {});

  let releasing;
  async function releaseLock() {
    // Keep the pipe until cleanup is done so we cannot remove the next owner's file.
    await unlink(lockFilePath).catch(() => {});
    await server[Symbol.asyncDispose]();
  }
  return {
    pipeName, canonicalDir, lockFilePath,
    release() {
      return releasing ??= releaseLock();
    },
  };
}

export function loadSchemaSql() {
  return readFileSync(new URL('../../db/schema.sql', import.meta.url), 'utf8');
}

function requirePragma(db, name, expected) {
  const [actual] = Object.values(db.prepare(`PRAGMA ${name}`).get());
  if (actual !== expected) {
    throw new Error(`PRAGMA ${name}: expected ${expected}, got ${actual}`);
  }
}

export function applyDatabasePragmas(db) {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    -- Fire DELETE triggers for implicit deletions by INSERT OR REPLACE.
    PRAGMA recursive_triggers = ON;
  `);
  requirePragma(db, 'journal_mode', 'wal');
  requirePragma(db, 'synchronous', 2);
  requirePragma(db, 'foreign_keys', 1);
  requirePragma(db, 'busy_timeout', 5000);
  requirePragma(db, 'recursive_triggers', 1);
}

function checkActivationId(activationId) {
  if (typeof activationId !== 'string' || !activationId.trim()) {
    throw new TypeError('activation_id must be a non-empty string');
  }
}

export function writeActivateEpochAnchor(db, {
  epochGen, activationId, source, backupId = null, committedAt = new Date().toISOString(),
}) {
  checkEpochGen(epochGen);
  checkActivationId(activationId);
  const result = JSON.stringify({
    epoch_gen: epochGen, activation_id: activationId, source, backup_id: backupId,
  });
  return db.prepare(`
    INSERT INTO operation_receipts
      (epoch_gen, actor, channel, op_id, action, request_hash, status_code, result_json, committed_at)
    VALUES (?, 'system', 'system', ?, 'activate_epoch', ?, 200, ?, ?)
  `).run(epochGen, `OP-${epochGen}-${activationId}`, sha256(result), result, committedAt).lastInsertRowid;
}

export function readLatestEpochAnchor(db) {
  const row = db.prepare(`
    SELECT epoch_gen, commit_seq, result_json, committed_at
    FROM operation_receipts
    WHERE actor = 'system' AND action = 'activate_epoch'
    ORDER BY commit_seq DESC LIMIT 1
  `).get();
  if (!row) return null;
  const { result_json, ...receipt } = row;
  const result = JSON.parse(result_json);
  if (result?.epoch_gen !== receipt.epoch_gen) {
    throw new Error('Inconsistent activate_epoch epoch_gen');
  }
  checkActivationId(result.activation_id);
  return {
    ...receipt, activation_id: result.activation_id, source: result.source, backup_id: result.backup_id,
  };
}

function verifyTables(db) {
  const missing = new Set(REQUIRED_TABLES);
  for (const { name, type, strict } of db.prepare('PRAGMA main.table_list').all()) {
    if (name.startsWith('sqlite_') || type === 'view') continue;
    if (!missing.delete(name)) throw new Error(`Unexpected table: ${name}`);
    if (type !== 'table' || !strict) throw new Error(`Expected STRICT table: ${name}`);
  }
  if (missing.size) throw new Error(`Missing tables: ${[...missing].join(', ')}`);
}

export function verifyOpenDatabase(db, expectedEpochGen, expectedActivationId) {
  checkEpochGen(expectedEpochGen);
  requirePragma(db, 'application_id', APPLICATION_ID);
  requirePragma(db, 'user_version', SCHEMA_VERSION);
  verifyTables(db);
  requirePragma(db, 'quick_check', 'ok');
  const violation = db.prepare('PRAGMA foreign_key_check').get();
  if (violation) throw new Error(`foreign_key_check failed in ${violation.table}`);

  const anchor = readLatestEpochAnchor(db);
  if (!anchor) throw new Error('Missing activate_epoch anchor');
  if (anchor.epoch_gen !== expectedEpochGen) {
    throw new Error(`activate_epoch epoch_gen: expected ${expectedEpochGen}, got ${anchor.epoch_gen}`);
  }
  if (expectedActivationId !== undefined && anchor.activation_id !== expectedActivationId) {
    throw new Error('activate_epoch activation_id mismatch');
  }
  return anchor;
}

function connect(dbPath, readOnly) {
  const url = pathToFileURL(resolve(dbPath));
  url.searchParams.set('mode', readOnly ? 'ro' : 'rw');
  return new DatabaseSync(url, { readOnly, timeout: 5000 });
}

export function initGenerationDatabase({ dbPath, epochGen, activationId }) {
  checkEpochGen(epochGen);
  checkActivationId(activationId);
  const schema = loadSchemaSql();
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  // Claim this filename atomically. Even initialization uses SQLite's non-creating mode.
  closeSync(openSync(dbPath, 'wx', 0o600));
  const db = connect(dbPath, false);
  try {
    applyDatabasePragmas(db);
    db.exec('BEGIN IMMEDIATE');
    db.exec(schema);
    writeActivateEpochAnchor(db, { epochGen, activationId, source: 'init' });
    verifyOpenDatabase(db, epochGen, activationId);
    db.exec('COMMIT');
    return db;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
    throw error;
  }
}

export function openExistingDatabase({ dbPath, expectedEpochGen, expectedActivationId, readOnly = false }) {
  const stat = statSync(dbPath);
  if (!stat.isFile()) throw new Error(`Database is not a regular file: ${dbPath}`);
  if (stat.size === 0) throw new Error(`Database is empty: ${dbPath}`);

  const db = connect(dbPath, readOnly);
  try {
    verifyOpenDatabase(db, expectedEpochGen, expectedActivationId);
    if (!readOnly) applyDatabasePragmas(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
