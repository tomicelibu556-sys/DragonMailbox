import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getGenerationDbPath } from '../src/core/database.mjs';
import { initDatabase, openMailbox, restoreDatabase } from '../src/core/mailbox-core.mjs';
import { readEpochMarker, readLatestBriefing } from '../src/shared/briefing.mjs';
import { issueOpId } from '../src/shared/protocol.mjs';

async function directory(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'DragonMailbox core '));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const human = { actor: 'xiaolong', channel: 'web' };
const machine = { actor: 'codex', channel: 'machine' };
function task() {
  return {
    action: 'create_task', op_id: issueOpId(1), epoch_gen: 1, title: '验证幂等提交',
    requirement: '重复刷新也只建一单', acceptance_criteria: '同一任务号', assignee: 'codex',
  };
}

test('显式初始化、百次并发幂等提交、失败后继续写入，重启续接同一回执', async t => {
  const dataDir = await directory(t);
  const initial = await initDatabase({ dataDir });
  assert.deepEqual(initial, {
    dataDir, epochGen: 1, activationId: initial.activationId, commitSeq: 1,
    briefingSynced: true, briefingLagging: false,
  });
  assert.deepEqual(await readEpochMarker(dataDir), { state: 'active', epoch_gen: 1, activation_id: initial.activationId });
  assert.equal((await readLatestBriefing(dataDir)).filePath, join(dataDir, 'briefings', 'briefing.1.1.json'));
  await assert.rejects(initDatabase({ dataDir }));
  const box = await openMailbox({ dataDir, publishWaitMs: 5000 });
  const op = task();
  let taskId, evidenceId;
  try {
    const results = await Promise.all(Array.from({ length: 100 }, () => box.applyOperation(human, op)));
    assert.equal(results.filter(row => !row.deduplicated).length, 1);
    assert.ok(results.every(row => row.commit_seq === 2 && row.result.task_id === results[0].result.task_id));
    const fresh = results.find(row => !row.deduplicated);
    assert.equal(fresh.briefing_synced, true);
    assert.equal(fresh.briefing_lagging, false);
    assert.deepEqual(fresh.briefing_last_published, { epoch_gen: 1, commit_seq: 2 });
    taskId = fresh.result.task_id;
    assert.equal(box.getTask(machine, taskId).events.length, 1);
    assert.equal(box.getBriefing(human).views.recent_receipts.length, 1);
    assert.equal(box.getReceipt(machine, op.op_id).status, 'not_found');
    await assert.rejects(box.applyOperation(human, { ...op, title: '换内容' }), { code: 'OP_CONFLICT' });
    const evidence = await box.applyOperation(machine, {
      epoch_gen: 1, op_id: issueOpId(1), action: 'add_evidence', task_id: taskId,
      criteria_rev: 1, criteria_ref: '一', origin_path: 'example.txt', target_ref: 'v1', content: '已核对',
    });
    evidenceId = evidence.result.evidence_id;
    assert.equal(evidence.commit_seq, 3);
    assert.equal(box.getEvidence(human, evidenceId).content, '已核对');
    for (const read of ['getTask', 'getEvidence', 'getReceipt', 'getBriefing']) {
      assert.throws(() => box[read]({ ...human, channel: 'machine' }, taskId), { statusCode: 403 });
    }
  } finally {
    await box.close();
  }
  const reopened = await openMailbox({ dataDir });
  try {
    assert.equal(reopened.getReceipt(human, op.op_id).result.task_id, taskId);
    assert.equal(reopened.getEvidence(human, evidenceId).task_id, taskId);
    assert.equal((await reopened.applyOperation(human, op)).deduplicated, true);
    assert.equal(reopened.getBriefing(human).commit_seq, 3);
  } finally {
    await reopened.close();
  }
});

test('关闭时拒新操作，排空排队写入与在线备份，最后释放目录锁', async t => {
  const dataDir = await directory(t);
  await initDatabase({ dataDir });
  const box = await openMailbox({ dataDir });
  const locked = { code: 'EDATADIRLOCKED' };
  const closed = { code: 'MAILBOX_CLOSING', statusCode: 503 };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rename = fs.rename;
  try {
    await assert.rejects(openMailbox({ dataDir }), locked);
    await assert.rejects(initDatabase({ dataDir }), locked);
    await assert.rejects(restoreDatabase({ dataDir, backupId: 'anything' }), locked);
    t.mock.method(fs, 'rename', async (from, to) => {
      if (to.endsWith('.db')) {
        entered.resolve();
        await release.promise;
      }
      return rename(from, to);
    });
    const first = box.backup();
    await entered.promise;
    const second = box.backup();
    const writes = Array.from({ length: 10 }, () => box.applyOperation(human, task()));
    const closing = box.close();
    assert.equal(box.close(), closing);
    await assert.rejects(box.applyOperation(human, task()), closed);
    await assert.rejects(box.backup(), closed);
    assert.throws(() => box.getBriefing(human), closed);
    await assert.rejects(openMailbox({ dataDir }), locked);
    release.resolve();
    const [a, b] = await Promise.all([first, second, closing]);
    assert.notEqual(a.backupId, b.backupId);
    assert.equal(b.manifest.commit_seq, 11);
    assert.equal((await Promise.all(writes)).at(-1).commit_seq, 11);
    assert.equal((await readLatestBriefing(dataDir)).briefing.commit_seq, 11);
    await assert.rejects(box.applyOperation(human, task()), closed);
  } finally {
    release.resolve();
    await box.close();
  }
  const reopened = await openMailbox({ dataDir });
  await reopened.close();
});

test('缺失或损坏标记、锚点不符、缺失数据库均拒启，不创建空库或覆盖既有代次', async t => {
  const dataDir = await directory(t);
  const path = getGenerationDbPath(dataDir, 7);
  const marker = join(dataDir, 'epoch_gen.json');
  await assert.rejects(openMailbox({ dataDir }), { code: 'ENOENT' });
  await assert.rejects(fs.stat(getGenerationDbPath(dataDir, 1)), { code: 'ENOENT' });
  await initDatabase({ dataDir, epochGen: 7, activationId: 'seventh' });
  const active = await fs.readFile(marker);
  await fs.unlink(marker);
  await assert.rejects(initDatabase({ dataDir }), /generation/);
  await assert.rejects(openMailbox({ dataDir }), { code: 'ENOENT' });
  await fs.writeFile(marker, '{');
  await assert.rejects(openMailbox({ dataDir }), SyntaxError);
  await assert.rejects(initDatabase({ dataDir }), /epoch_gen/);
  await fs.writeFile(marker, JSON.stringify({ state: 'active', epoch_gen: 7, activation_id: 'other' }));
  await assert.rejects(openMailbox({ dataDir }), /activation_id/);
  await fs.writeFile(marker, active);
  await fs.unlink(path);
  await assert.rejects(openMailbox({ dataDir }), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(marker), active);
});

test('在途备份失败仅向调用者报错，后续备份与关闭仍可排空', async t => {
  const dataDir = await directory(t);
  await initDatabase({ dataDir });
  const box = await openMailbox({ dataDir });
  const rename = fs.rename;
  let fail = true;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (fail && to.endsWith('.db')) {
      fail = false;
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    }
    return rename(from, to);
  });
  const failed = assert.rejects(box.backup(), { code: 'ENOSPC' });
  const next = box.backup();
  const [, backup] = await Promise.all([failed, next, box.close()]);
  assert.equal(backup.manifest.commit_seq, 1);
  const names = await fs.readdir(join(dataDir, 'backups'));
  assert.ok(!names.some(name => name.endsWith('.tmp')));
  assert.equal(names.filter(name => name.endsWith('.json')).length, 1);
  const reopened = await openMailbox({ dataDir });
  await reopened.close();
});

test('审查回归：初始化中断可安全续作，摘要滞后不阻断建库/开库，主库落后于同代摘要拒启，入队前冻结调用者对象', async t => {
  // 1. 初始化在写 init_pending 后、写 epoch_gen.json 前中断，可显式续作且复用同一 activationId。
  const initDir = await directory(t);
  await assert.rejects(initDatabase({
    dataDir: initDir,
    crashHook: async stage => { if (stage === 'after_init_db') throw new Error('simulated_init_crash'); },
  }), /simulated_init_crash/);
  await assert.rejects(fs.stat(join(initDir, 'epoch_gen.json')), { code: 'ENOENT' });
  const pending = JSON.parse(await fs.readFile(join(initDir, 'init_pending.json'), 'utf8'));
  const resumed = await initDatabase({ dataDir: initDir });
  assert.equal(resumed.activationId, pending.activation_id);
  assert.equal(resumed.epochGen, 1);
  await assert.rejects(fs.stat(join(initDir, 'init_pending.json')), { code: 'ENOENT' });

  // 2. 入队前冻结调用者对象，紧接着复用并篡改同一 op/ctx 不会吞掉第一笔提交。
  const box = await openMailbox({ dataDir: initDir, publishWaitMs: 5000 });
  try {
    const sharedCtx = { actor: 'xiaolong', channel: 'web' };
    const sharedOp = task();
    const firstId = sharedOp.op_id;
    const p1 = box.applyOperation(sharedCtx, sharedOp);
    sharedOp.op_id = issueOpId(1);
    sharedOp.title = '第二笔独立任务';
    const secondId = sharedOp.op_id;
    const p2 = box.applyOperation(sharedCtx, sharedOp);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.receipt.op_id, firstId);
    assert.equal(r2.receipt.op_id, secondId);
    assert.equal(r1.deduplicated, false);
    assert.equal(r2.deduplicated, false);
    assert.notEqual(r1.result.task_id, r2.result.task_id);

    // 高并发写入与多次在线备份交错，不共用同一 SQLite 连接，零 ERR_SQLITE_ERROR。
    const mixed = [];
    for (let i = 0; i < 12; i++) {
      mixed.push(box.applyOperation(human, task()));
      if (i % 4 === 0) mixed.push(box.backup());
    }
    await Promise.all(mixed);
  } finally {
    await box.close();
  }

  // 3. 主库提交号落后于同激活身份的磁盘摘要时，openMailbox 拒绝启动。
  const regDir = await directory(t);
  const regInit = await initDatabase({ dataDir: regDir });
  const fakePayload = {
    format_version: 1, epoch_gen: 1, activation_id: regInit.activationId,
    generated_at: '2026-12-27T01:02:03.000Z', commit_seq: 9,
    views: {
      waiting_for_xiaolong: [], waiting_for_others: [], recent_completed: [],
      recent_receipts: [], reminders: [],
    },
  };
  const { computeBriefingDigest } = await import('../src/shared/briefing.mjs');
  await fs.writeFile(
    join(regDir, 'briefings', 'briefing.1.9.json'),
    JSON.stringify({ ...fakePayload, sha256: computeBriefingDigest(fakePayload) }),
  );
  await assert.rejects(openMailbox({ dataDir: regDir }), { code: 'ERR_DB_BEHIND_BRIEFING' });

  // 4. 摘要写入遭遇 ENOSPC 时，initDatabase 与 openMailbox 均不因摘要故障关闭健康数据库。
  const lagDir = await directory(t);
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    if (to.includes('briefings')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  const lagInit = await initDatabase({ dataDir: lagDir });
  assert.equal(lagInit.briefingSynced, false);
  assert.equal(lagInit.briefingLagging, true);
  const lagBox = await openMailbox({ dataDir: lagDir });
  await lagBox.close();
  mock.mock.restore();
});
