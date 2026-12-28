import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { renderHome } from '../src/channels/web/html.mjs';
import { loadSchemaSql } from '../src/core/database.mjs';
import { initDatabase, openMailbox } from '../src/core/mailbox-core.mjs';
import { applyInTransaction } from '../src/core/operations.mjs';
import { captureBriefing, captureInbox, getTaskDetail, getWebTaskDetail } from '../src/core/queries.mjs';
import { BRIEFING_FORMAT_VERSION } from '../src/shared/briefing.mjs';
import { issueOpId } from '../src/shared/protocol.mjs';

const human = { actor: 'xiaolong', channel: 'web' };
const codex = { actor: 'codex', channel: 'machine' };
const zhizhou = { actor: 'zhizhou', channel: 'machine' };
const taskFields = { title: '交付报告', assignee: 'codex', requirement: '原始需求', acceptance_criteria: '包含结论' };
const operation = (action, fields) => ({ op_id: issueOpId(1), epoch_gen: 1, action, ...fields });
const cursor = event => `${event.commit_seq}:${event.event_index}`;

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(loadSchemaSql());
  const apply = (ctx, action, fields) => applyInTransaction(db, ctx, operation(action, fields), { epochGen: 1 }).result;
  const create = () => apply(human, 'create_task', taskFields).task_id;
  const deliver = (task_id, body = '已交付') => {
    const { delivery_event_id, review_rev } = apply(codex, 'deliver', {
      task_id, work_rev: 1, criteria_rev: 1, body, evidence_ids: [],
    });
    return { task_id, delivery_event_id, criteria_rev: 1, review_rev };
  };
  return { db, apply, create, deliver };
}

test('首页和网页详情仅小龙网页可读，校验条数和复合游标，保留原有门面', async t => {
  const dataDir = await fs.mkdtemp(join(tmpdir(), 'DragonMailbox inbox '));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5 }));
  await initDatabase({ dataDir });
  const box = await openMailbox({ dataDir });
  try {
    for (const ctx of [zhizhou, codex, { ...human, channel: 'machine' }, { ...codex, channel: 'web' }, null]) {
      const forbidden = { statusCode: 403, code: 'FORBIDDEN' };
      assert.throws(() => box.getInbox(ctx), forbidden);
      assert.throws(() => box.getWebTaskDetail(ctx, 'missing'), forbidden);
    }
    const invalid = { statusCode: 400, code: 'INVALID_LIMIT' };
    for (const limit of [0, -1, null, 1.5, '2', 101, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => box.getInbox(human, { limit }), invalid);
      assert.throws(() => box.getWebTaskDetail(human, 'missing', { eventsLimit: limit }), invalid);
    }
    assert.throws(() => box.getInbox(human, { limit: 21 }), invalid);
    for (const eventsBefore of [null, 1, '', '1', '0:1', '1:-1', '1:01', '01:0', '1:9007199254740992']) {
      assert.throws(() => box.getWebTaskDetail(human, 'missing', { eventsBefore }), {
        statusCode: 400, code: 'INVALID_CURSOR',
      });
    }
    assert.equal(box.getWebTaskDetail(human, 'missing', { eventsLimit: 100 }), null);
    const empty = { total: 0, items: [], has_more: false };
    assert.deepEqual(box.getInbox(human), {
      commit_seq: 1, pending_decisions: empty, pending_reviews: empty, recent_messages: empty, wish_progress: empty,
    });
    const { task_id } = (await box.applyOperation(human, operation('create_task', taskFields))).result;
    const original = box.getTask(codex, task_id);
    assert.deepEqual(box.getWebTaskDetail(human, task_id), {
      task: original.task, current_delivery: null, latest_reverification: null,
      blocking_asks: [], open_asks: [], resolved_asks: [], resolved_asks_has_more: false,
      events: original.events, events_has_more: false, next_events_before: null,
    });
    assert.equal(box.getInbox(human, { limit: 1 }).wish_progress.items[0].task_id, task_id);
    assert.equal(box.getBriefing(zhizhou).views.waiting_for_others[0].task_id, task_id);
  } finally {
    await box.close();
  }
});

test('四区在截断前按问题或任务计数，同一更新时间按任务号倒序，原摘要仍为五区各限 20 条', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T00:00:00Z') });
  const { db, create, apply, deliver } = fixture(t);
  const ids = [];
  for (let i = 0; i < 23; i++) {
    const task_id = create();
    ids.push(task_id);
    deliver(task_id);
    apply(codex, 'ask_question', { task_id, assigned_to: 'xiaolong', body: '是否补充？' });
  }
  apply(zhizhou, 'raise_objection', { task_id: ids[0], body: '缺少依据' });
  const identity = { epochGen: 1, activationId: 'first' };
  const before = captureBriefing(db, identity);
  assert.equal(BRIEFING_FORMAT_VERSION, 1);
  assert.deepEqual(Object.keys(before.views), [
    'waiting_for_xiaolong', 'waiting_for_others', 'recent_completed', 'recent_receipts', 'reminders',
  ]);
  assert.equal(before.views.waiting_for_xiaolong.length, 20);
  for (const limit of [undefined, 1, 20]) {
    const { commit_seq, ...sections } = captureInbox(db, { limit });
    assert.equal(commit_seq, 70);
    for (const [name, section] of Object.entries(sections)) {
      assert.equal(section.total, name === 'pending_decisions' ? 24 : 23);
      assert.equal(section.items.length, limit ?? 5);
      assert.equal(section.has_more, true);
    }
    const sorted = [...ids].sort().reverse();
    const firstIds = section => section.items.map(item => item.task_id);
    assert.deepEqual(firstIds(sections.pending_reviews), sorted.slice(0, limit ?? 5));
    assert.deepEqual(firstIds(sections.wish_progress), [ids[0], ...sorted.filter(id => id !== ids[0])].slice(0, limit ?? 5));
    assert.deepEqual(firstIds(sections.recent_messages), [ids[0], ...ids.slice(1).reverse()].slice(0, limit ?? 5));
    assert.equal(sections.wish_progress.items[0].has_open_blocking, true);
    assert.deepEqual(sections, JSON.parse(JSON.stringify(sections)));
  }
  assert.deepEqual(captureBriefing(db, identity), before);
});

test('按任务选最后一条机器消息，排除本人、状态和技术事件，进度可独立更新', t => {
  const { db, create, apply } = fixture(t);
  const task_id = create();
  const other = create();
  apply(codex, 'start_work', { task_id: other, work_rev: 1 });
  apply(codex, 'comment', { task_id, body: '旧消息' });
  const body = '新'.repeat(239) + '🐉';
  const { event_id } = apply(zhizhou, 'comment', { task_id, body: body + '尾' });
  apply(human, 'comment', { task_id, body: '自己的回复' });
  apply(codex, 'report_progress', { task_id, body: '进展'.repeat(121) });
  apply(codex, 'add_evidence', {
    task_id, criteria_rev: 1, criteria_ref: '一', origin_path: 'report.txt', target_ref: 'v1', content: '结果',
  });
  const { recent_messages, wish_progress } = captureInbox(db);
  const { events, task } = getTaskDetail(db, task_id);
  assert.deepEqual(recent_messages, {
    total: 1, has_more: false, items: [{
      task_id, title: task.title, status: 'open', event_id, kind: 'comment', actor: 'zhizhou',
      body, commit_seq: 5, event_index: 0, created_at: events[2].created_at,
    }],
  });
  assert.deepEqual(wish_progress.items.find(item => item.task_id === task_id), {
    task_id, title: task.title, status: 'open', assignee: 'codex', updated_at: task.updated_at,
    latest_event_kind: 'progress', latest_event_actor: 'codex', latest_event_at: events.at(-2).created_at,
    latest_summary: '进展'.repeat(120), has_open_blocking: false, pending_severity: null, waiting_for: 'codex',
  });
});

for (const [sender, action, body, reason] of [
  [zhizhou, 'request_evidence', '请提供截图', '已找到截图'],
  [codex, 'ask_question', '采用哪个版本？', '版本已确认'],
]) {
  test(`${sender.actor} 撤回后最近来信与愿望进度同步显示撤回理由，小龙的撤回不覆盖来信`, t => {
    const { db, create, apply } = fixture(t);
    const task_id = create();
    const { ask_id } = apply(sender, action, { task_id, assigned_to: 'xiaolong', body });
    apply(sender, 'withdraw_ask', { task_id, ask_id, reason });

    const inbox = captureInbox(db);
    const [message] = inbox.recent_messages.items;
    const [progress] = inbox.wish_progress.items;
    assert.equal(inbox.recent_messages.total, 1);
    assert.equal(message.kind, 'ask_withdrawn');
    assert.equal(message.actor, sender.actor);
    assert.equal(message.body, reason);
    assert.equal(progress.latest_event_kind, message.kind);
    assert.equal(progress.latest_event_actor, message.actor);
    assert.equal(progress.latest_event_at, message.created_at);
    assert.equal(progress.latest_summary, message.body);
    assert.equal(progress.status, message.status);
    assert.equal(progress.pending_severity, null);
    assert.equal(progress.waiting_for, 'codex');
    const html = renderHome(inbox);
    for (const section of ['最近来信', '愿望进度']) {
      const content = html.split(`<h2>${section}</h2>`)[1].split('</section>')[0];
      assert.ok(content.includes(reason));
      assert.ok(!content.includes(body));
    }

    const own = apply(human, 'ask_question', { task_id, assigned_to: sender.actor, body: '还需补充吗？' });
    apply(human, 'withdraw_ask', { task_id, ask_id: own.ask_id, reason: '不必补充' });
    assert.deepEqual(captureInbox(db).recent_messages, inbox.recent_messages);
  });
}

test('愿望进度显示最新答复、撤回与裁决，等待角色只取当前未决项或任务状态', t => {
  const { db, create, apply, deliver } = fixture(t);
  const task_id = create();
  function check(kind, summary, waiting, severity, text) {
    const inbox = captureInbox(db);
    const [item] = inbox.wish_progress.items;
    assert.equal(item.latest_event_kind, kind);
    assert.equal(item.latest_summary, summary);
    assert.equal(item.waiting_for, waiting);
    assert.equal(item.pending_severity, severity);
    assert.equal(item.has_open_blocking, severity === 'blocking');
    const progress = renderHome(inbox).split('<h2>愿望进度</h2>')[1].split('</section>')[0];
    assert.match(progress, text);
    assert.doesNotMatch(progress, /已寄出|等待.*回复/);
    return inbox.recent_messages.items[0];
  }
  const question = apply(human, 'ask_question', { task_id, assigned_to: 'zhizhou', body: '版本号？' });
  check('ask_opened', '版本号？', 'zhizhou', 'normal', /等待纸舟答复/);
  apply(zhizhou, 'answer_ask', { task_id, ask_id: question.ask_id, body: '版本二' });
  const answer = check('ask_answered', '版本二', 'codex', null, /等待Codex跟进[\s\S]*已答复.*版本二/);
  assert.equal(answer.kind, 'ask_answered');
  assert.equal(answer.body, '版本二');
  deliver(task_id);
  const other = apply(human, 'request_evidence', { task_id, assigned_to: 'zhizhou', body: '补充截图' });
  const objection = apply(codex, 'raise_objection', { task_id, body: '旧异议' });
  apply(human, 'withdraw_ask', { task_id, ask_id: other.ask_id, reason: '已获取' });
  check('ask_withdrawn', '已获取', 'xiaolong', 'blocking', /等待小龙裁决[\s\S]*已撤回.*已获取/);
  apply(human, 'adjudicate_ask', { task_id, ask_id: objection.ask_id, reason: '核对无误' });
  const last = check('ask_adjudicated', '核对无误', 'xiaolong', null, /等待小龙验收[\s\S]*已裁决.*核对无误/);
  assert.equal(last.kind, 'objection_raised');
  assert.equal(last.body, '旧异议');
  assert.doesNotMatch(renderHome(captureInbox(db)).split('<h2>愿望进度</h2>')[1], /旧异议|有阻断|等待小龙裁决/);
});

test('六个愿望中最早的愿望报告进展后回到首页前五，仍排在未决阻断之后', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T00:00:00Z') });
  const { db, create, apply } = fixture(t);
  const ids = Array.from({ length: 6 }, () => {
    t.mock.timers.tick(1000);
    return create();
  });
  const [task_id, blocked] = ids;
  apply(zhizhou, 'raise_objection', { task_id: blocked, body: '缺少依据' });
  assert.ok(!captureInbox(db).wish_progress.items.some(row => row.task_id === task_id));
  t.mock.timers.tick(1000);
  apply(codex, 'report_progress', { task_id, body: '刚刚完成' });
  const { wish_progress, recent_messages } = captureInbox(db);
  assert.deepEqual(wish_progress.items.map(row => row.task_id), [blocked, task_id, ids[5], ids[4], ids[3]]);
  assert.equal(wish_progress.items[1].latest_summary, '刚刚完成');
  assert.equal(wish_progress.items[1].latest_event_at, new Date().toISOString());
  assert.ok(!recent_messages.items.some(row => row.task_id === task_id));
});

test('已验收任务的未决阻断项置顶，待验收与无法核验分别展示当前交付的复核结果', t => {
  const { db, create, apply, deliver } = fixture(t);
  const accepted = deliver(create());
  apply(human, 'accept', accepted);
  const pinned = apply(zhizhou, 'reverify', {
    task_id: accepted.task_id, criteria_rev: 1, delivery_event_id: accepted.delivery_event_id,
    result: 'fail', body: '异'.repeat(241),
  });
  const ready = deliver(create(), '稿'.repeat(241));
  const blocking = apply(codex, 'raise_objection', { task_id: ready.task_id, body: '缺少数据' });
  const normal = apply(codex, 'ask_question', { task_id: ready.task_id, body: '进度？', assigned_to: 'xiaolong' });
  apply(codex, 'ask_question', { task_id: ready.task_id, body: '请复核', assigned_to: 'zhizhou' });
  const other = deliver(create());
  apply(human, 'mark_unverifiable', { ...other, reason: '缺少环境' });
  const verify = { task_id: other.task_id, criteria_rev: 1, delivery_event_id: other.delivery_event_id, result: 'pass' };
  apply(codex, 'reverify', verify);
  const reviews = () => captureInbox(db).pending_reviews.items;
  assert.equal(reviews().find(row => row.task_id === other.task_id).is_independent, false);
  apply(zhizhou, 'reverify', verify);

  const { pending_decisions, pending_reviews, wish_progress } = captureInbox(db, { limit: 3 });
  assert.equal(pending_decisions.total, 3);
  assert.equal(pending_decisions.has_more, false);
  assert.deepEqual(pending_decisions.items.map(row => [row.ask_id, row.pinned]), [
    [pinned.ask_id, true], [blocking.ask_id, false], [normal.ask_id, false],
  ]);
  assert.deepEqual(pending_decisions.items[0], {
    ask_id: pinned.ask_id, task_id: accepted.task_id, title: taskFields.title, task_status: 'accepted',
    kind: 'review_failure', severity: 'blocking', pinned: true, status: 'open', raised_by: 'zhizhou',
    assigned_to: 'xiaolong', body: '异'.repeat(240), commit_seq: 4,
    created_at: getTaskDetail(db, accepted.task_id).asks[0].created_at,
    source_delivery_event_id: accepted.delivery_event_id, source_criteria_rev: 1,
  });
  assert.equal(wish_progress.total, 2);
  assert.equal(wish_progress.items[0].task_id, ready.task_id);
  assert.equal(pending_reviews.total, 2);
  const { requirement, acceptance_criteria, created_at, ...summary } = getTaskDetail(db, ready.task_id).task;
  assert.deepEqual(pending_reviews.items.find(row => row.task_id === ready.task_id), {
    ...summary, status: 'ready_for_review', has_open_blocking: true, delivery_summary: '稿'.repeat(240),
    verification_result: null, is_independent: null,
  });
  const unverifiable = pending_reviews.items.find(row => row.task_id === other.task_id);
  assert.equal(unverifiable.status, 'unverifiable');
  assert.equal(unverifiable.verification_result, 'pass');
  assert.equal(unverifiable.is_independent, true);
  assert.equal(unverifiable.has_open_blocking, false);
});

test('进度以有效事件为准，退回、转交和修改验收条件后不回退到旧交付或原始需求', t => {
  const { db, create, apply, deliver } = fixture(t);
  for (const [action, fields, kind, summary] of [
    ['return', { expected_status: 'ready_for_review', reason: '重做' }, 'returned', '重做'],
    ['reassign', { assignee: 'zhizhou', reason: '交接' }, 'reassigned', '交接'],
    ['change_criteria', { acceptance_criteria: '新增附表' }, 'criteria_changed', '新增附表'],
  ]) {
    const task_id = create();
    const delivery = deliver(task_id, '旧交付');
    const progress = () => captureInbox(db).wish_progress.items.find(item => item.task_id === task_id);
    assert.equal(progress().latest_summary, '旧交付');
    apply(zhizhou, 'reverify', {
      task_id, delivery_event_id: delivery.delivery_event_id, criteria_rev: 1, result: 'pass', body: '旧复核',
    });
    apply(codex, 'report_progress', { task_id, body: '更新中' });
    assert.equal(progress().latest_summary, '更新中');
    apply(human, action, action === 'return' ? { ...delivery, ...fields } : { task_id, ...fields });
    const detail = getWebTaskDetail(db, task_id);
    assert.equal(detail.task.current_delivery_event_id, null);
    assert.equal(detail.current_delivery, null);
    assert.equal(detail.latest_reverification, null);
    assert.equal(progress().latest_event_kind, kind);
    assert.equal(progress().latest_summary, summary);
  }
});

test('大批积压中交付、复核与全部未决项独立于事件页，同一次提交的事件也可完整翻页', t => {
  const { db, create, apply, deliver } = fixture(t);
  const task_id = create();
  const verify = (delivery, ctx) => apply(ctx, 'reverify', {
    task_id, criteria_rev: 1, delivery_event_id: delivery.delivery_event_id, result: 'pass', body: '复核通过',
  });
  verify(deliver(task_id, '旧版'), zhizhou);
  const current = deliver(task_id, '新版');
  assert.equal(getWebTaskDetail(db, task_id).latest_reverification, null);
  assert.equal(captureInbox(db).pending_reviews.items[0].verification_result, null);
  verify(current, codex);
  const latest = verify(current, zhizhou);
  const decisions = [];
  let review_rev = current.review_rev;
  for (let i = 0; i < 51; i++) {
    const objection = apply(codex, 'raise_objection', { task_id, body: '待裁决 ' + i });
    decisions.push({ ask_id: objection.ask_id, reason: '已核对' });
    review_rev = objection.review_rev;
  }
  apply(human, 'mark_unverifiable', { ...current, review_rev, decisions, reason: '缺少环境' });
  const single = getWebTaskDetail(db, task_id, { eventsLimit: 1 });
  assert.equal(single.events.length, 1);
  const [marked] = single.events;
  assert.equal(marked.kind, 'marked_unverifiable');
  assert.equal(single.next_events_before, cursor(marked));
  const preceding = getWebTaskDetail(db, task_id, { eventsLimit: 1, eventsBefore: single.next_events_before });
  assert.equal(preceding.events.length, 1);
  assert.equal(preceding.events[0].kind, 'ask_adjudicated');
  assert.equal(preceding.events[0].commit_seq, marked.commit_seq);
  assert.equal(preceding.events[0].event_index, marked.event_index - 1);

  for (let i = 0; i < 53; i++) {
    apply(codex, 'raise_objection', { task_id, body: '阻断 ' + i });
    apply(zhizhou, 'ask_question', { task_id, assigned_to: 'codex', body: '提问 ' + i });
  }

  const full = getTaskDetail(db, task_id);
  assert.deepEqual(Object.keys(full), ['task', 'events', 'asks', 'evidence_items']);
  assert.equal(full.asks.length, 157);
  assert.equal(full.events.length, 215);
  const legacy = getTaskDetail(db, task_id, {});
  assert.deepEqual(legacy.events, full.events.slice(-50));
  assert.deepEqual(legacy.asks, full.asks.slice(-50));
  assert.equal(legacy.asks_has_more, true);
  assert.equal(legacy.events_has_more, true);

  const reversed = full.asks.slice().reverse();
  const fixed = {
    task: full.task,
    current_delivery: full.events.find(e => e.event_id === current.delivery_event_id),
    latest_reverification: full.events.find(e => e.event_id === latest.event_id),
    blocking_asks: reversed.filter(a => a.status === 'open' && a.severity === 'blocking'),
    open_asks: reversed.filter(a => a.status === 'open' && a.severity === 'normal'),
    resolved_asks: reversed.filter(a => a.status !== 'open').slice(0, 50),
    resolved_asks_has_more: true,
  };
  assert.equal(fixed.blocking_asks.length, 53);
  assert.equal(fixed.open_asks.length, 53);
  assert.equal(fixed.resolved_asks.length, 50);
  let eventsBefore;
  for (let end = full.events.length; end > 0; end -= 20) {
    const page = getWebTaskDetail(db, task_id, { eventsBefore });
    const expected = full.events.slice(Math.max(0, end - 20), end);
    assert.deepEqual(page, {
      ...fixed, events: expected, events_has_more: end > 20,
      next_events_before: end > 20 ? cursor(expected[0]) : null,
    });
    eventsBefore = page.next_events_before;
  }
  assert.deepEqual(getWebTaskDetail(db, task_id, { eventsBefore: cursor(full.events[0]), eventsLimit: 1 }), {
    ...fixed, events: [], events_has_more: false, next_events_before: null,
  });
  assert.deepEqual(getTaskDetail(db, task_id), full);
});
