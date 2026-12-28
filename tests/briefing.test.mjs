import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getGenerationDbPath, initGenerationDatabase } from '../src/core/database.mjs';
import { initDatabase, openMailbox } from '../src/core/mailbox-core.mjs';
import { applyInTransaction } from '../src/core/operations.mjs';
import { createBriefingPublisher } from '../src/core/publisher.mjs';
import { captureBriefing } from '../src/core/queries.mjs';
import { issueOpId } from '../src/shared/protocol.mjs';
import {
  BRIEFING_FORMAT_VERSION, BRIEFING_MAX_BYTES, computeBriefingDigest,
  getBriefingFilePath, getBriefingsDir, readLatestBriefing,
} from '../src/shared/briefing.mjs';

const active = { state: 'active', epoch_gen: 1, activation_id: 'first' };
const generated_at = '2026-12-27T01:02:03.000Z';

async function directory(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'DragonMailbox briefing '));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function snapshot(commit_seq, { epoch_gen, activation_id } = active) {
  return {
    epoch_gen, activation_id, commit_seq, generated_at,
    views: {
      waiting_for_xiaolong: [], waiting_for_others: [], recent_completed: [],
      recent_receipts: [], reminders: [],
    },
  };
}

function encoded(payload) {
  const sha256 = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return JSON.stringify({ ...payload, sha256 });
}

test('独立进程解析信箱路径和导入离线摘要时不加载 SQLite 或核心模块', () => {
  const shared = new URL('../src/shared/', import.meta.url);
  const program = `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, next) {
        const result = next(specifier, context);
        if (result.url === 'node:sqlite' || result.url.includes('/src/core/')) throw new Error(result.url);
        return result;
      },
    });
    const { resolveHomeLayout } = await import(${JSON.stringify(new URL('home.mjs', shared).href)});
    resolveHomeLayout();
    await import(${JSON.stringify(new URL('briefing.mjs', shared).href)});
  `;
  execFileSync(process.execPath, ['--input-type=module', '--eval', program], { windowsHide: true });
});

test('离线读取只选择当前激活代次，按数字排序并明示截至时间', async t => {
  const dataDir = await directory(t);
  const dir = getBriefingsDir(dataDir);
  assert.equal(dir, join(dataDir, 'briefings'));
  await fs.mkdir(dir);
  await fs.writeFile(join(dataDir, 'epoch_gen.json'), JSON.stringify(active));
  const filePath = getBriefingFilePath(dataDir, 1, 10);
  assert.equal(filePath, join(dir, 'briefing.1.10.json'));
  const payload = { format_version: 1, ...snapshot(10) };
  const briefing = JSON.parse(encoded(payload));
  assert.equal(BRIEFING_FORMAT_VERSION, 1);
  assert.equal(BRIEFING_MAX_BYTES, 512 * 1024);
  assert.equal(computeBriefingDigest(payload), briefing.sha256);
  await fs.writeFile(filePath, encoded(payload));
  await fs.writeFile(join(dir, 'briefing.1.9.json'), encoded({ ...payload, commit_seq: 9 }));
  await fs.writeFile(join(dir, 'briefing.1.11.json.tmp'), encoded({ ...payload, commit_seq: 11 }));
  await fs.writeFile(join(dir, 'briefing.2.12.json'), encoded({ ...payload, epoch_gen: 2, commit_seq: 12 }));
  assert.deepEqual(await readLatestBriefing(dataDir), {
    status: 'ok', briefing, filePath,
    notice: '截至 2026-12-27T01:02:03.000Z，恢复代次 1，第 10 次提交，此后变化未知。',
  });
});

test('损坏或伪造的新版逐个跳过，当前代无有效摘要时绝不借用他代文件', async t => {
  const dataDir = await directory(t);
  const marker = join(dataDir, 'epoch_gen.json');
  await fs.mkdir(getBriefingsDir(dataDir));
  await fs.writeFile(marker, JSON.stringify(active));
  const previous = getBriefingFilePath(dataDir, 1, 3);
  const latest = getBriefingFilePath(dataDir, 1, 4);
  const payload = { format_version: 1, ...snapshot(4) };
  await fs.writeFile(previous, encoded({ ...payload, commit_seq: 3 }));
  const malformed = encoded({ ...payload, extra: '�' }).split('�');
  for (const broken of [
    '{', encoded(payload).replace('"commit_seq":4', '"commit_seq":5'),
    encoded({ ...payload, epoch_gen: 2 }), encoded({ ...payload, activation_id: 'different' }),
    encoded({ ...payload, format_version: 2 }), encoded({ ...payload, views: { ...payload.views, reminders: null } }),
    encoded({ ...payload, generated_at: undefined }), encoded(payload).replace('2026-', '2025-'),
    encoded({ ...payload, extra: '大'.repeat(180000) }),
    Buffer.concat([Buffer.from(malformed[0]), Buffer.of(0xff), Buffer.from(malformed[1])]),
  ]) {
    await fs.writeFile(latest, broken);
    assert.equal((await readLatestBriefing(dataDir)).filePath, previous);
  }
  await fs.writeFile(marker, JSON.stringify({ ...active, epoch_gen: 2 }));
  assert.equal((await readLatestBriefing(dataDir)).reason, 'no_valid_briefing');
  for (const invalid of ['{', { ...active, epoch_gen: 0 }, { ...active, activation_id: ' ' },
    { ...active, epoch_gen: '1' }, { ...active, state: 'restoring' }, { ...active, state: 'unknown' }]) {
    await fs.writeFile(marker, typeof invalid === 'string' ? invalid : JSON.stringify(invalid));
    assert.equal((await readLatestBriefing(dataDir)).status, 'unavailable');
  }
  await fs.unlink(marker);
  assert.equal((await readLatestBriefing(dataDir)).status, 'unavailable');
});

test('读取期间切换代次或仅更换 activation_id，返回前复核并有限重试', async t => {
  const dataDir = await directory(t);
  const marker = join(dataDir, 'epoch_gen.json');
  const next = { ...active, epoch_gen: 2, activation_id: 'next' };
  await fs.mkdir(getBriefingsDir(dataDir));
  await fs.writeFile(marker, JSON.stringify(active));
  await fs.writeFile(getBriefingFilePath(dataDir, 1, 9), encoded({ format_version: 1, ...snapshot(9) }));
  await fs.writeFile(getBriefingFilePath(dataDir, 2, 2), encoded({ format_version: 1, ...snapshot(2, next) }));
  const readFile = fs.readFile;
  let reads = 0;
  const mock = t.mock.method(fs, 'readFile', async path => {
    const bytes = await readFile(path);
    if (path === marker && ++reads === 1) await fs.writeFile(marker, JSON.stringify(next));
    return bytes;
  });
  assert.equal((await readLatestBriefing(dataDir)).briefing.epoch_gen, 2);
  assert.equal(reads, 4);
  mock.mock.mockImplementation(async path => {
    const bytes = await readFile(path);
    const id = JSON.parse(bytes).activation_id === 'next' ? 'changed' : 'next';
    await fs.writeFile(marker, JSON.stringify({ ...next, activation_id: id }));
    return bytes;
  });
  assert.equal((await readLatestBriefing(dataDir)).reason, 'epoch_changed');
});

const version = commit_seq => ({ epoch_gen: 1, commit_seq });
const identity = { epochGen: 1, activationId: 'first' };
const human = { actor: 'xiaolong', channel: 'web' };

function reminder(title) {
  return { action: 'create_reminder', epoch_gen: 1, op_id: issueOpId(1), title, body: '明天确认' };
}

test('已验收摘要区分普通提问和未裁决的阻断项，裁决后移除阻断标记', async t => {
  const dataDir = await directory(t);
  using db = initGenerationDatabase({ ...identity, dbPath: getGenerationDbPath(dataDir, 1) });
  const machine = { actor: 'codex', channel: 'machine' };
  const apply = (ctx, action, fields) => applyInTransaction(db, ctx, {
    op_id: issueOpId(1), epoch_gen: 1, action, ...fields,
  }, identity).result;
  const { task_id } = apply(human, 'create_task', {
    title: '交付', assignee: 'codex', requirement: '提交报告', acceptance_criteria: '报告完整',
  });
  const { delivery_event_id, review_rev } = apply(machine, 'deliver', {
    task_id, work_rev: 1, criteria_rev: 1, body: '已交付', evidence_ids: [],
  });
  apply(human, 'accept', { task_id, criteria_rev: 1, review_rev, delivery_event_id });
  const completed = () => captureBriefing(db, identity).views.recent_completed[0];
  apply(machine, 'ask_question', { task_id, assigned_to: 'xiaolong', body: '是否归档？' });
  assert.equal(completed().has_open_blocking, false);
  const { ask_id } = apply(machine, 'raise_objection', { task_id, body: '缺少附录' });
  assert.equal(completed().has_open_blocking, true);
  apply(human, 'adjudicate_ask', { ask_id, reason: '附录已核对' });
  assert.equal(completed().has_open_blocking, false);
});

test('一轮只取一次真实数据库快照，等待超时不取消，连续提交合并到最新版本', async t => {
  const dataDir = await directory(t);
  await fs.writeFile(join(dataDir, 'epoch_gen.json'), JSON.stringify(active));
  using db = initGenerationDatabase({ ...identity, dbPath: getGenerationDbPath(dataDir, 1) });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const captures = [];
  const publisher = createBriefingPublisher({
    dataDir, ...identity,
    capture: () => captureBriefing(db, identity),
    async onBeforePublish(briefing) {
      captures.push(briefing.commit_seq);
      entered.resolve();
      await release.promise;
    },
  });
  applyInTransaction(db, human, reminder('第一条'), identity);
  publisher.request(version(1));
  await entered.promise;
  assert.equal(db.isTransaction, false);
  for (let i = 3; i <= 12; i++) {
    applyInTransaction(db, human, reminder('提交 ' + i), identity);
    publisher.request(version(i));
  }
  assert.deepEqual(await publisher.waitUntil(version(12), 5), { synced: false, lagging: true, lastPublished: null });
  assert.equal(publisher.isLagging(), true);
  assert.deepEqual(captures, [2]);
  release.resolve();
  assert.deepEqual(await publisher.waitUntil(version(11), 5000), {
    synced: true, lagging: false, lastPublished: version(12),
  });
  await publisher.close();
  assert.deepEqual(captures, [2, 12]);
  assert.deepEqual(publisher.getLastPublished(), version(12));
  assert.equal(publisher.isLagging(), false);
  const first = JSON.parse(await fs.readFile(getBriefingFilePath(dataDir, 1, 2)));
  assert.equal(first.commit_seq, 2);
  assert.deepEqual(first.views.reminders.map(row => row.title), ['第一条']);
  const { briefing } = await readLatestBriefing(dataDir);
  assert.equal(briefing.commit_seq, 12);
  assert.equal(briefing.views.recent_receipts[0].commit_seq, 12);
  assert.equal(briefing.views.reminders.length, 11);
  assert.deepEqual(briefing.views, captureBriefing(db, identity).views);
});

test('仅保留三份合法的当前代摘要，旧代、坏文件和临时文件不占配额', async t => {
  const dataDir = await directory(t);
  const dir = getBriefingsDir(dataDir);
  await fs.mkdir(dir);
  await fs.writeFile(join(dir, 'briefing.1.20.json'), '{');
  await fs.writeFile(join(dir, 'briefing.1.0.json.tmp'), 'temp');
  await fs.writeFile(join(dir, 'briefing.2.1.json'), encoded({ format_version: 1, ...snapshot(1, {
    epoch_gen: 2, activation_id: 'next',
  }) }));
  let seq = 7;
  const publisher = createBriefingPublisher({ dataDir, ...identity, capture: () => snapshot(seq) });
  for (; seq <= 11; seq++) assert.deepEqual(await publisher.publishNow(), version(seq));
  assert.deepEqual((await fs.readdir(dir)).sort(), [
    'briefing.1.0.json.tmp', 'briefing.1.10.json', 'briefing.1.11.json', 'briefing.1.20.json',
    'briefing.1.9.json', 'briefing.2.1.json',
  ]);
  assert.equal((await publisher.waitUntil({ epoch_gen: 0, commit_seq: 99 }, 0)).synced, true);
  assert.equal((await publisher.waitUntil({ epoch_gen: 2, commit_seq: 1 }, 0)).synced, false);
  await publisher.close();
  publisher.request(version(12));
  await assert.rejects(publisher.publishNow(), /closed/);
  assert.deepEqual(publisher.getLastPublished(), version(11));
});

test('Windows 占用时有限重试，耗尽后清理临时文件，下一次请求能恢复发布', async t => {
  const dataDir = await directory(t);
  const rename = fs.rename;
  const errors = ['EPERM', 'EBUSY'];
  const calls = [];
  t.mock.method(fs, 'rename', async (from, to) => {
    calls.push([from, to]);
    if (errors.length) throw Object.assign(new Error('occupied'), { code: errors.shift() });
    return rename(from, to);
  });
  let seq = 1;
  const publisher = createBriefingPublisher({
    dataDir, ...identity, capture: () => snapshot(seq), maxRenameRetries: 2,
  });
  await publisher.publishNow();
  assert.equal(calls.length, 3);
  assert.match(calls[0][0], /\.tmp$/);
  assert.equal(calls[0][1], getBriefingFilePath(dataDir, 1, 1));
  errors.push('EBUSY', 'EPERM', 'EBUSY');
  seq++;
  publisher.request(version(2));
  assert.deepEqual(await publisher.waitUntil(version(2), 5000), {
    synced: false, lagging: true, lastPublished: version(1),
  });
  assert.equal(calls.length, 6);
  assert.equal(publisher.isLagging(), true);
  assert.deepEqual(await fs.readdir(getBriefingsDir(dataDir)), ['briefing.1.1.json']);
  publisher.request(version(2));
  await publisher.close();
  assert.equal(calls.length, 7);
  assert.deepEqual(publisher.getLastPublished(), version(2));
  assert.equal(publisher.isLagging(), false);
});

test('发布限时等待在写队列外，磁盘慢或永久失败只报告摘要滞后，重启追到最新提交', async t => {
  const dataDir = await directory(t);
  await initDatabase({ dataDir });
  const box = await openMailbox({ dataDir, publishWaitMs: 50 });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    if (to.endsWith('briefing.1.2.json')) {
      entered.resolve();
      await release.promise;
    } else if (to.endsWith('briefing.1.4.json')) {
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    }
    return rename(from, to);
  });
  try {
    const first = box.applyOperation(human, reminder('慢磁盘'));
    await entered.promise;
    const op = reminder('仍可写');
    const second = box.applyOperation(human, op);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(box.getReceipt(human, op.op_id).status, 'found');
    for (const result of await Promise.all([first, second])) {
      assert.equal(result.statusCode, 200);
      assert.equal(result.briefing_lagging, true);
      assert.equal(result.briefing_synced, false);
      assert.deepEqual(result.briefing_last_published, version(1));
    }
    release.resolve();
    const third = await box.applyOperation(human, reminder('磁盘满'));
    assert.equal(third.briefing_lagging, true);
    assert.equal(box.getBriefing(human).commit_seq, 4);
  } finally {
    release.resolve();
    await box.close();
    mock.mock.restore();
  }
  assert.ok((await readLatestBriefing(dataDir)).briefing.commit_seq < 4);
  const reopened = await openMailbox({ dataDir });
  try {
    assert.equal((await readLatestBriefing(dataDir)).briefing.commit_seq, 4);
  } finally {
    await reopened.close();
  }
});

test('先等待再请求不会提前返回，中途发布较低版本时继续等待目标', async t => {
  const dataDir = await directory(t);
  let seq = 1;
  const publisher = createBriefingPublisher({ dataDir, ...identity, capture: () => snapshot(seq) });
  const pending = publisher.waitUntil(version(2), 2000);
  await publisher.publishNow();
  seq = 2;
  publisher.request(version(2));
  await publisher.close();
  assert.deepEqual(await pending, { synced: true, lagging: false, lastPublished: version(2) });
  assert.deepEqual(await publisher.waitUntil(version(3), 2000), {
    synced: false, lagging: true, lastPublished: version(2),
  });
});

test('publishNow 复用完好快照，原版本丢失时可重建，拒绝缺少视图的快照', async t => {
  const dataDir = await directory(t);
  let current = snapshot(5);
  current.views.recent_completed = [{ task_id: 'old' }];
  const publisher = createBriefingPublisher({ dataDir, ...identity, capture: () => current });
  try {
    await publisher.publishNow();
    const filePath = getBriefingFilePath(dataDir, 1, 5);
    const original = await fs.readFile(filePath);
    current = { ...current, generated_at: '2026-12-27T01:02:04.000Z' };
    current.views.recent_completed[0].has_open_blocking = true;
    await publisher.publishNow();
    assert.deepEqual(await fs.readFile(filePath), original);
    await fs.unlink(filePath);
    await publisher.publishNow();
    assert.equal(JSON.parse(await fs.readFile(filePath)).generated_at, current.generated_at);
    current = { ...snapshot(6), views: {} };
    await assert.rejects(publisher.publishNow(), /Invalid briefing/);
    assert.equal(publisher.isLagging(), true);
    assert.deepEqual(publisher.getLastPublished(), version(5));
  } finally {
    await publisher.close();
  }
});

test('同激活身份磁盘摘要领先于主库提交号时，publishNow 硬拒写并保留高版本摘要', async t => {
  const dataDir = await directory(t);
  const dir = getBriefingsDir(dataDir);
  await fs.mkdir(dir, { recursive: true });
  for (const seq of [7, 8, 9]) {
    await fs.writeFile(getBriefingFilePath(dataDir, 1, seq), encoded({ format_version: 1, ...snapshot(seq) }));
  }
  const publisher = createBriefingPublisher({ dataDir, ...identity, capture: () => snapshot(2) });
  try {
    await assert.rejects(publisher.publishNow(), { code: 'ERR_DB_BEHIND_BRIEFING' });
    assert.deepEqual((await fs.readdir(dir)).sort(), [
      'briefing.1.7.json', 'briefing.1.8.json', 'briefing.1.9.json',
    ]);
  } finally {
    await publisher.close();
  }
});
