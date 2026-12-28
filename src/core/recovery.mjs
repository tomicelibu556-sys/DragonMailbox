import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { backup } from 'node:sqlite';
import { readEpochMarker, validateEpochMarker } from '../shared/briefing.mjs';
import {
  getEpochMarkerPath, getGenerationDbPath, openExistingDatabase, readLatestEpochAnchor, writeActivateEpochAnchor,
} from './database.mjs';
import { createBriefingPublisher, renameWithRetry, writeAtomic } from './publisher.mjs';
import { captureBriefing } from './queries.mjs';

export async function writeEpochMarkerAtomic(dataDir, marker) {
  await writeAtomic(getEpochMarkerPath(dataDir), JSON.stringify(validateEpochMarker(marker)));
}

function restoreError(message) {
  return Object.assign(new Error(message), { code: 'ERR_RESTORE_FAILED' });
}

function backupPaths(dataDir, backupId) {
  if (typeof backupId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(backupId)) {
    throw new Error('Invalid backup_id');
  }
  const base = join(dataDir, 'backups', 'backup.' + backupId);
  return { backupPath: base + '.db', manifestPath: base + '.json' };
}

async function fileDigest(filePath) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(filePath)) hash.update(bytes);
  return hash.digest('hex');
}

function inspectDatabase(db) {
  // openExistingDatabase has already checked foreign keys and the expected activation.
  const { integrity_check } = db.prepare('PRAGMA integrity_check').get();
  if (integrity_check !== 'ok') {
    throw Object.assign(new Error('integrity_check failed: ' + integrity_check), { code: 'ERR_DB_CORRUPT' });
  }
  const anchor = readLatestEpochAnchor(db);
  const { commit_seq } = db.prepare('SELECT max(commit_seq) AS commit_seq FROM operation_receipts').get();
  return { anchor, commit_seq, integrity_check };
}

function inspectBackup(backupPath, epochGen, activationId) {
  if (typeof activationId !== 'string' || !activationId.trim()) throw new Error('Missing backup activation_id');
  using db = openExistingDatabase({
    dbPath: backupPath, readOnly: true, expectedEpochGen: epochGen, expectedActivationId: activationId,
  });
  const { anchor, commit_seq, integrity_check } = inspectDatabase(db);
  return {
    epoch_gen: anchor.epoch_gen, activation_id: anchor.activation_id, commit_seq,
    integrity_check, foreign_key_check: [],
  };
}

export async function createOnlineBackup(db, { dataDir, epochGen, activationId, dbPath } = {}) {
  const backupId = randomUUID();
  const { backupPath, manifestPath } = backupPaths(dataDir, backupId);
  await fs.mkdir(join(dataDir, 'backups'), { recursive: true, mode: 0o700 });
  const tempPath = backupPath + '.tmp';
  const sourcePath = dbPath ?? (typeof db?.location === 'function' ? db.location() : null);
  try {
    if (sourcePath) {
      // Use a dedicated read-only SQLite connection so async backup() never shares
      // a handle with concurrent BEGIN IMMEDIATE writes on the live connection.
      using sourceDb = openExistingDatabase({
        dbPath: sourcePath, readOnly: true, expectedEpochGen: epochGen, expectedActivationId: activationId,
      });
      await backup(sourceDb, tempPath);
    } else {
      await backup(db, tempPath);
    }
    await renameWithRetry(tempPath, backupPath);
    // Inspect and publish manifest inside the same failure-cleanup scope so a failed
    // verification or manifest write never leaves an orphaned .db copy behind.
    const inspected = inspectBackup(backupPath, epochGen, activationId);
    const manifest = {
      backup_id: backupId, created_at: new Date().toISOString(), ...inspected, sha256: await fileDigest(backupPath),
    };
    await writeAtomic(manifestPath, JSON.stringify(manifest));
    return { backupId, backupPath, manifestPath, manifest };
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    await fs.unlink(backupPath).catch(() => {});
    throw error;
  }
}

async function readManifest(manifestPath, backupId) {
  const bytes = await fs.readFile(manifestPath);
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (manifest?.backup_id !== backupId || !Number.isSafeInteger(manifest.epoch_gen) || manifest.epoch_gen < 1
      || !Number.isSafeInteger(manifest.commit_seq) || manifest.commit_seq < 1
      || typeof manifest.activation_id !== 'string' || !manifest.activation_id.trim()
      || typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
    throw restoreError('Invalid backup manifest');
  }
  return manifest;
}

export async function listBackups(dataDir) {
  const dir = join(dataDir, 'backups');
  let names;
  try {
    names = new Set(await fs.readdir(dir));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const manifests = [];
  for (const name of names) {
    const match = /^backup\.([A-Za-z0-9_-]{1,128})\.json$/.exec(name);
    if (!match || !names.has('backup.' + match[1] + '.db')) continue;
    const manifest = await readManifest(join(dir, name), match[1]).catch(() => null);
    if (manifest) manifests.push(manifest);
  }
  return manifests.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

export async function verifyBackupFile(backupPath, manifest) {
  if (!(await fs.lstat(backupPath)).isFile()) throw restoreError('Backup is not a regular file');
  if (await fileDigest(backupPath) !== manifest.sha256) throw restoreError('Backup SHA-256 mismatch');
  const inspected = inspectBackup(backupPath, manifest.epoch_gen, manifest.activation_id);
  if (inspected.commit_seq !== manifest.commit_seq) throw restoreError('Backup commit_seq mismatch');
  return inspected;
}

async function copyGeneration(backupPath, dbPath, expectedHash, crashHook) {
  const hash = createHash('sha256');
  const file = await fs.open(dbPath, 'wx', 0o600);
  try {
    let first = true;
    for await (const chunk of createReadStream(backupPath)) {
      await file.writeFile(chunk);
      hash.update(chunk);
      if (first) await crashHook?.('during_copy');
      first = false;
    }
    await file.sync();
  } finally {
    await file.close();
  }
  if (hash.digest('hex') !== expectedHash) throw restoreError('Backup SHA-256 changed during restore');
}

async function statIfPresent(path) {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function hasCommittedGeneration(dbPath, epochGen, backupPath, manifest) {
  const file = await statIfPresent(dbPath);
  if (!file) return false;
  if (!file.isFile()) throw restoreError('Unexpected generation database path');
  if (!file.size) return false;
  try {
    // A committed anchor may still live only in this generation's WAL.
    using db = openExistingDatabase({ dbPath, expectedEpochGen: epochGen, readOnly: true });
    return true;
  } catch (error) {
    const sqliteError = error.code === 'ERR_SQLITE_ERROR'
      || ((error.code === 'ERR_DB_CORRUPT' || error.code === 'ERR_DB_IO') && error.cause?.code === 'ERR_SQLITE_ERROR');
    if (sqliteError && file.size < (await fs.stat(backupPath)).size) return false;
    if (error.code === 'ERR_DB_IO') throw error;
    // The copy finished, but activation might not have committed. Only the
    // original backup's anchor permits rebuilding an otherwise complete file.
    using copy = openExistingDatabase({
      dbPath, readOnly: true, expectedEpochGen: manifest.epoch_gen, expectedActivationId: manifest.activation_id,
    });
    return false;
  }
}

async function activateCopy(dbPath, manifest, epochGen, activationId, crashHook) {
  using db = openExistingDatabase({
    dbPath, expectedEpochGen: manifest.epoch_gen, expectedActivationId: manifest.activation_id,
  });
  db.exec('BEGIN IMMEDIATE');
  try {
    writeActivateEpochAnchor(db, { epochGen, activationId, source: 'restore', backupId: manifest.backup_id });
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  await crashHook?.('after_anchor');
}

// Both maintenance and startup hold the directory pipe lock throughout this transition.
export async function restoreGenerationFromBackup({ dataDir, backupId, resume = false, crashHook }) {
  const marker = await readEpochMarker(dataDir);
  const pending = marker.state === 'restoring';
  if (resume && !pending) throw restoreError('No pending restore');
  if (pending) {
    if (backupId !== undefined && marker.backup_id !== backupId) throw restoreError('Pending restore backup_id mismatch');
    backupId = marker.backup_id;
  }
  const { backupPath, manifestPath } = backupPaths(dataDir, backupId);
  const manifest = await readManifest(manifestPath, backupId);
  if (pending && marker.backup_sha256 !== manifest.sha256) throw restoreError('Pending restore SHA-256 mismatch');
  const previousGen = pending ? marker.previous_gen : marker.epoch_gen;
  if (manifest.epoch_gen > previousGen) throw restoreError('Cannot restore from a future epoch');
  await verifyBackupFile(backupPath, manifest);

  const epochGen = previousGen + 1;
  const activationId = pending ? marker.activation_id : randomUUID();
  const dbPath = getGenerationDbPath(dataDir, epochGen);
  const dir = dirname(dbPath);
  const existing = await statIfPresent(dir);
  if (existing && (!pending || !existing.isDirectory())) throw restoreError('Generation directory already exists');
  if (!pending) {
    await writeEpochMarkerAtomic(dataDir, {
      state: 'restoring', epoch_gen: epochGen, activation_id: activationId, previous_gen: previousGen,
      backup_id: backupId, backup_sha256: manifest.sha256,
    });
    await crashHook?.('after_restoring');
  }

  if (!existing || !(await hasCommittedGeneration(dbPath, epochGen, backupPath, manifest))) {
    if (existing) await renameWithRetry(dir, dir + '.failed.' + randomUUID());
    await fs.mkdir(dirname(dir), { recursive: true, mode: 0o700 });
    await fs.mkdir(dir, { mode: 0o700 });
    await copyGeneration(backupPath, dbPath, manifest.sha256, crashHook);
    await activateCopy(dbPath, manifest, epochGen, activationId, crashHook);
  }

  using db = openExistingDatabase({ dbPath, expectedEpochGen: epochGen, expectedActivationId: activationId });
  const { anchor, commit_seq } = inspectDatabase(db);
  if (anchor.source !== 'restore' || anchor.backup_id !== backupId || anchor.commit_seq !== commit_seq) {
    throw restoreError('Unexpected restore activation anchor');
  }
  await writeEpochMarkerAtomic(dataDir, { state: 'active', epoch_gen: epochGen, activation_id: activationId });
  await crashHook?.('after_active');
  const publisher = createBriefingPublisher({
    dataDir, epochGen, activationId, capture: () => captureBriefing(db, { epochGen, activationId }),
  });
  let briefingSynced = false;
  try {
    await publisher.publishNow();
    briefingSynced = true;
  } catch (error) {
    if (error?.code === 'ERR_DB_BEHIND_BRIEFING') throw error;
    // The new generation is already active; do not fail restore on briefing I/O errors
    // (which would tempt callers into restoring again and burning another generation).
  } finally {
    await publisher.close();
  }
  return {
    dataDir, epochGen, activationId, commitSeq: commit_seq, backupId,
    briefingSynced, briefingLagging: !briefingSynced,
  };
}

export async function recoverPendingRestoreIfAny({ dataDir, crashHook }) {
  const marker = await readEpochMarker(dataDir);
  if (marker.state === 'active') return null;
  return restoreGenerationFromBackup({ dataDir, backupId: marker.backup_id, resume: true, crashHook });
}
