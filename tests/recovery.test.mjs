import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acquireDirectoryLock, getGenerationDbPath, initGenerationDatabase, openExistingDatabase, readLatestEpochAnchor,
} from '../src/core/database.mjs';
import { initDatabase, openMailbox, restoreDatabase } from '../src/core/mailbox-core.mjs';
import { applyInTransaction } from '../src/core/operations.mjs';
import {
  createOnlineBackup, listBackups, restoreGenerationFromBackup, verifyBackupFile, writeEpochMarkerAtomic,
} from '../src/core/recovery.mjs';
import { readEpochMarker, readLatestBriefing } from '../src/shared/briefing.mjs';
import { issueOpId } from '../src/shared/protocol.mjs';

async function directory(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'DragonMailbox 恢复 # %23 '));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const human = { actor: 'xiaolong', channel: 'web' };
function task(epoch_gen = 1) {
  return {
    epoch_gen, op_id: issueOpId(epoch_gen), action: 'create_task', title: '检查恢复',
    requirement: '核对任务', acceptance_criteria: '可查回执', assignee: 'codex',
  };
}

test('在线备份与写入交错，清单取实际副本的提交号、激活锚点与 SHA-256', async t => {
  const dataDir = await directory(t);
  const identity = { epochGen: 1, activationId: randomUUID() };
  using db = initGenerationDatabase({ ...identity, dbPath: getGenerationDbPath(dataDir, 1) });
  assert.deepEqual(await listBackups(dataDir), []);
  // Force a newer live commit after SQLite finished copying but before verification.
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to.endsWith('.db')) applyInTransaction(db, human, task(), identity);
    return rename(from, to);
  });
  const pending = createOnlineBackup(db, { dataDir, ...identity });
  for (let i = 0; i < 15; i++) {
    applyInTransaction(db, human, task(), identity);
    await new Promise(resolve => setImmediate(resolve));
  }
  const { backupId, backupPath, manifestPath, manifest } = await pending;
  assert.equal(backupPath, join(dataDir, 'backups', `backup.${backupId}.db`));
  assert.equal(manifestPath, join(dataDir, 'backups', `backup.${backupId}.json`));
  assert.deepEqual(JSON.parse(await fs.readFile(manifestPath)), manifest);
  assert.equal(manifest.backup_id, backupId);
  assert.equal(manifest.epoch_gen, 1);
  assert.equal(manifest.activation_id, identity.activationId);
  assert.equal(manifest.integrity_check, 'ok');
  assert.deepEqual(manifest.foreign_key_check, []);
  assert.equal(manifest.sha256, createHash('sha256').update(await fs.readFile(backupPath)).digest('hex'));
  assert.deepEqual(await listBackups(dataDir), [manifest]);
  using copy = openExistingDatabase({ dbPath: backupPath, expectedEpochGen: 1, readOnly: true });
  const seq = copy.prepare('SELECT max(commit_seq) AS seq FROM operation_receipts').get().seq;
  assert.ok(seq > 1);
  assert.ok(seq < db.prepare('SELECT max(commit_seq) AS seq FROM operation_receipts').get().seq);
  assert.equal(manifest.commit_seq, seq);
  assert.equal(readLatestEpochAnchor(copy).activation_id, manifest.activation_id);
  await verifyBackupFile(backupPath, manifest);
  await assert.rejects(verifyBackupFile(backupPath, { ...manifest, commit_seq: 1 }), /commit_seq/);
  await assert.rejects(verifyBackupFile(backupPath, { ...manifest, activation_id: 'wrong' }), /activation_id/);
  await assert.rejects(verifyBackupFile(backupPath, { ...manifest, activation_id: undefined }), /activation_id/);
  assert.ok(!(await fs.readdir(join(dataDir, 'backups'))).some(name => name.endsWith('.tmp')));
});

test('从低提交号的旧备份恢复到全新目录，保留原库并发布带新锚点的首份摘要', async t => {
  const dataDir = await directory(t);
  const lock = await acquireDirectoryLock(dataDir);
  try {
    const identity = { epochGen: 3, activationId: randomUUID() };
    const dbPath = getGenerationDbPath(dataDir, 3);
    let backupId;
    {
      using db = initGenerationDatabase({ dbPath, ...identity });
      await writeEpochMarkerAtomic(dataDir, { state: 'active', epoch_gen: 3, activation_id: identity.activationId });
      applyInTransaction(db, human, task(3), identity);
      ({ backupId } = await createOnlineBackup(db, { dataDir, ...identity }));
      for (let i = 0; i < 5; i++) applyInTransaction(db, human, task(3), identity);
    }
    const original = await fs.readFile(dbPath);
    const result = await restoreGenerationFromBackup({ dataDir, backupId });
    assert.equal(result.epochGen, 4);
    assert.equal(result.commitSeq, 3);
    assert.notEqual(result.activationId, identity.activationId);
    assert.deepEqual(await readEpochMarker(dataDir), {
      state: 'active', epoch_gen: 4, activation_id: result.activationId,
    });
    assert.deepEqual(await fs.readFile(dbPath), original);
    using restored = openExistingDatabase({
      dbPath: getGenerationDbPath(dataDir, 4), expectedEpochGen: 4,
      expectedActivationId: result.activationId, readOnly: true,
    });
    assert.equal(readLatestEpochAnchor(restored).backup_id, backupId);
    const { briefing } = await readLatestBriefing(dataDir);
    assert.equal(briefing.activation_id, result.activationId);
    assert.equal(briefing.commit_seq, 3);
    assert.equal(briefing.views.waiting_for_others.length, 1);
  } finally {
    await lock.release();
  }
});

async function crash(dataDir, point, input) {
  const script = fileURLToPath(new URL('./fixtures/crash.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, dataDir, point, JSON.stringify(input)], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(stdout, point, stderr);
  assert.equal(code, 1, stderr);
}

for (const point of ['before_commit', 'after_commit']) {
  test(`真实子进程 ${point} 强退，回执与业务同生共灭，原号重试只提交一次`, async t => {
    const dataDir = await directory(t);
    await initDatabase({ dataDir });
    const op = task();
    await crash(dataDir, point, op);
    const committed = point === 'after_commit';
    assert.equal((await readLatestBriefing(dataDir)).briefing.commit_seq, 1);
    const box = await openMailbox({ dataDir });
    try {
      assert.equal(box.getReceipt(human, op.op_id).status, committed ? 'found' : 'not_found');
      const live = box.getBriefing(human);
      assert.equal(live.views.waiting_for_others.length, Number(committed));
      assert.equal(live.commit_seq, committed ? 2 : 1);
      assert.equal((await readLatestBriefing(dataDir)).briefing.commit_seq, live.commit_seq);
      const retry = await box.applyOperation(human, op);
      assert.equal(retry.deduplicated, committed);
      assert.equal(retry.commit_seq, 2);
      assert.equal(box.getTask(human, retry.result.task_id).events.length, 1);
    } finally {
      await box.close();
    }
  });
}

async function prepareRestore(t) {
  const dataDir = await directory(t);
  await initDatabase({ dataDir });
  const box = await openMailbox({ dataDir });
  const saved = task(), lost = task();
  try {
    await box.applyOperation(human, saved);
    const backup = await box.backup();
    await box.applyOperation(human, lost);
    return { dataDir, saved, lost, ...backup };
  } finally {
    await box.close();
  }
}

for (const point of ['after_restoring', 'during_copy', 'after_anchor', 'after_active']) {
  test(`真实子进程 ${point} 强退，启动复用原代次和 activation_id 并补齐摘要`, async t => {
    const { dataDir, backupId, backupPath, manifest, saved, lost } = await prepareRestore(t);
    const oldPath = getGenerationDbPath(dataDir, 1);
    const newPath = getGenerationDbPath(dataDir, 2);
    const oldBytes = await fs.readFile(oldPath);
    await crash(dataDir, point, backupId);
    const pending = await readEpochMarker(dataDir);
    assert.equal(pending.epoch_gen, 2);
    assert.notEqual(pending.activation_id, manifest.activation_id);
    const offline = await readLatestBriefing(dataDir);
    if (point === 'after_active') {
      assert.equal(pending.state, 'active');
      assert.equal(offline.reason, 'no_valid_briefing');
    } else {
      assert.equal(pending.state, 'restoring');
      assert.equal(pending.previous_gen, 1);
      assert.equal(pending.backup_id, backupId);
      assert.equal(pending.backup_sha256, manifest.sha256);
      assert.equal(offline.reason, 'restoring');
    }
    let partial, committed;
    if (point === 'after_restoring') await assert.rejects(fs.stat(newPath), { code: 'ENOENT' });
    if (point === 'during_copy') {
      partial = await fs.readFile(newPath);
      assert.ok(partial.length > 0 && partial.length < (await fs.stat(backupPath)).size);
    }
    if (point === 'after_anchor') {
      using probe = openExistingDatabase({ dbPath: newPath, expectedEpochGen: 2, readOnly: true });
      committed = readLatestEpochAnchor(probe);
      assert.equal(committed.activation_id, pending.activation_id);
    }
    const box = await openMailbox({ dataDir });
    try {
      const active = { state: 'active', epoch_gen: 2, activation_id: pending.activation_id };
      assert.deepEqual(await readEpochMarker(dataDir), active);
      const { briefing } = await readLatestBriefing(dataDir);
      assert.equal(briefing.commit_seq, manifest.commit_seq + 1);
      assert.equal(briefing.activation_id, pending.activation_id);
      assert.deepEqual(briefing.views, box.getBriefing(human).views);
      assert.equal(box.getReceipt(human, saved.op_id).status, 'found');
      assert.equal(box.getReceipt(human, lost.op_id).status, 'unknown_cross_epoch');
      for (const op of [lost, saved]) {
        await assert.rejects(box.applyOperation(human, op), { statusCode: 409, code: 'EPOCH_MISMATCH' });
      }
      const current = await box.applyOperation(human, task(2));
      assert.equal(current.commit_seq, manifest.commit_seq + 2);
    } finally {
      await box.close();
    }
    assert.deepEqual(await fs.readFile(oldPath), oldBytes);
    const dirs = await fs.readdir(join(dataDir, 'generations'));
    assert.ok(!dirs.includes('3'));
    const failed = dirs.filter(name => name.startsWith('2.failed.'));
    assert.equal(failed.length, partial ? 1 : 0);
    if (partial) {
      const quarantined = join(dataDir, 'generations', failed[0], 'DragonMailbox.db');
      assert.deepEqual(await fs.readFile(quarantined), partial);
    }
    using reader = openExistingDatabase({ dbPath: newPath, expectedEpochGen: 2, readOnly: true });
    const anchor = readLatestEpochAnchor(reader);
    if (committed) assert.deepEqual(anchor, committed);
    assert.equal(anchor.backup_id, backupId);
    assert.equal(anchor.source, 'restore');
    assert.equal(anchor.commit_seq, manifest.commit_seq + 1);
  });
}

test('恢复前先验文件与哈希，失败时不预留代次，显式恢复可跨多代回退', async t => {
  const { dataDir, backupId, backupPath, manifest, lost } = await prepareRestore(t);
  const original = await readEpochMarker(dataDir);
  const bytes = await fs.readFile(backupPath);
  await assert.rejects(restoreDatabase({ dataDir, backupId: '../other' }), /backup_id/);
  await fs.unlink(backupPath);
  await assert.rejects(restoreDatabase({ dataDir, backupId }), { code: 'ENOENT' });
  await fs.writeFile(backupPath, bytes.subarray(0, bytes.length - 1));
  await assert.rejects(restoreDatabase({ dataDir, backupId }), /SHA-256/);
  assert.deepEqual(await readEpochMarker(dataDir), original);
  assert.deepEqual(await fs.readdir(join(dataDir, 'generations')), ['1']);
  await fs.writeFile(backupPath, bytes);
  for (const epochGen of [2, 3]) {
    const restored = await restoreDatabase({ dataDir, backupId });
    assert.equal(restored.epochGen, epochGen);
    assert.equal(restored.commitSeq, manifest.commit_seq + 1);
    const box = await openMailbox({ dataDir });
    try {
      assert.equal(box.getReceipt(human, lost.op_id).status, 'unknown_cross_epoch');
      assert.equal(box.getBriefing(human).epoch_gen, epochGen);
      await assert.rejects(box.applyOperation(human, lost), { statusCode: 409 });
    } finally {
      await box.close();
    }
  }
});

test('续作时源备份丢失、篡改或换清单均停写并保留半截库，修复后显式续作', async t => {
  const { dataDir, backupId, backupPath, manifestPath, manifest } = await prepareRestore(t);
  await crash(dataDir, 'during_copy', backupId);
  const pending = await readEpochMarker(dataDir);
  const oldPath = getGenerationDbPath(dataDir, 1), nextPath = getGenerationDbPath(dataDir, 2);
  const original = await fs.readFile(oldPath), partial = await fs.readFile(nextPath);
  const bytes = await fs.readFile(backupPath);
  await assert.rejects(restoreDatabase({ dataDir, backupId: 'other' }), /backup_id/);
  await fs.unlink(backupPath);
  await assert.rejects(openMailbox({ dataDir }), { code: 'ENOENT' });
  await assert.rejects(restoreDatabase({ dataDir, backupId }), { code: 'ENOENT' });
  await fs.writeFile(backupPath, Buffer.concat([bytes, Buffer.of(1)]));
  await assert.rejects(openMailbox({ dataDir }), /SHA-256/);
  await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, sha256: '0'.repeat(64) }));
  await assert.rejects(openMailbox({ dataDir }), /Pending restore SHA-256/);
  assert.deepEqual(await readEpochMarker(dataDir), pending);
  assert.deepEqual(await fs.readFile(oldPath), original);
  assert.deepEqual(await fs.readFile(nextPath), partial);
  assert.deepEqual((await fs.readdir(join(dataDir, 'generations'))).sort(), ['1', '2']);
  await fs.writeFile(backupPath, bytes);
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const resumed = await restoreDatabase({ dataDir, backupId });
  assert.equal(resumed.activationId, pending.activation_id);
  assert.equal(resumed.epochGen, 2);
  assert.equal((await readLatestBriefing(dataDir)).briefing.activation_id, resumed.activationId);
});

test('已提交锚点和恢复记录的 activation_id 不符时停止切换，保留原锚点', async t => {
  const { dataDir, backupId } = await prepareRestore(t);
  await crash(dataDir, 'after_anchor', backupId);
  const marker = await readEpochMarker(dataDir);
  await writeEpochMarkerAtomic(dataDir, { ...marker, activation_id: 'wrong' });
  await assert.rejects(openMailbox({ dataDir }), /activation_id/);
  assert.equal((await readEpochMarker(dataDir)).state, 'restoring');
  assert.deepEqual((await fs.readdir(join(dataDir, 'generations'))).sort(), ['1', '2']);
  await writeEpochMarkerAtomic(dataDir, marker);
  const recovered = await restoreDatabase({ dataDir, backupId });
  assert.equal(recovered.activationId, marker.activation_id);
});

test('原子更新 epoch_gen.json 遇到 Windows 占用保留旧标记，重试耗尽清理临时文件', async t => {
  const dataDir = await directory(t);
  const marker = { state: 'active', epoch_gen: 1, activation_id: 'original' };
  await writeEpochMarkerAtomic(dataDir, marker);
  let attempts = 0;
  t.mock.method(fs, 'rename', async (from, to) => {
    assert.equal(to, join(dataDir, 'epoch_gen.json'));
    assert.deepEqual(await readEpochMarker(dataDir), marker);
    assert.match(from, /\.tmp$/);
    attempts++;
    throw Object.assign(new Error('occupied'), { code: attempts % 2 ? 'EPERM' : 'EBUSY' });
  });
  await assert.rejects(writeEpochMarkerAtomic(dataDir, { ...marker, activation_id: 'changed' }), /occupied/);
  assert.equal(attempts, 5);
  assert.deepEqual(await fs.readdir(dataDir), ['epoch_gen.json']);
  assert.deepEqual(await readEpochMarker(dataDir), marker);
});

test('即使清单哈希相符，含孤立外键的备份也不得切换代次', async t => {
  const { dataDir, backupId, backupPath, manifestPath, manifest } = await prepareRestore(t);
  const active = await readEpochMarker(dataDir);
  {
    using copy = openExistingDatabase({ dbPath: backupPath, expectedEpochGen: 1 });
    copy.exec(`
      PRAGMA foreign_keys = OFF;
      INSERT INTO reminders VALUES ('r', 'xiaolong', 'xiaolong', 'missing', '提醒', '', 'open', NULL, 1, '', '');
    `);
  }
  const sha256 = createHash('sha256').update(await fs.readFile(backupPath)).digest('hex');
  await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, sha256 }));
  await assert.rejects(restoreDatabase({ dataDir, backupId }), /foreign_key_check/);
  assert.deepEqual(await readEpochMarker(dataDir), active);
  assert.deepEqual(await fs.readdir(join(dataDir, 'generations')), ['1']);
});

test('续作只隔离未完成的恢复副本，意外出现的其他完整代次保持原位', async t => {
  const { dataDir, backupId } = await prepareRestore(t);
  await crash(dataDir, 'after_restoring', backupId);
  const pending = await readEpochMarker(dataDir);
  const dbPath = getGenerationDbPath(dataDir, 2);
  initGenerationDatabase({ dbPath, epochGen: 7, activationId: 'unexpected' }).close();
  const original = await fs.readFile(dbPath);
  await assert.rejects(restoreDatabase({ dataDir, backupId }), /epoch_gen/);
  assert.deepEqual(await readEpochMarker(dataDir), pending);
  assert.deepEqual(await fs.readFile(dbPath), original);
});

test('完整副本尚未写锚点时续作，再次强退仍只用一次预留代次', async t => {
  const { dataDir, backupId, backupPath, manifest } = await prepareRestore(t);
  await crash(dataDir, 'after_restoring', backupId);
  const pending = await readEpochMarker(dataDir);
  await fs.mkdir(join(dataDir, 'generations', '2'));
  await fs.copyFile(backupPath, getGenerationDbPath(dataDir, 2));
  await crash(dataDir, 'after_anchor', backupId);
  assert.deepEqual(await readEpochMarker(dataDir), pending);
  const restored = await restoreDatabase({ dataDir, backupId });
  assert.equal(restored.epochGen, 2);
  assert.equal(restored.activationId, pending.activation_id);
  assert.equal(restored.commitSeq, manifest.commit_seq + 1);
});

test('审查回归：清单写入失败清理孤立备份副本；恢复激活后摘要磁盘满不抛错不重耗代次', async t => {
  const { dataDir, backupId } = await prepareRestore(t);
  const box = await openMailbox({ dataDir });
  const rename = fs.rename;
  try {
    const manifestMock = t.mock.method(fs, 'rename', async (from, to) => {
      if (to.endsWith('.json') && to.includes('backups')) {
        throw Object.assign(new Error('disk full on manifest'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    });
    await assert.rejects(box.backup(), { code: 'ENOSPC' });
    manifestMock.mock.restore();
    // 除 prepareRestore 的 1 份备份外，不应遗留失败备份的孤立 .db 或 .tmp。
    const files = await fs.readdir(join(dataDir, 'backups'));
    assert.equal(files.filter(f => f.endsWith('.db')).length, 1);
    assert.equal(files.filter(f => f.endsWith('.tmp')).length, 0);
  } finally {
    await box.close();
  }

  // 恢复已激活后摘要写入失败：返回成功并标记 briefingLagging=true，避免重复恢复多耗代次。
  const briefingMock = t.mock.method(fs, 'rename', async (from, to) => {
    if (to.includes('briefings')) throw Object.assign(new Error('disk full on briefing'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  const restored = await restoreDatabase({ dataDir, backupId });
  briefingMock.mock.restore();
  assert.equal(restored.epochGen, 2);
  assert.equal(restored.briefingSynced, false);
  assert.equal(restored.briefingLagging, true);
  assert.equal((await readEpochMarker(dataDir)).state, 'active');

  // 磁盘恢复后正常 openMailbox 自动补齐第 2 代摘要。
  const reopened = await openMailbox({ dataDir });
  try {
    assert.equal((await readLatestBriefing(dataDir)).briefing.epoch_gen, 2);
  } finally {
    await reopened.close();
  }
});
