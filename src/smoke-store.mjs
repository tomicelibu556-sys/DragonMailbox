import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) throw new Error('无法解析信箱存储文件，已停止写入。');
    throw error;
  }
}

async function replaceJson(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value) + '\n', 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }

    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temp, path);
        return;
      } catch (error) {
        if (attempt >= 4 || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
        await delay(25 * 2 ** attempt);
      }
    }
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

function payloadHash({ kind, title, body }) {
  return createHash('sha256').update(JSON.stringify({ kind, title, body })).digest('hex');
}

function validGeneration(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function acquireDirectoryLock(lockPath, ownerId) {
  const payload = JSON.stringify({
    pid: process.pid, owner_id: ownerId, created_at: new Date().toISOString(),
  }) + '\n';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fh = await open(lockPath, 'wx', 0o600);
      try {
        await fh.writeFile(payload, 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await readJson(lockPath).catch(() => undefined);
      if (existing && isPidAlive(existing.pid)) {
        const busy = new Error('数据目录正被另一个 DragonMailbox 实例占用，已停止启动。');
        busy.code = 'EDATADIRLOCKED';
        throw busy;
      }
      // Atomically claim a stale lock left behind by a crashed process before retrying.
      const stale = `${lockPath}.stale.${randomUUID()}`;
      try {
        await rename(lockPath, stale);
        await unlink(stale).catch(() => {});
      } catch (reclaimError) {
        if (reclaimError.code !== 'ENOENT') {
          const busy = new Error('数据目录锁正被其他进程竞争，已停止启动。');
          busy.code = 'EDATADIRLOCKED';
          throw busy;
        }
      }
    }
  }
  const busy = new Error('无法获取数据目录独占锁，已停止启动。');
  busy.code = 'EDATADIRLOCKED';
  throw busy;
}

async function releaseDirectoryLock(lockPath, ownerId) {
  const existing = await readJson(lockPath).catch(() => undefined);
  if (existing && existing.owner_id !== ownerId) return;
  await unlink(lockPath).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

// Each operation in this prototype creates exactly one item and one receipt.
function validateSnapshot(snapshot) {
  const { items, receipts } = snapshot ?? {};
  if (!Array.isArray(items) || !Array.isArray(receipts) || items.length !== receipts.length) {
    throw new Error('信箱存储结构损坏，已停止写入。');
  }
  const seen = new Set();
  for (const [index, receipt] of receipts.entries()) {
    const item = items[index];
    if (!item || !receipt || typeof receipt.op_id !== 'string' || seen.has(receipt.op_id)
        || receipt.op_id !== item.op_id || receipt.item_id !== item.item_id
        || receipt.kind !== item.kind || !validGeneration(receipt.epoch_gen)
        || receipt.payload_hash !== payloadHash(item)) {
      throw new Error('条目与回执不一致，已停止写入。');
    }
    seen.add(receipt.op_id);
  }
}

export function createSmokeStore({ dataDir, epochGen: override } = {}) {
  const path = join(dataDir, 'smoke-store.json');
  const previous = join(dataDir, 'smoke-store.prev.json');
  const generation = join(dataDir, 'epoch_gen.json');
  const lockPath = join(dataDir, '.dragonmailbox.lock');
  const lockOwnerId = randomUUID();
  let locked = false;
  let snapshot;
  let epochGen;
  let pending = Promise.resolve();

  async function init() {
    if (snapshot) return epochGen;
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await acquireDirectoryLock(lockPath, lockOwnerId);
    locked = true;
    try {
      const saved = await readJson(path);
      const marker = await readJson(generation);
      // A previous version can lack the last receipt. Never silently roll back a
      // missing primary and allow an already committed operation to run again.
      if (saved === undefined && (marker !== undefined || await readJson(previous) !== undefined)) {
        throw new Error('信箱主文件缺失，已停止写入。');
      }
      if (saved !== undefined && marker === undefined) {
        throw new Error('信箱恢复代次标记缺失，已停止写入。');
      }
      const initial = saved === undefined ? { items: [], receipts: [] } : saved;
      validateSnapshot(initial);
      if (override !== undefined && !validGeneration(override)) {
        throw new Error('指定的恢复代次必须是正安全整数。');
      }
      if (marker !== undefined && !validGeneration(marker.epoch_gen)) {
        throw new Error('信箱恢复代次标记无效，已停止写入。');
      }
      const savedGen = marker?.epoch_gen;
      if (savedGen !== undefined && override !== undefined && override < savedGen) {
        throw new Error(`拒绝将恢复代次从 ${savedGen} 回滚到 ${override}。`);
      }
      const current = override ?? savedGen ?? 1;
      if (saved === undefined) await replaceJson(path, initial);
      if (savedGen !== current) await replaceJson(generation, { epoch_gen: current });
      snapshot = initial;
      epochGen = current;
      return epochGen;
    } catch (error) {
      locked = false;
      await releaseDirectoryLock(lockPath, lockOwnerId).catch(() => {});
      throw error;
    }
  }

  async function close() {
    if (!locked) return;
    locked = false;
    await releaseDirectoryLock(lockPath, lockOwnerId);
  }

  function listItems() {
    return snapshot.items.toReversed().map((item) => ({ ...item }));
  }

  function receiptAt(index) {
    const { title, body } = snapshot.items[index];
    return { ...snapshot.receipts[index], title, body };
  }

  function listReceipts(limit = 10) {
    const count = Math.min(limit, snapshot.receipts.length);
    return Array.from({ length: count }, (_, i) => receiptAt(snapshot.receipts.length - i - 1));
  }

  function getReceipt(opId) {
    const index = snapshot.receipts.findIndex((receipt) => receipt.op_id === opId);
    return index < 0 ? undefined : receiptAt(index);
  }

  async function commit({ opId, kind, title = '', body, epochGen: submittedGen }) {
    if (String(submittedGen) !== String(epochGen)) throw new Error('恢复代次不匹配。');
    const normalizedBody = body.replace(/\r\n?/g, '\n');
    if (normalizedBody.trim().length === 0) throw new Error('正文不能为空。');
    // Preserve meaningful leading/trailing indentation and blank lines in body.
    const payload = { kind, title: title.trim(), body: normalizedBody };
    const hash = payloadHash(payload);
    const existing = getReceipt(opId);
    if (existing) {
      return { outcome: existing.payload_hash === hash ? 'dedup' : 'conflict', receipt: existing };
    }

    const itemId = `${kind === 'task' ? 'T' : 'R'}-${String(snapshot.items.length + 1).padStart(6, '0')}`;
    const now = new Date().toISOString();
    const item = { item_id: itemId, op_id: opId, ...payload, created_at: now };
    const receipt = {
      op_id: opId, item_id: itemId, kind, actor: 'xiaolong', channel: 'web',
      epoch_gen: epochGen, payload_hash: hash, committed_at: now,
    };
    const next = { items: [...snapshot.items, item], receipts: [...snapshot.receipts, receipt] };
    // Publish in memory only after the complete new snapshot has replaced the primary.
    await replaceJson(previous, snapshot);
    await replaceJson(path, next);
    snapshot = next;
    return { outcome: 'created', receipt: receiptAt(next.receipts.length - 1), item: { ...item } };
  }

  function enqueue(action) {
    // Serialize the lookup with the write. A failed write must not poison the queue.
    const result = pending.then(action);
    pending = result.catch(() => {});
    return result;
  }

  return {
    init: () => enqueue(init),
    close: () => enqueue(close),
    listItems,
    listReceipts,
    getReceipt,
    commitOperation: (operation) => enqueue(() => commit(operation)),
  };
}
