import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { getGenerationDbPath } from '../src/core/database.mjs';
import { backupOffline, initDatabase, openMailbox, openMailboxForServer, restoreDatabase } from '../src/core/mailbox-core.mjs';
import { readEpochMarker, readLatestBriefing } from '../src/shared/briefing.mjs';
import { getDefaultHomeDir, resolveHomeLayout } from '../src/shared/home.mjs';
import { ACTIONS, MACHINE_ACTIONS, WEB_ACTIONS, issueOpId } from '../src/shared/protocol.mjs';

async function directory(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'DragonMailbox core '));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const human = { actor: 'xiaolong', channel: 'web' };
const machine = { actor: 'codex', channel: 'machine' };
const zhizhou = { actor: 'zhizhou', channel: 'machine' };

test('Web 与机器动作白名单仅共享五项并覆盖全部 23 个动作', () => {
  assert.ok(Object.isFrozen(WEB_ACTIONS) && Object.isFrozen(MACHINE_ACTIONS));
  assert.equal(WEB_ACTIONS.length, 16);
  assert.equal(MACHINE_ACTIONS.length, 12);
  assert.deepEqual(WEB_ACTIONS.filter(action => MACHINE_ACTIONS.includes(action)),
    ['comment', 'ask_question', 'request_evidence', 'answer_ask', 'withdraw_ask']);
  const all = new Set([...WEB_ACTIONS, ...MACHINE_ACTIONS]);
  assert.equal(all.size, 23);
  assert.deepEqual(all, new Set(ACTIONS));
});

test('信箱根目录按显式路径、环境变量、平台默认值解析，目录与密钥路径均冻结', () => {
  const env = { LOCALAPPDATA: resolve('local'), DRAGONMAILBOX_HOME: 'env-home' };
  const fallback = process.platform === 'win32'
    ? join(homedir(), 'AppData', 'Local', 'DragonMailbox')
    : join(homedir(), '.local', 'share', 'DragonMailbox');
  assert.equal(getDefaultHomeDir({}), fallback);
  assert.equal(getDefaultHomeDir(env), process.platform === 'win32' ? join(env.LOCALAPPDATA, 'DragonMailbox') : fallback);
  assert.equal(resolveHomeLayout(undefined, {}).homeDir, resolve(fallback));
  assert.equal(resolveHomeLayout(undefined, env).homeDir, resolve('env-home'));
  for (const path of ['', '   ']) assert.throws(() => resolveHomeLayout(path, env), RangeError);

  const layout = resolveHomeLayout('中文 目录', env);
  const homeDir = resolve('中文 目录');
  const privateDir = join(homeDir, 'private');
  const runtimeDir = join(homeDir, 'runtime');
  assert.ok(Object.isFrozen(layout) && Object.isFrozen(layout.keyPaths));
  assert.deepEqual(layout, {
    homeDir, dataDir: join(homeDir, 'data'), privateDir, runtimeDir, instancePath: join(runtimeDir, 'instance.json'),
    keyPaths: {
      zhizhou: join(privateDir, 'zhizhou.key'), codex: join(privateDir, 'codex.key'), backup: join(privateDir, 'backup.key'),
    },
  });
});

function task() {
  return {
    action: 'create_task', op_id: issueOpId(1), epoch_gen: 1, title: '验证幂等提交',
    requirement: '重复刷新也只建一单', acceptance_criteria: '同一任务号', assignee: 'codex',
  };
}

async function withMailbox(t, check) {
  const dataDir = await directory(t);
  await initDatabase({ dataDir });
  const box = await openMailbox({ dataDir, publishWaitMs: 0 });
  try {
    await check(box, dataDir);
  } finally {
    await box.close();
  }
}

test('三方按更新时间和任务号倒序翻页，游标校验激活身份并拒绝跨提交续读', t => withMailbox(t, async box => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-27T00:00:00Z') });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await box.applyOperation(human, task())).result.task_id);
  ids.sort().reverse();
  const first = box.listTasks(machine, { limit: 2 });
  assert.equal(first.commit_seq, 4);
  assert.deepEqual(first.items.map(row => row.task_id), ids.slice(0, 2));
  const { requirement, acceptance_criteria, ...summary } = box.getTask(human, ids[0]).task;
  assert.deepEqual(first.items[0], { ...summary, has_open_blocking: false });
  const after = first.next_after;
  const cursor = JSON.parse(Buffer.from(after, 'base64url'));
  assert.deepEqual(cursor, {
    activation_id: box.activationId, commit_seq: 4, updated_at: first.items[1].updated_at, task_id: ids[1],
  });
  const last = box.listTasks(zhizhou, { after });
  assert.deepEqual(last.items.map(row => row.task_id), ids.slice(2));
  assert.equal(last.next_after, null);
  assert.equal(last.commit_seq, first.commit_seq);
  assert.deepEqual(box.listTasks(human).items, [...first.items, ...last.items]);

  const encode = fields => Buffer.from(JSON.stringify({ ...cursor, ...fields })).toString('base64url');
  for (const invalid of [null, 1, '', '!', after + '=', encode({ activation_id: 'other' }), encode({ commit_seq: '4' }),
    encode({ updated_at: 'yesterday' }), encode({ task_id: 'bad/id' }), encode({ extra: 1 })]) {
    assert.throws(() => box.listTasks(machine, { after: invalid }), { statusCode: 400, code: 'INVALID_CURSOR' });
  }
  for (const limit of [null, 0, 51, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => box.listTasks(human, { limit }), { statusCode: 400, code: 'INVALID_LIMIT' });
  }
  t.mock.timers.tick(1);
  await box.applyOperation(machine, {
    op_id: issueOpId(1), epoch_gen: 1, action: 'start_work', task_id: ids[2], work_rev: 1,
  });
  assert.throws(() => box.listTasks(machine, { after }), {
    statusCode: 409, code: 'CURSOR_STALE', message: '列表已更新，请重新从首页浏览。',
  });
  assert.equal(box.listTasks(human, { limit: 50 }).items[0].task_id, ids[2]);
}));

const eventCursor = event => `${event.commit_seq}:${event.event_index}`;

test('任务详情按复合游标向前翻页，页内保持正序并完整保留任务、提问和证据', t => withMailbox(t, async box => {
  const { task_id } = (await box.applyOperation(human, task())).result;
  const apply = (action, fields) => box.applyOperation(machine, {
    op_id: issueOpId(1), epoch_gen: 1, action, task_id, ...fields,
  });
  await apply('ask_question', { assigned_to: 'zhizhou', body: '请核对' });
  await apply('add_evidence', {
    criteria_rev: 1, criteria_ref: '一', origin_path: 'example.txt', target_ref: 'v1', content: '已核对',
  });
  await Promise.all(Array.from({ length: 111 }, () => apply('comment', { body: '评'.repeat(4000) })));
  const full = box.getTask(machine, task_id);
  assert.deepEqual(Object.keys(full).sort(), ['asks', 'events', 'evidence_items', 'task']);
  const detail = {
    ...full, asks_has_more: false, next_asks_before: null, evidence_has_more: false, next_evidence_before: null,
  };
  assert.deepEqual(box.getTask(human, task_id, {}), {
    ...detail, events: full.events.slice(-50), events_has_more: true, next_events_before: eventCursor(full.events.at(-50)),
  });
  assert.equal(full.asks.length, 1);
  assert.equal(full.evidence_items.length, 1);
  assert.ok(full.events.length > 100);
  const latest = box.getTask(machine, task_id, { eventsLimit: 100 });
  assert.equal(latest.events.length, 100);
  assert.deepEqual(latest, {
    ...detail, events: full.events.slice(-100), events_has_more: true, next_events_before: eventCursor(full.events.at(-100)),
  });
  const older = box.getTask(zhizhou, task_id, { eventsBefore: latest.next_events_before });
  assert.deepEqual(older, { ...detail, events: full.events.slice(0, -100), events_has_more: false, next_events_before: null });
  assert.deepEqual(box.getTask(human, task_id, { eventsLimit: 1, eventsBefore: eventCursor(full.events[0]) }), {
    ...detail, events: [], events_has_more: false, next_events_before: null,
  });
  assert.equal(box.getTask(machine, 'missing', { eventsLimit: 1 }), null);
  for (const bad of [1, '1', null, '', '0:0', '1:-1', '1:0:0', '01:0', '1:01', '1:1.0', ' 1:1', '1:0\n',
    '9007199254740992:0', '1:9007199254740992']) {
    assert.throws(() => box.getTask(machine, task_id, { eventsBefore: bad }), { statusCode: 400, code: 'INVALID_CURSOR' });
  }
  for (const field of ['eventsLimit', 'asksLimit', 'evidenceLimit', 'asksBefore', 'evidenceBefore']) {
    const limit = field.endsWith('Limit');
    for (const bad of [0, -1, 1.5, null, '1', Number.MAX_SAFE_INTEGER + 1, ...(limit ? [101] : [])]) {
      assert.throws(() => box.getTask(machine, task_id, { [field]: bad }), {
        statusCode: 400, code: limit ? 'INVALID_LIMIT' : 'INVALID_CURSOR',
      });
    }
  }
}));

test('单条翻页不跳过同一提交内验收之前的裁决事件', t => withMailbox(t, async box => {
  const { task_id } = (await box.applyOperation(human, task())).result;
  const apply = async (ctx, action, fields) => (await box.applyOperation(ctx, {
    op_id: issueOpId(1), epoch_gen: 1, action, task_id, ...fields,
  })).result;
  const { delivery_event_id } = await apply(machine, 'deliver', {
    criteria_rev: 1, work_rev: 1, evidence_ids: [], body: '提交验收',
  });
  const { ask_id, review_rev } = await apply(zhizhou, 'raise_objection', { body: '需要核对' });
  await apply(human, 'accept', {
    criteria_rev: 1, delivery_event_id, review_rev, decisions: [{ ask_id, reason: '已核对' }],
  });
  const { events } = box.getTask(machine, task_id);
  assert.equal(events.length, 5);
  assert.deepEqual(events.slice(-2).map(event => event.kind), ['ask_adjudicated', 'accepted']);
  assert.equal(events[3].commit_seq, events[4].commit_seq);
  let eventsBefore;
  for (let i = 4; i >= 0; i--) {
    const page = box.getTask(machine, task_id, { eventsLimit: 1, eventsBefore });
    assert.deepEqual(page.events, [events[i]]);
    assert.equal(page.events_has_more, i > 0);
    assert.equal(page.next_events_before, i > 0 ? eventCursor(events[i]) : null);
    eventsBefore = page.next_events_before;
  }
}));

test('大批提问和证据按各自 rowid 完整翻页，不泄露内部游标和证据正文', t => withMailbox(t, async box => {
  const { task_id } = (await box.applyOperation(human, task())).result;
  const apply = (action, fields) => box.applyOperation(machine, {
    op_id: issueOpId(1), epoch_gen: 1, action, task_id, ...fields,
  });
  await Promise.all(Array.from({ length: 175 }, () => [
    apply('ask_question', { assigned_to: 'zhizhou', body: '问'.repeat(4000) }),
    apply('add_evidence', {
      criteria_rev: 1, criteria_ref: '一', origin_path: 'log.txt', target_ref: 'v1', content: '证'.repeat(4000),
    }),
  ]).flat());
  const full = box.getTask(machine, task_id);
  assert.equal(full.asks.length, 175);
  assert.equal(full.evidence_items.length, 175);
  assert.ok(!('content' in full.evidence_items[0]));
  let asksBefore, evidenceBefore;
  for (let i = 0; i < 4; i++) {
    const page = box.getTask(machine, task_id, { eventsLimit: 1, asksLimit: 47, asksBefore, evidenceLimit: 53, evidenceBefore });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 1024 * 1024);
    for (const [name, rows, size, prior] of [
      ['asks', 'asks', 47, asksBefore], ['evidence', 'evidence_items', 53, evidenceBefore],
    ]) {
      const end = 175 - i * size;
      assert.deepEqual(page[rows], full[rows].slice(Math.max(0, end - size), end));
      assert.equal(page[name + '_has_more'], end > size);
      const next = page['next_' + name + '_before'];
      if (end > size) assert.ok(Number.isSafeInteger(next) && next > 0 && next < (prior ?? Infinity));
      else assert.equal(next, null);
    }
    asksBefore = page.next_asks_before;
    evidenceBefore = page.next_evidence_before;
  }
}));

test('自留信仅小龙可读完整正文，跨状态分页并拒绝过期游标', t => withMailbox(t, async box => {
  const apply = (action, fields) => box.applyOperation(human, { epoch_gen: 1, op_id: issueOpId(1), action, ...fields });
  const { task_id } = (await box.applyOperation(human, task())).result;
  const body = '完整正文'.repeat(100);
  const create = title => apply('create_reminder', { task_id, title, body });
  const open = (await create('进行中')).result;
  const snoozed = (await create('稍后')).result;
  const done = (await create('完成')).result;
  const snoozed_until = '2099-01-01T00:00:00.000Z';
  await apply('snooze_reminder', { reminder_id: snoozed.reminder_id, revision: 1, snoozed_until });
  await apply('complete_reminder', { reminder_id: done.reminder_id, revision: 1 });
  const first = box.listReminders(human, { limit: 2 });
  assert.equal(first.items.length, 2);
  const after = first.next_after;
  assert.equal(JSON.parse(Buffer.from(after, 'base64url')).reminder_id, first.items[1].reminder_id);
  const last = box.listReminders(human, { after });
  assert.equal(last.commit_seq, first.commit_seq);
  assert.equal(last.next_after, null);
  const items = [...first.items, ...last.items];
  assert.deepEqual(items.map(row => row.status).sort(), ['done', 'open', 'snoozed']);
  for (const row of items) {
    assert.deepEqual(row, box.getReminder(human, row.reminder_id));
    assert.equal(row.task_id, task_id);
    assert.equal(row.body, body);
    assert.equal(row.revision, row.status === 'open' ? 1 : 2);
    assert.equal(row.snoozed_until, row.status === 'snoozed' ? snoozed_until : null);
  }
  for (const ctx of [machine, zhizhou]) {
    const forbidden = { statusCode: 403, code: 'FORBIDDEN' };
    assert.throws(() => box.listReminders(ctx), forbidden);
    assert.throws(() => box.getReminder(ctx, open.reminder_id), forbidden);
    assert.throws(() => box.getReminder(ctx, 'bad/id'), forbidden);
    assert.equal(box.getBriefing(ctx).views.reminders[0].body, body.slice(0, 240));
  }
  assert.equal(box.getReminder(human, 'unknown'), null);
  for (const id of ['', 'bad/id', null, 'x'.repeat(129)]) {
    assert.throws(() => box.getReminder(human, id), { statusCode: 400, code: 'INVALID_OPERATION' });
  }
  assert.throws(() => box.listReminders(human, { limit: 0 }), { code: 'INVALID_LIMIT' });
  assert.throws(() => box.listTasks(human, { after }), { code: 'INVALID_CURSOR' });
  await apply('reopen_reminder', { reminder_id: done.reminder_id, revision: 2 });
  assert.throws(() => box.listReminders(human, { after }), { statusCode: 409, code: 'CURSOR_STALE' });
}));

test('个人回执按角色隔离，以最后的提交号严格向前翻页', t => withMailbox(t, async box => {
  assert.deepEqual(box.listReceipts(human), { items: [], next_before: null });
  const created = await box.applyOperation(human, task());
  const { task_id } = created.result;
  const comment = { op_id: issueOpId(1), epoch_gen: 1, action: 'comment', task_id, body: '确认' };
  const a = await box.applyOperation(machine, comment);
  const b = await box.applyOperation(zhizhou, comment);
  const reminder = await box.applyOperation(human, {
    op_id: issueOpId(1), epoch_gen: 1, action: 'create_reminder', title: '记录', body: '跟进', task_id,
  });
  const first = box.listReceipts(human, { limit: 1 });
  const { result_json, request_hash, ...fields } = reminder.receipt;
  assert.deepEqual(first, {
    items: [{ ...fields, task_id, reminder_id: reminder.result.reminder_id, result: reminder.result }],
    next_before: reminder.commit_seq,
  });
  await box.applyOperation(human, task());
  const last = box.listReceipts(human, { before: first.next_before, limit: 1 });
  assert.equal(last.next_before, null);
  assert.deepEqual(last.items.map(row => row.commit_seq), [created.commit_seq]);
  assert.equal(last.items[0].reminder_id, null);
  for (const [actor, expected] of [[machine, a], [zhizhou, b]]) {
    const { items, next_before } = box.listReceipts(actor);
    assert.equal(next_before, null);
    assert.equal(items.length, 1);
    assert.equal(items[0].actor, actor.actor);
    assert.equal(items[0].commit_seq, expected.commit_seq);
    assert.deepEqual(items[0].result, expected.result);
  }
  for (const before of [0, -1, 1.5, null, '3', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => box.listReceipts(machine, { before }), { statusCode: 400, code: 'INVALID_CURSOR' });
  }
  assert.throws(() => box.listReceipts(machine, { limit: 51 }), { statusCode: 400, code: 'INVALID_LIMIT' });
}));

test('验收后复核失败生成 review_failure，任务列表和最新完成摘要同步标记阻断', t => withMailbox(t, async (box, dataDir) => {
  const { task_id } = (await box.applyOperation(human, task())).result;
  const delivery = await box.applyOperation(machine, {
    op_id: issueOpId(1), epoch_gen: 1, action: 'deliver', task_id, criteria_rev: 1,
    work_rev: 1, evidence_ids: [], body: '提交验收',
  });
  const target = { task_id, criteria_rev: 1, delivery_event_id: delivery.result.delivery_event_id };
  await box.applyOperation(human, {
    op_id: issueOpId(1), epoch_gen: 1, action: 'accept', ...target, review_rev: delivery.result.review_rev,
  });
  assert.equal(box.getBriefing(machine).views.recent_completed[0].has_open_blocking, false);
  await box.applyOperation(zhizhou, {
    op_id: issueOpId(1), epoch_gen: 1, action: 'reverify', ...target, result: 'fail',
  });
  assert.equal(box.getTask(human, task_id).asks[0].kind, 'review_failure');
  const [completed] = box.getBriefing(zhizhou).views.recent_completed;
  assert.equal(completed.status, 'accepted');
  assert.equal(completed.has_open_blocking, true);
  assert.equal(box.listTasks(machine).items[0].has_open_blocking, true);
  await box.close();
  assert.deepEqual((await readLatestBriefing(dataDir)).briefing.views.recent_completed, [completed]);
}));

test('服务入口在加锁前校验参数与目录，正常打开暴露冻结的激活身份', async t => {
  const dataDir = join(await directory(t), 'data');
  for (const open of [openMailbox, openMailboxForServer, restoreDatabase, backupOffline]) {
    await assert.rejects(open({ dataDir }), { code: 'DATA_DIR_MISSING' });
  }
  await assert.rejects(fs.stat(dataDir), { code: 'ENOENT' });
  const initial = await initDatabase({ dataDir });
  await assert.rejects(openMailboxForServer({ dataDir: join(dataDir, 'epoch_gen.json') }), { code: 'DATA_DIR_INVALID' });
  for (const open of [openMailbox, openMailboxForServer]) {
    const box = await open({ dataDir });
    try {
      assert.ok(Object.isFrozen(box));
      assert.equal(box.mode, 'active');
      assert.equal(box.epochGen, initial.epochGen);
      assert.equal(box.activationId, initial.activationId);
      await assert.rejects(openMailboxForServer({ dataDir }), { code: 'EDATADIRLOCKED' });
      await assert.rejects(openMailboxForServer({ dataDir, publishWaitMs: -1 }), RangeError);
      await assert.rejects(openMailboxForServer({ dataDir, keepBriefings: 0 }), RangeError);
    } finally {
      await box.close();
    }
  }
});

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
    for (const read of ['getTask', 'getEvidence', 'getReceipt', 'getBriefing', 'listTasks', 'listReminders', 'getReminder', 'listReceipts']) {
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
    for (const read of ['getBriefing', 'listTasks', 'listReminders', 'getReminder', 'listReceipts']) {
      assert.throws(() => box[read](human), closed);
    }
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
  await assert.rejects(openMailbox({ dataDir }), { code: 'ERR_DB_MISSING' });
  await assert.rejects(fs.stat(path), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(marker), active);
});

async function assertDegraded(dataDir, faultCode) {
  const box = await openMailboxForServer({ dataDir });
  try {
    assert.ok(Object.isFrozen(box));
    assert.deepEqual(box, {
      mode: 'degraded', dataDir, epochGen: null, activationId: null, faultCode,
      faultMessage: box.faultMessage, close: box.close,
    });
    assert.match(box.faultMessage, /^[\p{Script=Han}，。]+$/u);
    for (const open of [openMailbox, openMailboxForServer, restoreDatabase, backupOffline]) {
      await assert.rejects(open({ dataDir }), { code: 'EDATADIRLOCKED' });
    }
  } finally {
    await Promise.all([box.close(), box.close()]);
  }
  await assert.rejects(fs.stat(join(dataDir, '.dragonmailbox.lock')), { code: 'ENOENT' });
}

test('仅服务入口对代次标记、恢复和数据库故障持锁降级，关闭后允许再次打开', async t => {
  const dataDir = await directory(t);
  const marker = join(dataDir, 'epoch_gen.json');
  await assertDegraded(dataDir, 'ERR_EPOCH_MARKER');
  for (const invalid of ['{', '{}', Buffer.of(0xff)]) {
    await fs.writeFile(marker, invalid);
    await assertDegraded(dataDir, 'ERR_EPOCH_MARKER');
  }
  await fs.writeFile(marker, JSON.stringify({
    state: 'restoring', previous_gen: 1, epoch_gen: 2, activation_id: 'next',
    backup_id: 'missing', backup_sha256: '0'.repeat(64),
  }));
  await assertDegraded(dataDir, 'ERR_RESTORE_FAILED');
  await fs.unlink(marker);
  await initDatabase({ dataDir });
  const path = getGenerationDbPath(dataDir, 1);
  const bytes = await fs.readFile(path);
  for (const [sql, code] of [
    ['DROP TRIGGER events_no_update', 'ERR_DB_SCHEMA'],
    ['DELETE FROM operation_receipts', 'ERR_DB_ANCHOR'],
  ]) {
    {
      using db = new DatabaseSync(path);
      db.exec(sql);
    }
    await assertDegraded(dataDir, code);
    await fs.writeFile(path, bytes);
  }
  await fs.writeFile(path, 'bad database');
  await assertDegraded(dataDir, 'ERR_DB_CORRUPT');
  await fs.unlink(path);
  await assertDegraded(dataDir, 'ERR_DB_MISSING');
  await assert.rejects(fs.stat(path), { code: 'ENOENT' });
  await fs.writeFile(path, bytes);
  const reopened = await openMailboxForServer({ dataDir });
  await reopened.close();
  assert.equal(reopened.mode, 'active');
});

test('取锁后读取代次标记时目录已消失，服务报目录缺失并释放锁', async t => {
  const dataDir = join(await directory(t), 'data');
  await fs.mkdir(dataDir);
  const readFile = fs.readFile;
  const probe = t.mock.method(fs, 'readFile', async (path, ...args) => {
    if (path === join(dataDir, 'epoch_gen.json')) await fs.rename(dataDir, dataDir + '.moved');
    return readFile(path, ...args);
  });
  await assert.rejects(openMailboxForServer({ dataDir }).then(box => box.close()), { code: 'DATA_DIR_MISSING' });
  probe.mock.restore();
  await fs.mkdir(dataDir);
  await assertDegraded(dataDir, 'ERR_EPOCH_MARKER');
});

test('SQL、只读、I/O 和打开失败不会触发初始化隔离重建或服务降级', async t => {
  const dataDir = await directory(t);
  await assert.rejects(initDatabase({ dataDir, crashHook(stage) {
    if (stage === 'after_init_db') throw new Error('interrupted');
  } }), /interrupted/);
  const dbPath = getGenerationDbPath(dataDir, 1);
  const bytes = await fs.readFile(dbPath);
  for (const pending of [true, false]) {
    for (const [errcode, code] of [[1], [21], [8, 'ERR_DB_PERMISSION'], [10, 'ERR_DB_IO'], [14, 'ERR_DB_IO']]) {
      const cause = Object.assign(new Error('SQLite'), { code: 'ERR_SQLITE_ERROR', errcode });
      const prepare = t.mock.method(DatabaseSync.prototype, 'prepare', () => { throw cause; });
      const result = pending ? initDatabase({ dataDir }) : openMailboxForServer({ dataDir }).then(box => box.close());
      await assert.rejects(result, error => code ? error.code === code && error.cause === cause : error === cause);
      prepare.mock.restore();
      assert.deepEqual(await fs.readdir(join(dataDir, 'generations')), ['1']);
      assert.deepEqual(await fs.readFile(dbPath), bytes);
    }
    if (pending) await initDatabase({ dataDir });
  }
  const box = await openMailboxForServer({ dataDir });
  await box.close();
  assert.equal(box.mode, 'active');
});

test('初始化开库后查询提交号、续作核对锚点遇到 SQLITE_IOERR 均映射为 ERR_DB_IO', async t => {
  const dataDir = await directory(t);
  const prepare = DatabaseSync.prototype.prepare;
  // 首次初始化在提交号查询处中断。续作时先让开库校验读取锚点，再中断初始化自己的查询。
  for (const [query, occurrence] of [[/SELECT max\(commit_seq\)/i, 1], [/action = 'activate_epoch'/i, 2]]) {
    const cause = Object.assign(new Error('SQLITE_IOERR'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
    let matches = 0;
    const probe = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (query.test(sql) && ++matches === occurrence) throw cause;
      return prepare.call(this, sql);
    });
    await assert.rejects(initDatabase({ dataDir }), error => error.code === 'ERR_DB_IO' && error.cause === cause);
    probe.mock.restore();
    await assert.rejects(fs.stat(join(dataDir, 'epoch_gen.json')), { code: 'ENOENT' });
    assert.deepEqual(await fs.readdir(join(dataDir, 'generations')), ['1']);
  }
  assert.equal((await initDatabase({ dataDir })).commitSeq, 1);
});

test('续恢复遇到 SQLite 语法、权限、I/O 错误直接拒启并释放锁', async t => {
  const dataDir = await directory(t);
  await fs.writeFile(join(dataDir, 'epoch_gen.json'), JSON.stringify({
    state: 'restoring', previous_gen: 1, epoch_gen: 2, activation_id: 'next',
    backup_id: 'missing', backup_sha256: '0'.repeat(64),
  }));
  const readFile = fs.readFile;
  for (const [errcode, code] of [[1], [21], [8, 'ERR_DB_PERMISSION'], [10, 'ERR_DB_IO'], [14, 'ERR_DB_IO']]) {
    let first = true;
    const cause = Object.assign(new Error('SQLite'), { code: 'ERR_SQLITE_ERROR', errcode });
    const probe = t.mock.method(fs, 'readFile', async (...args) => {
      if (!first) throw cause;
      first = false;
      return readFile(...args);
    });
    await assert.rejects(openMailboxForServer({ dataDir }).then(box => box.close()),
      error => code ? error.code === code && error.cause === cause : error === cause);
    probe.mock.restore();
  }
  await assertDegraded(dataDir, 'ERR_RESTORE_FAILED');
});

test('服务启动时权限异常与未分类程序错误原样抛出并释放锁', async t => {
  const dataDir = await directory(t);
  await initDatabase({ dataDir });
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  const read = t.mock.method(fs, 'readFile', async () => { throw denied; });
  await assert.rejects(openMailboxForServer({ dataDir }), error => error === denied);
  read.mock.restore();

  await fs.unlink(join(dataDir, 'briefings', 'briefing.1.1.json'));
  const bug = new TypeError('unexpected');
  const rename = t.mock.method(fs, 'rename', async () => { throw bug; });
  await assert.rejects(openMailboxForServer({ dataDir }).then(box => box.close()), error => error === bug);
  rename.mock.restore();
  const box = await openMailboxForServer({ dataDir });
  await box.close();
  assert.equal(box.mode, 'active');
});

test('离线备份仅从活跃代次读取，遇到可恢复的 restoring 标记不推进恢复', async t => {
  const dataDir = await directory(t);
  const marker = join(dataDir, 'epoch_gen.json');
  await assert.rejects(backupOffline({ dataDir }), { code: 'ENOENT' });
  await fs.writeFile(marker, '{}');
  await assert.rejects(backupOffline({ dataDir }), { code: 'ERR_EPOCH_MARKER' });
  await fs.unlink(marker);
  const initial = await initDatabase({ dataDir });
  const box = await openMailbox({ dataDir });
  try {
    await assert.rejects(backupOffline({ dataDir }), { code: 'EDATADIRLOCKED' });
    await box.applyOperation(human, task());
  } finally {
    await box.close();
  }

  const { backupId, manifest } = await backupOffline({ dataDir });
  assert.equal(manifest.activation_id, initial.activationId);
  assert.equal(manifest.commit_seq, 2);
  const pending = {
    state: 'restoring', epoch_gen: 2, previous_gen: 1, activation_id: 'resume',
    backup_id: backupId, backup_sha256: manifest.sha256,
  };
  await fs.writeFile(marker, JSON.stringify(pending));
  const backups = await fs.readdir(join(dataDir, 'backups'));
  await assert.rejects(backupOffline({ dataDir }), { code: 'ERR_RESTORE_IN_PROGRESS' });
  assert.deepEqual(await readEpochMarker(dataDir), pending);
  assert.deepEqual(await fs.readdir(join(dataDir, 'backups')), backups);
  await assert.rejects(fs.stat(join(dataDir, 'generations', '2')), { code: 'ENOENT' });
  const resumed = await openMailboxForServer({ dataDir });
  await resumed.close();
  assert.equal(resumed.mode, 'active');
  assert.equal(resumed.epochGen, 2);
  assert.equal(resumed.activationId, 'resume');
});

test('续恢复时只有小于备份的半截副本可在 SQLite I/O 失败后重新复制', async t => {
  const dataDir = await directory(t);
  await initDatabase({ dataDir });
  const { backupId, backupPath, manifest } = await backupOffline({ dataDir });
  await fs.writeFile(join(dataDir, 'epoch_gen.json'), JSON.stringify({
    state: 'restoring', epoch_gen: 2, previous_gen: 1, activation_id: 'retry',
    backup_id: backupId, backup_sha256: manifest.sha256,
  }));
  await fs.mkdir(join(dataDir, 'generations', '2'));
  const dbPath = getGenerationDbPath(dataDir, 2);
  await fs.copyFile(backupPath, dbPath);
  const cause = Object.assign(new Error('SQLite'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
  const prepare = DatabaseSync.prototype.prepare;
  let failOnce = true;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (...args) {
    if (failOnce && this.location()?.endsWith('DragonMailbox.db')) {
      failOnce = false;
      throw cause;
    }
    return prepare.apply(this, args);
  });
  await assert.rejects(openMailboxForServer({ dataDir }).then(box => box.close()),
    error => error.code === 'ERR_DB_IO' && error.cause === cause);
  assert.deepEqual(await fs.readFile(dbPath), await fs.readFile(backupPath));
  await fs.truncate(dbPath, 4096);
  failOnce = true;
  const resumed = await openMailboxForServer({ dataDir });
  await resumed.close();
  assert.equal(failOnce, false);
  assert.equal(resumed.mode, 'active');
  assert.equal(resumed.epochGen, 2);
  assert.equal(resumed.activationId, 'retry');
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

test('初始化续作遇到非初始化锚点时拒绝替换已有代次', async t => {
  const dataDir = await directory(t);
  await assert.rejects(initDatabase({
    dataDir, crashHook(stage) { if (stage === 'after_init_db') throw new Error('stop'); },
  }), /stop/);
  const path = getGenerationDbPath(dataDir, 1);
  {
    using db = new DatabaseSync(path);
    db.exec("UPDATE operation_receipts SET result_json = json_set(result_json, '$.source', 'restore')");
  }
  await assert.rejects(initDatabase({ dataDir }), { code: 'ERR_DB_ANCHOR' });
  assert.deepEqual(await fs.readdir(join(dataDir, 'generations')), ['1']);
  await assert.rejects(fs.stat(join(dataDir, 'epoch_gen.json')), { code: 'ENOENT' });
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
  await assertDegraded(regDir, 'ERR_DB_BEHIND_BRIEFING');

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
