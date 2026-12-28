import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readEpochMarker, validBriefings } from '../shared/briefing.mjs';
import { MailboxError, normalizeOperation, validateContext } from '../shared/protocol.mjs';
import {
  acquireDirectoryLock, classifySqliteError, getEpochMarkerPath, getGenerationDbPath, initGenerationDatabase,
  openExistingDatabase, readLatestEpochAnchor,
} from './database.mjs';
import { applyNormalizedInTransaction } from './operations.mjs';
import { createBriefingPublisher, renameWithRetry, writeAtomic } from './publisher.mjs';
import {
  captureBriefing, captureInbox, getEvidenceItem, getReceiptByOpId, getReminder, getTaskDetail, getWebTaskDetail,
  listReceipts, listReminders, listTasks,
} from './queries.mjs';
import {
  createOnlineBackup, recoverPendingRestoreIfAny, restoreGenerationFromBackup, writeEpochMarkerAtomic,
} from './recovery.mjs';

function notFound(error) {
  if (error.code !== 'ENOENT') throw error;
  return null;
}

function requireXiaolongWeb(ctx) {
  const { actor, channel } = validateContext(ctx);
  if (actor !== 'xiaolong' || channel !== 'web') {
    throw new MailboxError(403, 'FORBIDDEN', '仅小龙可通过网页读取首页和任务详情。');
  }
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
  const lock = await acquireDirectoryLock(dataDir, { create: true });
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
    const existingDir = await fs.lstat(genDir).catch(notFound);
    if (existingDir) {
      if (!pending || !existingDir.isDirectory()) throw new Error('Database generation already exists');
      try {
        db = openExistingDatabase({
          dbPath, expectedEpochGen: resolvedEpochGen, expectedActivationId: resolvedActivationId,
        });
      } catch (error) {
        if (!['ERR_DB_MISSING', 'ERR_DB_CORRUPT', 'ERR_DB_SCHEMA', 'ERR_DB_ANCHOR'].includes(error.code)) throw error;
        // Only a proven missing or invalid generation can be replaced. I/O failures must propagate.
        await renameWithRetry(genDir, genDir + '.failed.' + randomUUID());
      }
    }

    db ??= initGenerationDatabase({ dbPath, epochGen: resolvedEpochGen, activationId: resolvedActivationId });
    try {
      let commitSeq;
      try {
        if (existingDir && readLatestEpochAnchor(db)?.source !== 'init') {
          throw Object.assign(new Error('Unexpected non-init generation anchor'), { code: 'ERR_DB_ANCHOR' });
        }
        commitSeq = db.prepare('SELECT max(commit_seq) AS commit_seq FROM operation_receipts').get().commit_seq;
      } catch (error) {
        throw classifySqliteError(error);
      }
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

export async function backupOffline({ dataDir }) {
  const lock = await acquireDirectoryLock(dataDir);
  try {
    const { state, epoch_gen: epochGen, activation_id: activationId } = await readEpochMarker(dataDir);
    if (state === 'restoring') {
      throw Object.assign(new Error('数据库正在恢复，无法离线备份。'), { code: 'ERR_RESTORE_IN_PROGRESS' });
    }
    const dbPath = getGenerationDbPath(dataDir, epochGen);
    using db = openExistingDatabase({
      dbPath, expectedEpochGen: epochGen, expectedActivationId: activationId, readOnly: true,
    });
    await assertDbNotBehindBriefings(dataDir, db, epochGen, activationId);
    return await createOnlineBackup(db, { dataDir, epochGen, activationId, dbPath });
  } finally {
    await lock.release();
  }
}

export function openMailbox(options) {
  return openWithLock(options, false);
}

export function openMailboxForServer(options) {
  return openWithLock(options, true);
}

const faultMessages = Object.freeze({
  ERR_EPOCH_MARKER: '恢复代次标记缺失或无效。',
  ERR_RESTORE_FAILED: '数据库恢复未完成。',
  ERR_DB_MISSING: '当前代次的数据库文件缺失。',
  ERR_DB_CORRUPT: '当前数据库格式无效或未通过完整性检查。',
  ERR_DB_SCHEMA: '当前数据库结构不符合要求。',
  ERR_DB_ANCHOR: '数据库激活记录缺失或与当前代次不符。',
  ERR_DB_BEHIND_BRIEFING: '当前数据库的提交记录落后于历史摘要。',
});

async function startupFault(error, marker, dataDir) {
  const code = error?.code;
  if (Object.hasOwn(faultMessages, code)) return code;
  // Only interpret file and decoding failures while reading the marker or resuming recovery.
  if (marker?.state === 'active') return null;
  if (code === 'ENOENT') {
    const directory = await fs.lstat(dataDir).catch(notFound);
    if (!directory) {
      throw Object.assign(new Error('Data directory missing', { cause: error }), { code: 'DATA_DIR_MISSING' });
    }
    if (!directory.isDirectory()) {
      throw Object.assign(new Error('Data path is not a directory', { cause: error }), { code: 'DATA_DIR_INVALID' });
    }
  }
  if (error instanceof SyntaxError || ['ENOENT', 'ENOTDIR', 'EISDIR', 'ERR_ENCODING_INVALID_ENCODED_DATA'].includes(code)) {
    return marker ? 'ERR_RESTORE_FAILED' : 'ERR_EPOCH_MARKER';
  }
  if (marker && ['ENOSPC', 'EIO', 'EBUSY', 'EEXIST', 'EROFS'].includes(code)) {
    return 'ERR_RESTORE_FAILED';
  }
  return null;
}

async function openWithLock({ dataDir, publishWaitMs = 200, keepBriefings = 3 }, forServer) {
  if (!Number.isFinite(publishWaitMs) || publishWaitMs < 0 || publishWaitMs > 2 ** 31 - 1) {
    throw new RangeError('Invalid publishWaitMs');
  }
  if (!Number.isSafeInteger(keepBriefings) || keepBriefings < 1) throw new RangeError('Invalid keepBriefings');
  const lock = await acquireDirectoryLock(dataDir);
  let marker, db, publisher, closing;
  let writes = Promise.resolve();
  let backups = Promise.resolve();

  async function closeResources() {
    try {
      await Promise.all([writes, backups]);
      await publisher?.close();
    } finally {
      db?.close();
    }
  }

  function ensureOpen() {
    if (closing) throw new MailboxError(503, 'MAILBOX_CLOSING', '信箱正在关闭。');
  }

  try {
    marker = await readEpochMarker(dataDir);
    if (marker.state === 'restoring') {
      await recoverPendingRestoreIfAny({ dataDir });
      marker = await readEpochMarker(dataDir);
    }
    if (marker.state !== 'active') throw Object.assign(new Error('Database is not active'), { code: 'ERR_EPOCH_MARKER' });
    const { epoch_gen: epochGen, activation_id: activationId } = marker;
    await fs.unlink(initPendingPath(dataDir)).catch(notFound);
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
      // Briefing I/O failures can lag behind a healthy database.
      if (!['ENOSPC', 'EDQUOT', 'EIO', 'EBUSY', 'EROFS', 'ENOENT', 'ENOTDIR', 'EISDIR'].includes(error?.code)) {
        throw error;
      }
    }

    return Object.freeze({
      mode: 'active', epochGen, activationId,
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
      listReceipts(ctx, opts) {
        ensureOpen();
        return listReceipts(db, ctx, opts);
      },
      getTask(ctx, taskId, opts) {
        ensureOpen();
        const { channel } = validateContext(ctx);
        return getTaskDetail(db, taskId, opts, channel === 'machine' ? 1536 * 1024 : Infinity);
      },
      listTasks(ctx, opts) {
        ensureOpen();
        return listTasks(db, ctx, opts, options);
      },
      listReminders(ctx, opts) {
        ensureOpen();
        return listReminders(db, ctx, opts, options);
      },
      getReminder(ctx, reminderId) {
        ensureOpen();
        return getReminder(db, ctx, reminderId);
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
      getInbox(ctx, opts) {
        ensureOpen();
        requireXiaolongWeb(ctx);
        return captureInbox(db, opts);
      },
      getWebTaskDetail(ctx, taskId, opts) {
        ensureOpen();
        requireXiaolongWeb(ctx);
        return getWebTaskDetail(db, taskId, opts);
      },
      async backup() {
        ensureOpen();
        const pending = backups.then(() => createOnlineBackup(db, options));
        backups = pending.catch(() => {});
        return pending;
      },
      close() {
        return closing ??= closeResources().finally(lock.release);
      },
    });
  } catch (cause) {
    try {
      await closeResources();
      const error = classifySqliteError(cause);
      const faultCode = forServer && await startupFault(error, marker, dataDir);
      if (!faultCode) throw error;
      return Object.freeze({
        mode: 'degraded', dataDir, epochGen: null, activationId: null,
        faultCode, faultMessage: faultMessages[faultCode], close: lock.release,
      });
    } catch (failure) {
      await lock.release();
      throw failure;
    }
  }
}
