import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  APPLICATION_ID, REQUIRED_TABLES, SCHEMA_VERSION,
  acquireDirectoryLock, applyDatabasePragmas, getEpochMarkerPath, getGenerationDbPath, getPipeName,
  initGenerationDatabase, openExistingDatabase, readLatestEpochAnchor, writeActivateEpochAnchor,
} from '../src/core/database.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'DragonMailbox 中文 # %23 '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function generation(t) {
  const dataDir = tempDir(t);
  return { dataDir, dbPath: getGenerationDbPath(dataDir, 1), epochGen: 1, activationId: randomUUID() };
}

function expected({ dbPath, epochGen, activationId }) {
  return { dbPath, expectedEpochGen: epochGen, expectedActivationId: activationId };
}

function checkPragmas(db) {
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
}

test('explicit initialization creates a strict, anchored generation at the exact path', (t) => {
  const options = generation(t);
  assert.equal(getEpochMarkerPath(options.dataDir), join(options.dataDir, 'epoch_gen.json'));
  assert.equal(options.dbPath, join(options.dataDir, 'generations', '1', 'DragonMailbox.db'));

  using db = initGenerationDatabase(options);
  checkPragmas(db);
  assert.equal(APPLICATION_ID, 0x444D4258);
  assert.equal(SCHEMA_VERSION, 1);
  assert.equal(db.prepare('PRAGMA application_id').get().application_id, APPLICATION_ID);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  const tables = db.prepare('PRAGMA main.table_list').all().filter(row => !row.name.startsWith('sqlite_'));
  assert.equal(tables.length, 6);
  assert.ok(tables.every(row => row.strict === 1));
  assert.deepEqual(tables.map(row => row.name).sort(), [...REQUIRED_TABLES].sort());
  const anchor = readLatestEpochAnchor(db);
  assert.equal(anchor.epoch_gen, 1);
  assert.equal(anchor.activation_id, options.activationId);
  assert.equal(anchor.commit_seq, 1);
  assert.equal(anchor.source, 'init');
  assert.equal(db.isTransaction, false);
});

test('reopening the same special path honors rw and ro, and initialization never overwrites', (t) => {
  const options = generation(t);
  initGenerationDatabase(options).close();
  assert.ok(statSync(options.dbPath).size > 0);
  assert.throws(() => initGenerationDatabase(options), { code: 'EEXIST' });

  {
    using db = openExistingDatabase(expected(options));
    checkPragmas(db);
    db.exec(`INSERT INTO reminders VALUES (
      'r', 'xiaolong', 'xiaolong', NULL, '提醒', '', 'open', NULL, 1, 'now', 'now'
    )`);
  }
  using reader = openExistingDatabase({ ...expected(options), readOnly: true });
  assert.equal(reader.prepare('SELECT title FROM reminders').get().title, '提醒');
  assert.throws(() => reader.exec('DELETE FROM reminders'), /readonly/i);
});

test('a connection that cannot switch to WAL fails the pragma readback', () => {
  using db = new DatabaseSync(':memory:');
  assert.throws(() => applyDatabasePragmas(db), /journal_mode.*wal.*memory/);
});

test('rejecting an unrelated SQLite database leaves its file and journal mode intact', (t) => {
  const dbPath = join(tempDir(t), 'other.db');
  {
    using db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = DELETE; CREATE TABLE other (id INTEGER)');
  }
  const original = readFileSync(dbPath);
  assert.throws(() => openExistingDatabase({ dbPath, expectedEpochGen: 1 }).close(), /application_id/);
  assert.deepEqual(readFileSync(dbPath), original);
  assert.equal(existsSync(dbPath + '-wal'), false);
});

test('neither open mode creates a missing database or populates an empty file', (t) => {
  const dataDir = tempDir(t);
  const missing = join(dataDir, 'missing.db');
  const empty = join(dataDir, 'empty.db');
  const corrupt = join(dataDir, 'corrupt.db');
  writeFileSync(empty, '');
  writeFileSync(corrupt, 'not a SQLite database');
  for (const readOnly of [false, true]) {
    const open = dbPath => openExistingDatabase({ dbPath, expectedEpochGen: 1, readOnly });
    assert.throws(() => open(missing), err => err.code === 'ERR_DB_MISSING' && err.cause?.code === 'ENOENT');
    assert.throws(() => open(corrupt), err => err.code === 'ERR_DB_CORRUPT' && err.cause?.code === 'ERR_SQLITE_ERROR');
    assert.throws(() => open(empty), { code: 'ERR_DB_CORRUPT', message: /empty/i });
    assert.throws(() => open(dataDir), { code: 'ERR_DB_CORRUPT', message: /regular file/i });
    assert.equal(existsSync(missing), false);
    assert.equal(statSync(empty).size, 0);
  }
  assert.throws(() => initGenerationDatabase({
    dbPath: empty, epochGen: 1, activationId: randomUUID(),
  }), { code: 'EEXIST' });
  assert.equal(statSync(empty).size, 0);
});

for (const [problem, sql, reason, code = 'ERR_DB_SCHEMA'] of [
  ['wrong application', 'PRAGMA application_id = 0', /application_id/],
  ['future version', 'PRAGMA user_version = 2', /user_version/],
  ['missing table', 'DROP TABLE reminders', /reminders/],
  ['non-STRICT table', 'DROP TABLE reminders; CREATE TABLE reminders (id TEXT)', /reminders/],
  ['missing task column', 'ALTER TABLE tasks DROP COLUMN updated_at', /tasks/],
  ['unexpected table', 'CREATE TABLE extra (id TEXT) STRICT', /extra/],
  ['missing trigger', 'DROP TRIGGER events_no_delete', /events_no_delete/],
  ['ineffective trigger', `
    DROP TRIGGER evidence_items_no_update;
    CREATE TRIGGER evidence_items_no_update BEFORE UPDATE ON evidence_items BEGIN SELECT 1; END;
  `, /evidence_items_no_update/],
  ['missing foreign key', `
    DROP TABLE reminders;
    CREATE TABLE reminders (reminder_id TEXT PRIMARY KEY, task_id TEXT) STRICT;
  `, /reminders/],
  ['missing anchor', 'DELETE FROM operation_receipts', /activate_epoch/, 'ERR_DB_ANCHOR'],
  ['inconsistent anchor', 'UPDATE operation_receipts SET epoch_gen = 2', /Inconsistent activate_epoch/, 'ERR_DB_ANCHOR'],
  ['invalid activation', `UPDATE operation_receipts SET result_json = '{"epoch_gen":1}'`, /activation_id/, 'ERR_DB_ANCHOR'],
  ['orphaned foreign key', `
    PRAGMA foreign_keys = OFF;
    INSERT INTO reminders VALUES ('r', 'xiaolong', 'xiaolong', 'missing', '', '', 'open', NULL, 1, '', '');
  `, /foreign_key_check/],
]) {
  test(`both open modes reject a database with ${problem}`, (t) => {
    const options = generation(t);
    {
      using db = initGenerationDatabase(options);
      db.exec(sql);
    }
    for (const readOnly of [false, true]) {
      assert.throws(() => openExistingDatabase({ ...expected(options), readOnly }).close(),
        { code, message: reason }, `readOnly=${readOnly}`);
    }
  });
}

test('open distinguishes extended SQLite corruption, I/O, permission and programming errors', t => {
  const options = generation(t);
  initGenerationDatabase(options).close();
  for (const [codes, mapped] of [
    [[1, 21, 5, undefined], null],
    [[8, 3, 23, 8 | (4 << 8)], 'ERR_DB_PERMISSION'],
    [[11, 26, 24, 11 | (1 << 8)], 'ERR_DB_CORRUPT'],
    [[10, 14, 10 | (1 << 8), 14 | (2 << 8)], 'ERR_DB_IO'],
  ]) {
    for (const errcode of codes) {
      const cause = Object.assign(new Error('SQLite'), { code: 'ERR_SQLITE_ERROR', errcode });
      const prepare = t.mock.method(DatabaseSync.prototype, 'prepare', () => { throw cause; });
      assert.throws(() => openExistingDatabase(expected(options)).close(),
        error => mapped ? error.code === mapped && error.cause === cause : error === cause);
      prepare.mock.restore();
    }
  }
});

test('quick_check rejects a corrupt freelist in both open modes', (t) => {
  const options = generation(t);
  initGenerationDatabase(options).close();
  const bytes = readFileSync(options.dbPath);
  // SQLite stores the freelist page count at byte offset 36 in the file header.
  bytes.writeUInt32BE(bytes.readUInt32BE(36) + 1, 36);
  writeFileSync(options.dbPath, bytes);
  for (const readOnly of [false, true]) {
    assert.throws(() => openExistingDatabase({ ...expected(options), readOnly }).close(),
      { code: 'ERR_DB_CORRUPT', message: /quick_check/ });
  }
});

test('quick_check rejects a persisted CHECK violation before allowing writes', (t) => {
  const options = generation(t);
  {
    using db = initGenerationDatabase(options);
    db.exec(`
      PRAGMA ignore_check_constraints = ON;
      INSERT INTO reminders VALUES ('r', 'codex', 'xiaolong', NULL, '', '', 'open', NULL, 1, '', '');
    `);
  }
  assert.throws(() => openExistingDatabase(expected(options)).close(), /quick_check/);
});

test('the latest system activation, ordered by commit_seq, determines the generation', (t) => {
  const options = generation(t);
  const activationId = randomUUID();
  {
    using db = initGenerationDatabase(options);
    writeActivateEpochAnchor(db, {
      epochGen: 2, activationId, source: 'restore', backupId: 'backup-1',
      committedAt: '2000-01-01T00:00:00.000Z',
    });
  }
  const { dbPath } = options;
  assert.throws(() => openExistingDatabase(expected(options)).close(), /epoch_gen/);
  assert.throws(() => openExistingDatabase({
    ...expected(options), expectedEpochGen: 2, readOnly: true,
  }).close(), /activation_id/);
  using db = openExistingDatabase({ dbPath, expectedEpochGen: 2 });
  assert.deepEqual(readLatestEpochAnchor(db), {
    epoch_gen: 2, activation_id: activationId, commit_seq: 2,
    source: 'restore', backup_id: 'backup-1', committed_at: '2000-01-01T00:00:00.000Z',
  });
});

function insertTask(db, id) {
  db.prepare(`
    INSERT INTO tasks VALUES (
      ?, 'title', 'requirement', 'criteria', 1, 'codex', 'open', NULL, 1, 1, 'static_artifact', 'now', 'now'
    )
  `).run(id);
}

function insertDelivery(db) {
  insertTask(db, 'task');
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO operation_receipts
      (epoch_gen, actor, channel, op_id, action, request_hash, status_code, result_json, committed_at)
    VALUES (1, 'codex', 'machine', ?, 'deliver', 'hash', 200, '{}', 'now')
  `).run(`OP-1-${randomUUID()}`);
  db.prepare(`
    INSERT INTO events VALUES ('event', 'task', ?, 0, 'delivery', 'codex', 'machine', 'body', '{}', 'now')
  `).run(lastInsertRowid);
}

function insertEvidence(db, id, content) {
  db.prepare(`
    INSERT INTO evidence_items VALUES (
      ?, 'task', 1, 'criteria', 'file', 'now', 'codex', 'target', 'static_artifact', ?, ?, 0, 'now'
    )
  `).run(id, content, createHash('sha256').update(content).digest('hex'));
}

test('events and evidence reject UPDATE, DELETE and implicit deletion through REPLACE', (t) => {
  using db = initGenerationDatabase(generation(t));
  insertDelivery(db);
  insertEvidence(db, 'evidence', 'content');
  for (const [table, field] of [['events', 'body'], ['evidence_items', 'content']]) {
    assert.throws(() => db.exec(`UPDATE ${table} SET ${field} = 'changed'`), /immutable/);
    assert.throws(() => db.exec(`DELETE FROM ${table}`), /immutable/);
    assert.throws(() => db.exec(`INSERT OR REPLACE INTO ${table} SELECT * FROM ${table}`), /immutable/);
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 1);
  }
});

test('a delivery pointer can only reference an event on its own task', (t) => {
  using db = initGenerationDatabase(generation(t));
  insertDelivery(db);
  insertTask(db, 'other');
  const setDelivery = db.prepare("UPDATE tasks SET current_delivery_event_id = 'event' WHERE task_id = ?");
  assert.equal(setDelivery.run('task').changes, 1);
  assert.throws(() => setDelivery.run('other'), /FOREIGN KEY/);
});

test('blocking asks require xiaolong and a unique source event', (t) => {
  using db = initGenerationDatabase(generation(t));
  insertDelivery(db);
  const ask = db.prepare(`
    INSERT INTO asks (ask_id, task_id, kind, severity, raised_by, assigned_to, source_event_id, body, status, created_at)
    VALUES (?, 'task', ?, ?, 'codex', ?, 'event', 'body', 'open', 'now')
  `);
  assert.throws(() => ask.run('a', 'objection', 'normal', 'xiaolong'), /CHECK/);
  assert.throws(() => ask.run('a', 'review_failure', 'blocking', 'zhizhou'), /CHECK/);
  assert.throws(() => ask.run('a', 'question', 'blocking', 'xiaolong'), /CHECK/);
  ask.run('a', 'review_failure', 'blocking', 'xiaolong');
  assert.throws(() => ask.run('b', 'evidence_request', 'normal', 'codex'), /UNIQUE/);
});

test('the 32768-byte evidence limit counts UTF-8 bytes', (t) => {
  using db = initGenerationDatabase(generation(t));
  insertTask(db, 'task');
  const content = '证'.repeat(10922) + 'ab';
  assert.equal(Buffer.byteLength(content), 32768);
  insertEvidence(db, 'fits', content);
  assert.throws(() => insertEvidence(db, 'too-long', content + 'c'), /CHECK/);
});

test('directory locks require an existing directory unless creation is explicit', async t => {
  const root = tempDir(t);
  const dir = join(root, 'missing', 'data');
  await assert.rejects(acquireDirectoryLock(dir).then(lock => lock.release()), { code: 'DATA_DIR_MISSING' });
  assert.equal(existsSync(join(root, 'missing')), false);
  const file = join(root, 'file');
  writeFileSync(file, '');
  await assert.rejects(acquireDirectoryLock(file), { code: 'DATA_DIR_INVALID' });
  const lock = await acquireDirectoryLock(dir, { create: true });
  await lock.release();
  assert.ok(statSync(dir).isDirectory());
});

test('a directory removed or replaced while the pipe binds is rejected before diagnostic writes', async t => {
  const root = tempDir(t);
  const dir = join(root, 'data');
  mkdirSync(dir);
  const listen = Server.prototype.listen;
  for (const code of ['DATA_DIR_MISSING', 'DATA_DIR_INVALID']) {
    const probe = t.mock.method(Server.prototype, 'listen', function (...args) {
      this.prependOnceListener('listening', () => {
        renameSync(dir, join(root, code));
        if (code === 'DATA_DIR_INVALID') {
          mkdirSync(dir);
          writeFileSync(join(dir, '.dragonmailbox.lock'), 'other');
        }
      });
      return listen.apply(this, args);
    });
    await assert.rejects(acquireDirectoryLock(dir).then(lock => lock.release()), { code });
    probe.mock.restore();
    if (code === 'DATA_DIR_MISSING') mkdirSync(dir);
    else assert.equal(readFileSync(join(dir, '.dragonmailbox.lock'), 'utf8'), 'other');
    const next = await acquireDirectoryLock(dir);
    await next.release();
  }
});

test('case and trailing separators resolve to a single exclusive directory lock', async (t) => {
  const dir = join(tempDir(t), 'MixedCase');
  mkdirSync(dir);
  const alias = (process.platform === 'win32' ? dir.toUpperCase() : dir) + sep;
  const attempts = await Promise.allSettled([acquireDirectoryLock(dir), acquireDirectoryLock(alias)]);
  const winners = attempts.filter(attempt => attempt.status === 'fulfilled');
  try {
    assert.equal(winners.length, 1);
    const { reason } = attempts.find(attempt => attempt.status === 'rejected');
    assert.equal(reason.code, 'EDATADIRLOCKED');
    assert.ok(['EADDRINUSE', 'EACCES'].includes(reason.cause.code));
    if (reason.cause.code === 'EACCES') assert.match(reason.message, /EACCES/);

    const lock = winners[0].value;
    const realDir = realpathSync(dir);
    const canonical = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
    const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 32);
    assert.equal(lock.canonicalDir, canonical);
    assert.equal(lock.pipeName, getPipeName(canonical));
    assert.equal(lock.pipeName, String.raw`\\.\pipe\DragonMailbox-lock-${hash}`);
    assert.equal(lock.lockFilePath, join(canonical, '.dragonmailbox.lock'));
    assert.equal(JSON.parse(readFileSync(lock.lockFilePath, 'utf8')).pid, process.pid);
  } finally {
    await Promise.all(winners.map(({ value }) => value.release()));
  }
  const next = await acquireDirectoryLock(alias);
  await Promise.all([next.release(), next.release()]);
  assert.equal(existsSync(next.lockFilePath), false);
});

async function assertLocked(dir) {
  await assert.rejects(acquireDirectoryLock(dir).then(lock => lock.release()), { code: 'EDATADIRLOCKED' });
}

test('an unwritable diagnostic file does not interfere with the pipe lock', async (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, '.dragonmailbox.lock'));
  const lock = await acquireDirectoryLock(dir);
  try {
    await assertLocked(dir);
  } finally {
    await lock.release();
  }
});

test('SIGKILL releases a child process lock despite the stale diagnostic file', async (t) => {
  const dir = tempDir(t);
  const moduleUrl = new URL('../src/core/database.mjs', import.meta.url);
  const program = `
    import { acquireDirectoryLock } from ${JSON.stringify(moduleUrl.href)};
    const lock = await acquireDirectoryLock(process.argv[1]);
    process.send(lock.pipeName);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', program, dir], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  const lockFile = join(dir, '.dragonmailbox.lock');
  try {
    const ready = once(child, 'message', { signal: AbortSignal.timeout(10000) });
    const [pipeName] = await Promise.race([ready, exited]);
    assert.equal(typeof pipeName, 'string', 'child exited before acquiring the lock');
    await assertLocked(dir);
    assert.ok(child.kill('SIGKILL'));
    const [, signal] = await exited;
    assert.equal(signal, 'SIGKILL');
    assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).pid, child.pid);

    const lock = await acquireDirectoryLock(dir);
    try {
      assert.equal(lock.pipeName, pipeName);
      assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).pid, process.pid);
    } finally {
      await lock.release();
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  }
});
