import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readEpochMarker, validBriefings } from '../shared/briefing.mjs';
import { MailboxError, normalizeOperation, validateContext } from '../shared/protocol.mjs';
import {
  acquireDirectoryLock, getEpochMarkerPath, getGenerationDbPath, initGenerationDatabase,
  openExistingDatabase, readLatestEpochAnchor,
} from './database.mjs';
import { applyNormalizedInTransaction } from './operations.mjs';
import { createBriefingPublisher, renameWithRetry, writeAtomic } from './publisher.mjs';
import { captureBriefing, getEvidenceItem, getReceiptByOpId, getTaskDetail } from './queries.mjs';
import {
  createOnlineBackup, recoverPendingRestoreIfAny, restoreGenerationFromBackup, writeEpochMarkerAtomic,
} from './recovery.mjs';

function notFound(error) {
  if (error.code !== 'ENOENT') throw error;
  return null;
}

function initPendingPath(dataDir) {
  return join(dataDir, 'init_pending.json');
}

async function readInitPending(dataDir) {
  const bytes = await fs.readFile(initPendingPath(dataDir)).catch(notFound);
  if (!bytes) return null;
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!Number.isSafeInteger(parsed?.epoch_gen) || parsed.epoch_gen < 1
      || typeof parsed.activation_id !== 'string' || !parsed.activation_id.trim()) {
    throw new Error('Invalid init_pending.json');
  }
  return parsed;
}

async function assertDbNotBehindBriefings(dataDir, db, epochGen, activationId) {
  const { commit_seq } = db.prepare('SELECT coalesce(max(commit_seq), 0) AS commit_seq FROM operation_receipts').get();
  try {
    for await (const { briefing } of validBriefings(dataDir, { epoch_gen: epochGen, activation_id: activationId })) {
      if (briefing.commit_seq > commit_seq) {
        const err = new Error(
          `Database commit_seq (${commit_seq}) regressed behind valid briefing (${briefing.commit_seq})`,
        );
        err.code = 'ERR_DB_BEHIND_BRIEFING';
        throw err;
      }
      break;
    }
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
}

export async function initDatabase({ dataDir, epochGen, activationId, crashHook }) {
  const lock = await acquireDirectoryLock(dataDir);
  try {
    if (await fs.lstat(getEpochMarkerPath(dataDir)).catch(notFound)) throw new Error('epoch_gen.json already exists');
    const pending = await readInitPending(dataDir);
    let resolvedEpochGen;
    let resolvedActivationId;
    if (pending) {
      if (epochGen !== undefined && epochGen !== pending.epoch_gen) {
        throw new Error('Pending initialization epoch_gen mismatch');
      }
      if (activationId !== undefined && activationId !== pending.activation_id) {
        throw new Error('Pending initialization activation_id mismatch');
      }
      resolvedEpochGen = pending.epoch_gen;
      resolvedActivationId = pending.activation_id;
    } else {
      const generations = await fs.readdir(join(dataDir, 'generations')).catch(notFound);
      if (generations?.some(name => /^[1-9]\d*(?:\.failed\..*)?$/.test(name))) {
        throw new Error('Database generation already exists');
      }
      resolvedEpochGen = epochGen ?? 1;
      resolvedActivationId = activationId ?? randomUUID();
      if (!Number.isSafeInteger(resolvedEpochGen) || resolvedEpochGen < 1) {
        throw new RangeError('epoch_gen must be a positive safe integer');
      }
      if (typeof resolvedActivationId !== 'string' || !resolvedActivationId.trim()) {
        throw new TypeError('activation_id must be a non-empty string');
      }
      await writeAtomic(initPendingPath(dataDir), JSON.stringify({
        epoch_gen: resolvedEpochGen, activation_id: resolvedActivationId,
      }));
      await crashHook?.('after_init_pending');
    }

    const dbPath = getGenerationDbPath(dataDir, resolvedEpochGen);
    const genDir = dirname(dbPath);
    let db;
    let commitSeq;
    const existingDir = await fs.lstat(genDir).catch(notFound);
    if (existingDir) {
      if (!pending || !existingDir.isDirectory()) throw new Error('Database generation already exists');
      let reusable = false;
      try {
        const probe = openExistingDatabase({
          dbPath, expectedEpochGen: resolvedEpochGen, expectedActivationId: resolvedActivationId,
        });
        const anchor = readLatestEpochAnchor(probe);
        if (anchor?.source !== 'init') {
          probe.close();
          throw new Error('Unexpected non-init generation anchor');
        }
        db = probe;
        commitSeq = db.prepare('SELECT max(commit_seq) AS commit_seq FROM operation_receipts').get().commit_seq;
        reusable = true;
      } catch (probeError) {
        if (probeError.message === 'Unexpected non-init generation anchor') throw probeError;
        // Quarantine an incomplete database left behind by an interrupted initialization.
        await renameWithRetry(genDir, genDir + '.failed.' + randomUUID());
      }
      if (!reusable) {
        db = initGenerationDatabase({ dbPath, epochGen: resolvedEpochGen, activationId: resolvedActivationId });
        commitSeq = db.prepare('SELECT max(commit_seq) AS commit_seq FROM operation_receipts').get().commit_seq;
      }
    } else {
      db = initGenerationDatabase({ dbPath, epochGen: resolvedEpochGen, activationId: resolvedActivationId });
      commitSeq = db.prepare('SELECT max(commit_seq) AS commit_seq FROM operation_receipts').get().commit_seq;
    }

    try {
      await crashHook?.('after_init_db');
      await writeEpochMarkerAtomic(dataDir, {
        state: 'active', epoch_gen: resolvedEpochGen, activation_id: resolvedActivationId,
      });
      await fs.unlink(initPendingPath(dataDir)).catch(() => {});
      const options = { dataDir, epochGen: resolvedEpochGen, activationId: resolvedActivationId };
      const publisher = createBriefingPublisher({ ...options, capture: () => captureBriefing(db, options) });
      let briefingSynced = false;
      try {
        const published = await publisher.publishNow();
        commitSeq = published.commit_seq;
        briefingSynced = true;
      } catch (error) {
        if (error?.code === 'ERR_DB_BEHIND_BRIEFING') throw error;
      } finally {
        await publisher.close();
      }
      return {
        ...options, commitSeq, briefingSynced, briefingLagging: !briefingSynced,
      };
    } finally {
      db.close();
    }
  } finally {
    await lock.release();
  }
}

export async function restoreDatabase({ dataDir, backupId }) {
  const lock = await acquireDirectoryLock(dataDir);
  try {
    return await restoreGenerationFromBackup({ dataDir, backupId });
  } finally {
    await lock.release();
  }
}

export async function openMailbox({ dataDir, publishWaitMs = 200, keepBriefings = 3 }) {
  const lock = await acquireDirectoryLock(dataDir);
  let db, publisher, closing;
  let writes = Promise.resolve();
  let backups = Promise.resolve();

  async function shutdown() {
    try {
      await Promise.all([writes, backups]);
      await publisher?.close();
    } finally {
      try {
        db?.close();
      } finally {
        await lock.release();
      }
    }
  }

  function ensureOpen() {
    if (closing) throw new MailboxError(503, 'MAILBOX_CLOSING', '信箱正在关闭。');
  }

  try {
    if (!Number.isFinite(publishWaitMs) || publishWaitMs < 0 || publishWaitMs > 2 ** 31 - 1) {
      throw new RangeError('Invalid publishWaitMs');
    }
    await recoverPendingRestoreIfAny({ dataDir });
    const { state, epoch_gen: epochGen, activation_id: activationId } = await readEpochMarker(dataDir);
    if (state !== 'active') throw new Error('Database is not active');
    await fs.unlink(initPendingPath(dataDir)).catch(() => {});
    const dbPath = getGenerationDbPath(dataDir, epochGen);
    const options = { dataDir, epochGen, activationId, dbPath };
    db = openExistingDatabase({
      dbPath, expectedEpochGen: epochGen, expectedActivationId: activationId,
    });
    await assertDbNotBehindBriefings(dataDir, db, epochGen, activationId);
    const capture = () => captureBriefing(db, options);
    publisher = createBriefingPublisher({ ...options, capture, keepCount: keepBriefings });
    try {
      await publisher.publishNow();
    } catch (error) {
      if (error?.code === 'ERR_DB_BEHIND_BRIEFING') throw error;
      // Do not close a healthy database when startup briefing publishing hits a disk I/O error.
    }

    return Object.freeze({
      async applyOperation(ctx, op) {
        ensureOpen();
        // Validate and freeze caller inputs synchronously before queueing so later
        // caller-side mutations cannot overwrite queued operations.
        const identity = validateContext(ctx);
        const normalizedOp = normalizeOperation(op);
        const commit = writes.then(() => applyNormalizedInTransaction(db, identity, normalizedOp, { epochGen }));
        // Only the transaction owns the write queue. A rejection must not poison later writes.
        writes = commit.catch(() => {});
        const result = await commit;
        const target = { epoch_gen: epochGen, commit_seq: result.commit_seq };
        if (!result.deduplicated) publisher.request(target);
        const publication = await publisher.waitUntil(target, result.deduplicated ? 0 : publishWaitMs);
        return {
          ...result, briefing_synced: publication.synced, briefing_lagging: publication.lagging,
          briefing_last_published: publication.lastPublished,
        };
      },
      getReceipt(ctx, opId) {
        ensureOpen();
        return getReceiptByOpId(db, ctx, opId, epochGen);
      },
      getTask(ctx, taskId) {
        ensureOpen();
        validateContext(ctx);
        return getTaskDetail(db, taskId);
      },
      getEvidence(ctx, evidenceId) {
        ensureOpen();
        validateContext(ctx);
        return getEvidenceItem(db, evidenceId);
      },
      getBriefing(ctx) {
        ensureOpen();
        validateContext(ctx);
        return capture();
      },
      async backup() {
        ensureOpen();
        const pending = backups.then(() => createOnlineBackup(db, options));
        backups = pending.catch(() => {});
        return pending;
      },
      close() {
        return closing ??= shutdown();
      },
    });
  } catch (error) {
    await shutdown();
    throw error;
  }
}
