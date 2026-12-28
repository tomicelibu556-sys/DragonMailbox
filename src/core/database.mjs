import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { lstat, mkdir, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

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

function codedError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

export function classifySqliteError(cause) {
  if (cause?.code !== 'ERR_SQLITE_ERROR' || !Number.isInteger(cause.errcode)) return cause;
  // SQLite extended result codes retain the primary result in the low byte.
  switch (cause.errcode & 0xff) {
    case 10: // IOERR
    case 14: // CANTOPEN
      return codedError('ERR_DB_IO', 'Database I/O or open failure', cause);
    case 11: // CORRUPT
    case 24: // FORMAT
    case 26: // NOTADB
      return codedError('ERR_DB_CORRUPT', 'Invalid or corrupt database', cause);
    case 3: // PERM
    case 8: // READONLY
    case 23: // AUTH
      return codedError('ERR_DB_PERMISSION', 'Database access denied', cause);
    default:
      return cause;
  }
}

async function canonicalDirectory(dataDir, create) {
  let path, entry;
  try {
    if (create === true) await mkdir(dataDir, { recursive: true, mode: 0o700 });
    entry = await (create ? stat : lstat)(dataDir, { bigint: true });
    if (!entry.isDirectory()) {
      throw codedError('DATA_DIR_INVALID', 'Data path is not a directory');
    }
    path = await realpath(dataDir);
  } catch (cause) {
    if (cause.code === 'ENOENT') throw codedError('DATA_DIR_MISSING', 'Data directory missing', cause);
    if (['ENOTDIR', 'EEXIST', 'ELOOP'].includes(cause.code)) {
      throw codedError('DATA_DIR_INVALID', 'Data path is not a directory', cause);
    }
    throw cause;
  }
  const dir = path === parse(path).root ? path : path.replace(/[\\/]+$/, '');
  return { canonicalDir: process.platform === 'win32' ? dir.toLowerCase() : dir, dev: entry.dev, ino: entry.ino };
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

export async function acquireDirectoryLock(dataDir, { create = false } = {}) {
  const directory = await canonicalDirectory(dataDir, create);
  const { canonicalDir } = directory;
  const pipeName = getPipeName(canonicalDir);
  const lockFilePath = join(canonicalDir, '.dragonmailbox.lock');
  const server = await listenForLock(pipeName);
  if (!create) {
    try {
      const current = await canonicalDirectory(dataDir, false);
      if (current.canonicalDir !== canonicalDir || current.dev !== directory.dev || current.ino !== directory.ino) {
        throw codedError('DATA_DIR_INVALID', 'Data directory changed while acquiring the lock');
      }
    } catch (error) {
      // No diagnostic file belongs to us yet. Leave any replacement directory untouched.
      await server[Symbol.asyncDispose]();
      throw error;
    }
  }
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

function requirePragma(db, name, expected, code = 'ERR_DB_SCHEMA') {
  const [actual] = Object.values(db.prepare(`PRAGMA ${name}`).get());
  if (actual !== expected) {
    throw codedError(code, `PRAGMA ${name}: expected ${expected}, got ${actual}`);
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
  let result;
  try {
    result = JSON.parse(result_json);
  } catch (cause) {
    throw codedError('ERR_DB_ANCHOR', 'Invalid activate_epoch result', cause);
  }
  if (result?.epoch_gen !== receipt.epoch_gen) {
    throw codedError('ERR_DB_ANCHOR', 'Inconsistent activate_epoch epoch_gen');
  }
  if (typeof result.activation_id !== 'string' || !result.activation_id.trim()) {
    throw codedError('ERR_DB_ANCHOR', 'Invalid activate_epoch activation_id');
  }
  return {
    ...receipt, activation_id: result.activation_id, source: result.source, backup_id: result.backup_id,
  };
}

function readSchema(db) {
  const schema = new Map();
  const columns = db.prepare('SELECT * FROM pragma_table_xinfo(?)');
  const keys = db.prepare('SELECT * FROM pragma_foreign_key_list(?)');
  for (const { name, type, strict } of db.prepare('PRAGMA main.table_list').all()) {
    if (name.startsWith('sqlite_') || type === 'view') continue;
    schema.set(`table ${name}`, { type, strict, columns: columns.all(name), keys: keys.all(name) });
  }
  for (const { name, sql } of db.prepare("SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger'").all()) {
    schema.set(`trigger ${name}`, sql.replace(/\s+/g, ' '));
  }
  return schema;
}

// Derive the expected structure once from schema.sql. foreign_key_check alone
// cannot detect a missing constraint, and a trigger name does not verify its body.
let expectedSchema;
function verifySchema(db) {
  if (!expectedSchema) {
    using reference = new DatabaseSync(':memory:');
    reference.exec(loadSchemaSql());
    expectedSchema = readSchema(reference);
  }
  const actual = readSchema(db);
  for (const [name, definition] of expectedSchema) {
    if (!isDeepStrictEqual(actual.get(name), definition)) {
      throw codedError('ERR_DB_SCHEMA', `Missing or invalid ${name}`);
    }
    actual.delete(name);
  }
  if (actual.size) throw codedError('ERR_DB_SCHEMA', `Unexpected ${actual.keys().next().value}`);
}

export function verifyOpenDatabase(db, expectedEpochGen, expectedActivationId) {
  checkEpochGen(expectedEpochGen);
  requirePragma(db, 'application_id', APPLICATION_ID);
  requirePragma(db, 'user_version', SCHEMA_VERSION);
  verifySchema(db);
  requirePragma(db, 'quick_check', 'ok', 'ERR_DB_CORRUPT');
  const violation = db.prepare('PRAGMA foreign_key_check').get();
  if (violation) throw codedError('ERR_DB_SCHEMA', `foreign_key_check failed in ${violation.table}`);

  const anchor = readLatestEpochAnchor(db);
  if (!anchor) throw codedError('ERR_DB_ANCHOR', 'Missing activate_epoch anchor');
  if (anchor.epoch_gen !== expectedEpochGen) {
    throw codedError('ERR_DB_ANCHOR', `activate_epoch epoch_gen: expected ${expectedEpochGen}, got ${anchor.epoch_gen}`);
  }
  if (expectedActivationId !== undefined && anchor.activation_id !== expectedActivationId) {
    throw codedError('ERR_DB_ANCHOR', 'activate_epoch activation_id mismatch');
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
  let db;
  try {
    db = connect(dbPath, false);
    applyDatabasePragmas(db);
    db.exec('BEGIN IMMEDIATE');
    db.exec(schema);
    writeActivateEpochAnchor(db, { epochGen, activationId, source: 'init' });
    verifyOpenDatabase(db, epochGen, activationId);
    db.exec('COMMIT');
    return db;
  } catch (error) {
    if (db?.isTransaction) db.exec('ROLLBACK');
    db?.close();
    throw classifySqliteError(error);
  }
}

export function openExistingDatabase({ dbPath, expectedEpochGen, expectedActivationId, readOnly = false }) {
  let db;
  try {
    const file = statSync(dbPath);
    if (!file.isFile()) throw codedError('ERR_DB_CORRUPT', `Database is not a regular file: ${dbPath}`);
    if (!file.size) throw codedError('ERR_DB_CORRUPT', `Database is empty: ${dbPath}`);
    db = connect(dbPath, readOnly);
    verifyOpenDatabase(db, expectedEpochGen, expectedActivationId);
    if (!readOnly) applyDatabasePragmas(db);
    return db;
  } catch (cause) {
    db?.close();
    if (!db && cause.code === 'ENOENT') throw codedError('ERR_DB_MISSING', 'Database file missing', cause);
    throw classifySqliteError(cause);
  }
}
