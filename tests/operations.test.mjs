import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, constants } from 'node:sqlite';
import test from 'node:test';
import { applyInTransaction } from '../src/core/operations.mjs';
import { captureBriefing, getEvidenceItem, getReceiptByOpId, getTaskDetail } from '../src/core/queries.mjs';
import {
  BODY_LIMIT, EVIDENCE_MAX_BYTES, TITLE_LIMIT, assertNoHighConfidenceSecret,
  detectHighConfidenceSecret, normalizeLineEndings, redactForRefill, sha256Hex, utf8ByteLength,
} from '../src/shared/content.mjs';
import { MailboxError, issueOpId, normalizeOperation, parseOpId } from '../src/shared/protocol.mjs';

test('操作号只接受安全正整数代次与规范 UUID，拒绝救回旧编号或错拼编号', () => {
  const raw = issueOpId(42);
  const uuid = raw.slice('OP-42-'.length);
  assert.deepEqual(parseOpId(raw), { epochGen: 42, uuid, raw });
  for (const value of [null, 42, 'OP-42-abcd1234', 'OP-042-' + uuid, 'OP-0-' + uuid,
    'OP-9007199254740992-' + uuid, raw + '\n', raw + 'junk', raw.replace('OP', 'op')]) {
    assert.equal(parseOpId(value), null);
  }
  for (const value of [0, -1, '1', 2.5, 2 ** 53]) assert.throws(() => issueOpId(value), MailboxError);
});

test('共享内容检查保留换行与缩进，拒收秘密且不回显，按 UTF-8 计算长度和哈希', () => {
  assert.deepEqual([TITLE_LIMIT, BODY_LIMIT, EVIDENCE_MAX_BYTES], [120, 4000, 32768]);
  assert.equal(normalizeLineEndings('  一\r\n二\r'), '  一\n二\n');
  assert.equal(utf8ByteLength('一🙂'), 7);
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const secret = 'password=SyntheticTestValue99&tail';
  assert.ok(detectHighConfidenceSecret(secret));
  assert.equal(redactForRefill('  示例\n' + secret), '  示例\n[该行含敏感内容已脱敏]');
  assert.throws(() => assertNoHighConfidenceSecret({ title: 'ok', body: secret }), error => {
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, 'SECRET_REJECTED');
    assert.doesNotMatch(error.message + JSON.stringify(error), /SyntheticTestValue99/);
    return true;
  });
  assertNoHighConfidenceSecret(['password=***', sha256Hex('abc')]);
  for (const jsonSecret of [
    '{"X-API-Key":"SyntheticMailboxValue40"}',
    '{"Authorization":"Basic dXNlcjpTeW50aGV0aWNNYWlsYm94VmFsdWU0MA=="}',
    '{"Authorization":"Bearer SyntheticMailboxValue40"}',
  ]) {
    assert.ok(detectHighConfidenceSecret(jsonSecret), '应拦截 JSON 格式认证头: ' + jsonSecret);
    assert.equal(redactForRefill(jsonSecret), '[该行含敏感内容已脱敏]');
    assert.throws(() => assertNoHighConfidenceSecret(jsonSecret), { statusCode: 400, code: 'SECRET_REJECTED' });
  }
  assertNoHighConfidenceSecret([
    '{"X-API-Key":"REDACTED"}',
    '{"Authorization":"Bearer token"}',
    '{"Authorization":"Basic ***"}',
  ]);
});

function operation(action, fields = {}) {
  return { op_id: issueOpId(1), epoch_gen: 1, action, ...fields };
}

test('协议规范化请求和无序集合，保留有意义的缩进，拒绝重复、伪造及畸形字段', () => {
  const input = operation('deliver', {
    task_id: 't', work_rev: 2, criteria_rev: 1, body: '  一\r\n二\r', evidence_ids: ['b', 'a'],
  });
  const normalized = normalizeOperation(input);
  assert.equal(normalized.body, '  一\n二\n');
  assert.match(normalized.request_hash, /^[a-f0-9]{64}$/);
  assert.deepEqual(normalized.evidence_ids, ['a', 'b']);
  assert.deepEqual(input.evidence_ids, ['b', 'a']);
  assert.deepEqual(normalizeOperation({
    evidence_ids: ['a', 'b'], body: normalized.body, action: input.action, task_id: 't',
    op_id: input.op_id, epoch_gen: 1, work_rev: 2, criteria_rev: 1,
  }), normalized);
  assert.notEqual(normalizeOperation({ ...input, body: input.body.trim() }).request_hash, normalized.request_hash);
  const decision = { ask_id: 'a', reason: '  理由\r\n' };
  const accept = operation('accept', {
    task_id: 't', criteria_rev: 1, review_rev: 2, delivery_event_id: 'd',
    decisions: [{ ask_id: 'b', reason: '复核' }, decision],
  });
  const sorted = normalizeOperation(accept);
  assert.deepEqual(sorted.decisions[0], { ask_id: 'a', reason: '  理由\n' });
  assert.deepEqual(normalizeOperation({ ...accept, decisions: accept.decisions.toReversed() }), sorted);
  for (const fields of [{ actor: 'codex' }, { channel: 'machine' }, { work_rev: '2' },
    { action: 'activate_epoch' }, { task_id: '' }, { op_id: 'bad' }, { body: '\t ' },
    { request_hash: 'forged' }, { evidence_ids: ['a', 'a'] }, { evidence_ids: [null] },
    { body: 'a'.repeat(4001) }, { body: 'x\0y' }, { body: '\ud800' }]) {
    assert.throws(() => normalizeOperation({ ...input, ...fields }), { statusCode: 400 });
  }
  for (const decisions of [[decision, decision], [{ ask_id: 'a', reason: '' }], [null], {}]) {
    assert.throws(() => normalizeOperation({ ...accept, decisions }), { statusCode: 400 });
  }
  for (const field of ['actor', 'channel']) {
    const spoofed = Object.defineProperty({ ...input }, field, { value: 'forged' });
    assert.throws(() => normalizeOperation(spoofed), { statusCode: 400 });
  }
  const verify = operation('reverify', { task_id: 't', criteria_rev: 1, delivery_event_id: 'd', result: 'pass' });
  for (const fields of [{ evidence_ids: null }, { result: 'ok' }, { observed_at: '2026-02-30T12:00:00Z' }]) {
    assert.throws(() => normalizeOperation({ ...verify, ...fields }), { statusCode: 400 });
  }
});

const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
const human = { actor: 'xiaolong', channel: 'web' };
const paper = { actor: 'zhizhou', channel: 'machine' };
const codex = { actor: 'codex', channel: 'machine' };
const taskFields = {
  title: '核验任务', requirement: '  保留缩进\n', acceptance_criteria: '输出一致', assignee: paper.actor,
};

function fixture(t, path = ':memory:') {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
  db.exec(schema);
  return db;
}

function apply(db, ctx, op, epochGen = 1) {
  return applyInTransaction(db, ctx, op, { epochGen });
}

function write(db, ctx, action, fields) {
  return apply(db, ctx, operation(action, fields)).result;
}

function createTask(db, assignee = paper.actor) {
  return write(db, human, 'create_task', { ...taskFields, assignee }).task_id;
}

test('建单、回执与首事件原子提交，重试返回原回执，四态查询严格按身份和代次隔离', t => {
  const db = fixture(t);
  const op = operation('create_task', taskFields);
  const lookup = (epoch, ctx = human) => getReceiptByOpId(db, ctx, op.op_id, epoch);
  assert.equal(lookup(1).status, 'not_found');
  assert.equal(lookup(2).status, 'unknown_cross_epoch');
  assert.equal(getReceiptByOpId(db, human, issueOpId(2), 1).status, 'invalid_epoch');
  for (const ctx of [null, { ...human, channel: 'machine' }, { ...paper, channel: 'web' },
    { actor: 'system', channel: 'system' }, { actor: 'someone', channel: 'machine' }]) {
    assert.throws(() => apply(db, ctx, op), { statusCode: 403 });
    assert.throws(() => lookup(1, ctx), { statusCode: 403 });
  }
  assert.throws(() => apply(db, human, { ...op, epoch_gen: 2 }, 2), { statusCode: 409, code: 'EPOCH_MISMATCH' });
  assert.throws(() => apply(db, human, { ...op, assignee: undefined }), { statusCode: 400 });
  for (const ctx of [paper, codex]) assert.throws(() => apply(db, ctx, op), { statusCode: 403 });
  const first = apply(db, human, op);
  assert.equal(first.deduplicated, false);
  assert.equal(first.commit_seq, 1);
  assert.equal(first.statusCode, first.receipt.status_code);
  assert.deepEqual(first.result, JSON.parse(first.receipt.result_json));
  assert.deepEqual(apply(db, human, op), { ...first, deduplicated: true });
  assert.throws(() => apply(db, human, { ...op, title: '变更' }), { statusCode: 409, code: 'OP_CONFLICT' });
  assert.throws(() => apply(db, human, op, 2), { statusCode: 409, code: 'EPOCH_MISMATCH' });
  assert.equal(lookup(1, codex).status, 'not_found');
  assert.equal(lookup(2).status, 'found');
  assert.deepEqual(lookup(1).receipt, first.receipt);
  const { task, events } = getTaskDetail(db, first.result.task_id);
  assert.equal(task.requirement, taskFields.requirement);
  assert.equal(task.status, 'open');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'task_created');
  assert.equal(events[0].event_index, 0);
  assert.equal(events[0].commit_seq, first.commit_seq);
  assert.equal(db.isTransaction, false);
});

test('机器可互换，交接 ABA 后拦截旧 work_rev，但仍可重取交接前回执', t => {
  const db = fixture(t);
  for (const [owner, peer] of [[paper, codex], [codex, paper]]) {
    const task_id = createTask(db, owner.actor);
    const start = operation('start_work', { task_id, work_rev: 1 });
    for (const ctx of [human, peer]) assert.throws(() => apply(db, ctx, start), { statusCode: 403 });
    const started = apply(db, owner, start);
    assert.equal(started.result.status, 'in_progress');
    assert.equal(started.result.work_rev, 2);
    const stale = operation('block_work', { task_id, work_rev: 2, body: '等待补充' });
    for (const ctx of [human, peer]) assert.throws(() => apply(db, ctx, stale), { statusCode: 403 });
    const change = operation('reassign', { task_id, assignee: peer.actor });
    for (const ctx of [owner, peer]) assert.throws(() => apply(db, ctx, change), { statusCode: 403 });
    const handoff = apply(db, human, change).result;
    assert.equal(handoff.status, 'open');
    assert.equal(handoff.work_rev, 3);
    assert.equal(handoff.review_rev, 1);
    assert.deepEqual(apply(db, owner, start), { ...started, deduplicated: true });
    assert.throws(() => apply(db, owner, { ...start, body: '替换' }), { code: 'OP_CONFLICT' });
    assert.throws(() => apply(db, owner, stale), { statusCode: 403 });
    const back = write(db, human, 'reassign', { task_id, assignee: owner.actor });
    assert.equal(back.work_rev, 4);
    assert.throws(() => apply(db, owner, stale), { statusCode: 409 });
    assert.throws(() => write(db, owner, 'deliver', {
      task_id, work_rev: 2, criteria_rev: 1, body: '旧责任期交付', evidence_ids: [addEvidence(db, task_id, owner)],
    }), { statusCode: 409, code: 'WORK_REV_MISMATCH' });
    const blocked = apply(db, owner, { ...stale, work_rev: 4 }).result;
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.work_rev, 5);
    assert.equal(write(db, owner, 'start_work', { task_id, work_rev: 5 }).work_rev, 6);
    const comment = operation('comment', { task_id, body: '  附注\r\n' });
    for (const ctx of [owner, peer, human]) {
      const result = apply(db, ctx, comment);
      assert.equal(result.deduplicated, false);
      assert.equal(result.result.work_rev, 6);
      assert.equal(result.result.review_rev, 1);
    }
    const progress = operation('report_progress', { task_id, body: '进度' });
    assert.throws(() => apply(db, human, progress), { statusCode: 403 });
    for (const ctx of [owner, peer]) assert.equal(apply(db, ctx, progress).result.status, 'in_progress');
  }
});

test('普通提问和补证仅指定人可答、发起人可撤回，阻断项只能由小龙逐项裁决', t => {
  const db = fixture(t);
  const task_id = createTask(db);
  const contexts = [human, paper, codex];
  for (const action of ['ask_question', 'request_evidence']) {
    for (const [i, sender] of contexts.entries()) {
      const recipient = contexts[(i + 1) % contexts.length];
      const fields = { task_id, assigned_to: recipient.actor, body: '提供依据' };
      const { ask_id } = write(db, sender, action, fields);
      const answer = operation('answer_ask', { task_id, ask_id, body: '已附' });
      const withdraw = operation('withdraw_ask', { ask_id });
      assert.throws(() => apply(db, sender, answer), { statusCode: 403 });
      assert.throws(() => apply(db, recipient, withdraw), { statusCode: 403 });
      assert.throws(() => write(db, human, 'adjudicate_ask', { ask_id, reason: '裁决' }), { statusCode: 409 });
      assert.equal(apply(db, sender, withdraw).result.review_rev, 1);
      assert.throws(() => apply(db, recipient, answer), { statusCode: 409 });
      const next = write(db, sender, action, fields);
      const answered = write(db, recipient, 'answer_ask', { ask_id: next.ask_id, body: '补充' });
      assert.equal(answered.work_rev, 1);
      assert.throws(() => write(db, sender, 'withdraw_ask', { ask_id: next.ask_id }), { statusCode: 409 });
    }
  }
  const objection = operation('raise_objection', { task_id, body: '不符合要求' });
  assert.throws(() => apply(db, human, objection), { statusCode: 403 });
  for (const machine of [paper, codex]) {
    const raised = apply(db, machine, objection).result;
    const { ask_id } = raised;
    assert.throws(() => write(db, machine, 'withdraw_ask', { ask_id }), { statusCode: 409 });
    assert.throws(() => write(db, human, 'answer_ask', { ask_id, body: '已处理' }), { statusCode: 409 });
    const rule = operation('adjudicate_ask', { ask_id, reason: '已复核' });
    assert.throws(() => apply(db, machine, rule), { statusCode: 403 });
    assert.throws(() => apply(db, human, { ...rule, task_id: createTask(db) }), { statusCode: 409 });
    assert.equal(apply(db, human, rule).result.review_rev, raised.review_rev + 1);
  }
  const { task, asks } = getTaskDetail(db, task_id);
  assert.equal(task.review_rev, 5);
  assert.deepEqual(asks.map(ask => ask.status), [...Array(6).fill(['withdrawn', 'answered']).flat(),
    'adjudicated', 'adjudicated']);
  assert.ok(asks.every(ask => ask.resolved_event_id && ask.resolved_by && ask.resolved_at));
});

const evidence = {
  criteria_rev: 1, criteria_ref: '条目 1', origin_path: 'C:\\临时\\日志.txt',
  observed_at: '2026-12-27T11:20:00Z', target_ref: 'build-17', verification_scope: 'static_artifact',
  content: '  证据正文\r\n最后一行\n',
};

function addEvidence(db, task_id, actor = codex, extra = {}) {
  return write(db, actor, 'add_evidence', { task_id, ...evidence, ...extra }).evidence_id;
}

function deliver(db, task_id, owner = paper, extra = {}) {
  const { task } = getTaskDetail(db, task_id);
  const id = addEvidence(db, task_id, owner, {
    criteria_rev: task.criteria_rev, verification_scope: task.verification_scope,
  });
  return write(db, owner, 'deliver', {
    task_id, work_rev: task.work_rev, criteria_rev: task.criteria_rev,
    evidence_ids: [id], body: '正式交付', ...extra,
  });
}

test('证据独立预览，UTF-8 上限、归属与版本均受检查，交付限当前责任人', t => {
  const db = fixture(t);
  const task_id = createTask(db);
  const fields = { task_id, ...evidence };
  assert.throws(() => write(db, human, 'add_evidence', fields), { statusCode: 403 });
  for (const extra of [{ observed_by: 'zhizhou' }, { content_sha256: '假的' }, { truncated: 'false' }]) {
    assert.throws(() => write(db, codex, 'add_evidence', { ...fields, ...extra }), { statusCode: 400 });
  }
  const content = '🙂'.repeat(8192);
  const id = addEvidence(db, task_id, paper, { content, truncated: true });
  assert.throws(() => addEvidence(db, task_id, paper, { content: content + 'x' }), { code: 'EVIDENCE_TOO_LARGE' });
  const item = getEvidenceItem(db, id);
  assert.equal(item.untrusted, true);
  assert.match(item.warning, /不可信/);
  assert.equal(item.observed_by, 'zhizhou');
  assert.equal(item.content, content);
  assert.equal(item.content_sha256, sha256Hex(content));
  assert.equal(item.truncated, 1);
  assert.equal(getEvidenceItem(db, item.origin_path), null);
  assert.ok(!JSON.stringify(getTaskDetail(db, task_id)).includes(content));
  const second = addEvidence(db, task_id);
  const other = addEvidence(db, createTask(db));
  assert.equal(getEvidenceItem(db, second).content, normalizeLineEndings(evidence.content));
  const delivery = operation('deliver', { task_id, body: '交付', work_rev: 1, criteria_rev: 1, evidence_ids: [id, second] });
  for (const ctx of [human, codex]) assert.throws(() => apply(db, ctx, delivery), { statusCode: 403 });
  for (const evidence_ids of [[id, other], [id, 'missing'], [id, id]]) {
    assert.throws(() => apply(db, paper, { ...delivery, evidence_ids }), MailboxError);
  }
  assert.throws(() => apply(db, paper, { ...delivery, work_rev: 2 }), { statusCode: 409 });
  const first = apply(db, paper, delivery);
  assert.equal(first.result.status, 'ready_for_review');
  assert.equal(first.result.delivery_event_id, first.result.event_id);
  assert.equal(first.result.review_rev, 2);
  assert.equal(apply(db, paper, { ...delivery, evidence_ids: [second, id] }).deduplicated, true);
  const change = operation('change_criteria', { task_id, acceptance_criteria: '新条件' });
  for (const ctx of [paper, codex]) assert.throws(() => apply(db, ctx, change), { statusCode: 403 });
  const changed = apply(db, human, change).result;
  assert.equal(changed.status, 'open');
  assert.equal(changed.current_delivery_event_id, null);
  assert.equal(changed.criteria_rev, 2);
  assert.equal(changed.review_rev, 3);
  assert.throws(() => addEvidence(db, task_id), { statusCode: 409 });
  assert.throws(() => apply(db, paper, { ...delivery, op_id: issueOpId(1), work_rev: changed.work_rev }),
    { statusCode: 409 });
  const fresh = deliver(db, task_id);
  const moved = write(db, human, 'reassign', { task_id, assignee: 'codex' });
  assert.equal(moved.review_rev, fresh.review_rev + 1);
  assert.equal(moved.current_delivery_event_id, null);
  assert.equal(deliver(db, task_id, codex).status, 'ready_for_review');
});

function reviewFields(task) {
  return {
    task_id: task.task_id, criteria_rev: task.criteria_rev,
    delivery_event_id: task.current_delivery_event_id, review_rev: task.review_rev,
  };
}

function recheck(task, result = 'fail') {
  return operation('reverify', {
    task_id: task.task_id, delivery_event_id: task.current_delivery_event_id, criteria_rev: task.criteria_rev,
    result, body: result === 'fail' ? '新发现不符合条件' : '复核通过',
  });
}

function returnFields(task, reason = '请重做') {
  return {
    task_id: task.task_id, expected_status: task.status, criteria_rev: task.criteria_rev,
    delivery_event_id: task.current_delivery_event_id, review_rev: task.review_rev, reason,
  };
}

test('替换交付、新增异议、改条件使旧验收失效，裁决集合要完整精确，退回保留阻断项', t => {
  const db = fixture(t);
  for (const action of ['accept', 'mark_unverifiable']) {
    const task_id = createTask(db);
    const original = deliver(db, task_id);
    const old = operation(action, reviewFields(original));
    for (const ctx of [paper, codex]) assert.throws(() => apply(db, ctx, old), { statusCode: 403 });
    const replacement = deliver(db, task_id, paper, { body: '替换' });
    assert.throws(() => apply(db, human, old), { statusCode: 409 });
    assert.throws(() => apply(db, codex, recheck(original)), { statusCode: 409 });
    const current = operation(action, reviewFields(replacement));
    const raise = actor => write(db, actor, 'raise_objection', { task_id, body: '异议' });
    const a = raise(codex);
    assert.throws(() => apply(db, human, current), { statusCode: 409 });
    const b = raise(paper);
    const decide = operation(action, reviewFields(b));
    const one = { ask_id: a.ask_id, reason: '已补证' };
    const two = { ask_id: b.ask_id, reason: '已复核' };
    const stray = { ask_id: 'stray', reason: '无关' };
    for (const decisions of [[], [one], [one, stray], [one, two, stray]]) {
      assert.throws(() => apply(db, human, { ...decide, decisions }), { statusCode: 409 });
    }
    write(db, codex, 'comment', { task_id, body: '普通讨论' });
    const reviewed = apply(db, human, { ...decide, decisions: [two, one] });
    const accepted = action === 'accept';
    assert.equal(reviewed.result.status, accepted ? 'accepted' : 'unverifiable');
    assert.equal(apply(db, human, { ...decide, decisions: [one, two] }).deduplicated, true);
    const { asks, events } = getTaskDetail(db, task_id);
    assert.ok(asks.every(ask => ask.status === 'adjudicated' && ask.resolved_by === 'xiaolong'));
    assert.deepEqual(asks.map(ask => ask.resolution_note), [one.reason, two.reason]);
    const batch = events.filter(e => e.commit_seq === reviewed.commit_seq);
    assert.deepEqual(batch.map(e => e.event_index), [0, 1, 2]);
    assert.deepEqual(batch.map(e => e.kind), ['ask_adjudicated', 'ask_adjudicated',
      accepted ? 'accepted' : 'marked_unverifiable']);
    assert.throws(() => deliver(db, task_id), { statusCode: 409 });
    if (accepted) {
      assert.throws(() => write(db, human, 'reassign', { task_id, assignee: 'codex' }), { statusCode: 409 });
      assert.throws(() => write(db, human, 'change_criteria', { task_id, acceptance_criteria: '新' }),
        { statusCode: 409 });
    }
    const pending = raise(paper);
    const ret = operation('return', returnFields(pending));
    for (const ctx of [paper, codex]) assert.throws(() => apply(db, ctx, ret), { statusCode: 403 });
    assert.throws(() => apply(db, human, { ...ret, reason: ' ' }), { statusCode: 400 });
    const returned = apply(db, human, ret).result;
    assert.equal(returned.status, 'returned');
    assert.equal(returned.current_delivery_event_id, null);
    assert.equal(getTaskDetail(db, task_id).asks.find(ask => ask.ask_id === pending.ask_id).status, 'open');
    assert.throws(() => write(db, human, 'return', returnFields(pending, '再退回')), { statusCode: 409 });
    const again = deliver(db, task_id);
    write(db, human, 'change_criteria', { task_id, acceptance_criteria: '修改验收条件' });
    assert.throws(() => write(db, human, action, reviewFields(again)), { statusCode: 409 });
    const latest = deliver(db, task_id);
    assert.equal(write(db, human, 'return', returnFields(latest, '重做')).status, 'returned');
  }
});

test('两机均能复核，独立性从交付者派生，先失败复核会阻止旧验收', t => {
  const db = fixture(t);
  for (const [owner, peer] of [[paper, codex], [codex, paper]]) {
    const task_id = createTask(db, owner.actor);
    const sent = deliver(db, task_id, owner);
    const accept = operation('accept', reviewFields(sent));
    const pass = recheck(sent, 'pass');
    assert.throws(() => apply(db, human, pass), { statusCode: 403 });
    assert.throws(() => apply(db, peer, { ...pass, is_independent: true }), { statusCode: 400 });
    assert.throws(() => apply(db, peer, { ...pass, criteria_rev: 2 }), { statusCode: 409 });
    const own = apply(db, owner, pass).result;
    assert.equal(own.is_independent, false);
    assert.equal(own.review_rev, sent.review_rev);
    assert.equal(apply(db, peer, pass).result.is_independent, true);
    const failure = recheck(sent);
    const failed = apply(db, peer, failure).result;
    assert.equal(failed.status, 'ready_for_review');
    assert.equal(failed.review_rev, sent.review_rev + 1);
    assert.equal(apply(db, peer, failure).deduplicated, true);
    const { events, asks } = getTaskDetail(db, task_id);
    assert.deepEqual(events.filter(e => e.kind === 'reverified').map(e => e.payload.is_independent),
      [false, true, true]);
    assert.equal(asks.length, 1);
    assert.equal(asks[0].kind, 'review_failure');
    assert.equal(asks[0].source_event_id, failed.event_id);
    assert.equal(asks[0].assigned_to, 'xiaolong');
    assert.equal(asks[0].severity, 'blocking');
    assert.throws(() => write(db, peer, 'withdraw_ask', { ask_id: failed.ask_id }), { statusCode: 409 });
    assert.throws(() => apply(db, human, accept), { statusCode: 409 });
    assert.throws(() => write(db, human, 'accept', reviewFields(failed)), { statusCode: 409 });
    const accepted = write(db, human, 'accept', {
      ...reviewFields(failed), decisions: [{ ask_id: failed.ask_id, reason: '已确认修复' }],
    });
    assert.equal(accepted.status, 'accepted');
  }
});

test('四个提醒动作仅限小龙，关联任务验收后仍可按 revision 延后、完成和重新打开', t => {
  const db = fixture(t);
  const task_id = createTask(db);
  function humanOnly(op) {
    for (const ctx of [paper, codex]) assert.throws(() => apply(db, ctx, op), { statusCode: 403 });
    const first = apply(db, human, op);
    assert.deepEqual(apply(db, human, op), { ...first, deduplicated: true });
    return first.result;
  }
  const fields = { title: '提醒', body: '  下次复查\n' };
  const { reminder_id, revision } = humanOnly(operation('create_reminder', { ...fields, task_id }));
  assert.equal(revision, 1);
  const sent = deliver(db, task_id);
  write(db, human, 'accept', reviewFields(sent));
  const snooze = operation('snooze_reminder', { reminder_id, revision, snoozed_until: '2030-01-01T08:00:00+08:00' });
  const snoozed = humanOnly(snooze);
  assert.equal(snoozed.status, 'snoozed');
  assert.equal(snoozed.snoozed_until, '2030-01-01T00:00:00.000Z');
  assert.throws(() => write(db, human, 'complete_reminder', { reminder_id, revision }), { statusCode: 409 });
  assert.equal(humanOnly(operation('complete_reminder', { reminder_id, revision: 2 })).status, 'done');
  assert.throws(() => write(db, human, 'complete_reminder', { reminder_id, revision: 3 }), { statusCode: 409 });
  const reopened = humanOnly(operation('reopen_reminder', { reminder_id, revision: 3 }));
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.revision, 4);
  assert.equal(reopened.snoozed_until, null);
  assert.equal(write(db, human, 'create_reminder', fields).task_id, null);
  assert.throws(() => write(db, human, 'create_reminder', { ...fields, task_id: 'missing' }), { statusCode: 404 });
  assert.throws(() => write(db, human, 'snooze_reminder', { reminder_id, revision: 4, snoozed_until: 'oops' }),
    { statusCode: 400 });
  assert.equal(getTaskDetail(db, task_id).task.status, 'accepted');
});

function briefing(db, generatedAt = '2026-12-27T00:00:00.000Z') {
  return captureBriefing(db, { epochGen: 1, activationId: 'active-1', generatedAt });
}

test('先验收再失败保留 accepted，源事件分别置顶，逐项裁决后解除，摘要不包含原始证据', t => {
  const db = fixture(t);
  const task_id = createTask(db);
  const sent = deliver(db, task_id);
  const accepted = write(db, human, 'accept', reviewFields(sent));
  const own = apply(db, paper, recheck(accepted)).result;
  const peer = apply(db, codex, recheck(accepted)).result;
  const objection = write(db, codex, 'raise_objection', { task_id, body: '需复议' });
  const other = createTask(db);
  deliver(db, other);
  write(db, paper, 'ask_question', { task_id: other, assigned_to: 'xiaolong', body: '确认' });
  write(db, human, 'request_evidence', { task_id, assigned_to: 'codex', body: '补充材料' });
  const snapshot = briefing(db);
  assert.equal(snapshot.epoch_gen, 1);
  assert.equal(snapshot.activation_id, 'active-1');
  assert.equal(snapshot.generated_at, '2026-12-27T00:00:00.000Z');
  assert.equal(Object.keys(snapshot.views).length, 5);
  assert.ok(!JSON.stringify(snapshot).includes('证据正文'));
  const { waiting_for_xiaolong, waiting_for_others, recent_completed, recent_receipts } = snapshot.views;
  assert.deepEqual(waiting_for_xiaolong.slice(0, 3).map(row => row.source_event_id),
    [objection.event_id, peer.event_id, own.event_id]);
  assert.deepEqual(waiting_for_xiaolong.slice(0, 3).map(row => row.is_independent), [null, true, false]);
  assert.ok(waiting_for_xiaolong.slice(0, 3).every(row => row.pinned && row.status === 'accepted'));
  assert.ok(waiting_for_others.some(row => row.assigned_to === 'codex' && row.task_id === task_id));
  assert.equal(recent_completed[0].status, 'accepted');
  assert.equal(recent_completed[0].is_independent, true);
  assert.equal(recent_completed[0].evidence_ids.length, 1);
  assert.equal(recent_receipts[0].commit_seq, snapshot.commit_seq);
  let count = 3;
  for (const { ask_id } of [own, objection, peer]) {
    write(db, human, 'adjudicate_ask', { ask_id, reason: '已复核' });
    assert.equal(briefing(db).views.waiting_for_xiaolong.filter(row => row.pinned).length, --count);
  }
  assert.equal(getTaskDetail(db, task_id).task.status, 'accepted');
});

test('只读 WAL 快照在第一条视图查询前遇到真实并发提交时，版本和五个视图仍属于同一时点', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dragon-mailbox-ops-'));
  const path = join(dir, 'snapshot.db');
  const writer = fixture(t, path);
  const reader = new DatabaseSync(path, { readOnly: true });
  t.after(() => {
    reader.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const first = createTask(writer);
  const before = briefing(reader);
  assert.equal(before.commit_seq, 1);
  assert.equal(before.views.waiting_for_others[0].task_id, first);
  // The reader has selected MAX(commit_seq). Commit on a separate connection while
  // SQLite is compiling the first view, before it can read the tasks table.
  let next;
  reader.setAuthorizer((action, table) => {
    if (!next && action === constants.SQLITE_READ && table === 'tasks') next = createTask(writer);
    return constants.SQLITE_OK;
  });
  const during = briefing(reader);
  reader.setAuthorizer(null);
  assert.ok(next);
  assert.deepEqual(during, before);
  const after = briefing(reader);
  assert.equal(after.commit_seq, 2);
  assert.equal(after.views.waiting_for_others[0].task_id, next);
  assert.equal(after.views.recent_receipts[0].task_id, next);
  assert.equal(reader.isTransaction, false);
});

test('验收末条事件写入失败时，回执、裁决、事件和任务状态均回滚，同号可重试', t => {
  const db = fixture(t);
  const task_id = createTask(db);
  deliver(db, task_id);
  const objection = write(db, codex, 'raise_objection', { task_id, body: '需要解释' });
  const before = getTaskDetail(db, task_id);
  const op = operation('accept', {
    ...reviewFields(objection), decisions: [{ ask_id: objection.ask_id, reason: '核实完毕' }],
  });
  db.exec("CREATE TEMP TRIGGER stop_accept BEFORE INSERT ON events WHEN NEW.kind = 'accepted' " +
    "BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  assert.throws(() => apply(db, human, op), /test rollback/);
  assert.equal(db.isTransaction, false);
  assert.equal(getReceiptByOpId(db, human, op.op_id, 1).status, 'not_found');
  assert.deepEqual(getTaskDetail(db, task_id), before);
  db.exec('DROP TRIGGER stop_accept');
  const first = apply(db, human, op);
  assert.equal(first.deduplicated, false);
  assert.equal(first.result.status, 'accepted');
  assert.equal(getTaskDetail(db, task_id).events.length, before.events.length + 2);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('自由文本与嵌套裁决理由均在写入前拒收秘密，错误和回执不泄露原文', t => {
  const db = fixture(t);
  const secret = 'password=SyntheticMailboxValue40';
  const cases = [
    ['create_task', taskFields, ['title', 'requirement', 'acceptance_criteria']],
    ['comment', { task_id: 't' }, ['body']],
    ['change_criteria', { task_id: 't', acceptance_criteria: '新' }, ['acceptance_criteria', 'reason']],
    ['create_reminder', { title: '待办', body: '提醒' }, ['title', 'body']],
    ['add_evidence', { task_id: 't', ...evidence }, ['origin_path', 'target_ref', 'content', 'criteria_ref']],
    ['return', {
      task_id: 't', expected_status: 'ready_for_review', criteria_rev: 1, delivery_event_id: 'd', review_rev: 1,
    }, ['reason']],
    ['adjudicate_ask', { ask_id: 'a' }, ['reason']],
    ['deliver', { task_id: 't', work_rev: 1, criteria_rev: 1, evidence_ids: ['id'] }, ['body']],
    ['reverify', { task_id: 't', criteria_rev: 1, delivery_event_id: 'd', result: 'fail' }, ['body', 'target_ref']],
  ];
  const operations = cases.flatMap(([action, fields, keys]) =>
    keys.map(key => operation(action, { ...fields, [key]: secret })));
  operations.push(operation('accept', { task_id: 't', criteria_rev: 1, delivery_event_id: 'd', review_rev: 1,
    decisions: [{ ask_id: 'a', reason: secret }] }));
  for (const op of operations) {
    assert.throws(() => apply(db, human, op), error => {
      assert.ok(error instanceof MailboxError);
      assert.equal(error.code, 'SECRET_REJECTED');
      assert.doesNotMatch(error.stack + JSON.stringify(error), /SyntheticMailboxValue40/);
      return true;
    });
  }
  assert.equal(briefing(db).commit_seq, 0);
});

test('摘要限制条数、预览文字和证据引用，可 JSON 往返，提醒按到期时刻显示', t => {
  const db = fixture(t);
  const task_id = createTask(db);
  const body = '长'.repeat(BODY_LIMIT);
  const reminder = write(db, human, 'create_reminder', { title: '稍后处理', body });
  write(db, human, 'snooze_reminder', {
    reminder_id: reminder.reminder_id, revision: 1, snoozed_until: '2027-01-01T00:00:00.500Z',
  });
  assert.equal(briefing(db, '2027-01-01T00:00:00Z').views.reminders.length, 0);
  assert.equal(briefing(db, '2027-01-01T08:00:00.500+08:00').views.reminders.length, 1);
  const ids = Array.from({ length: 12 }, () => addEvidence(db, task_id));
  const sent = write(db, paper, 'deliver', { task_id, work_rev: 1, criteria_rev: 1, body, evidence_ids: ids });
  write(db, human, 'accept', reviewFields(sent));
  apply(db, codex, recheck(sent));
  for (let i = 0; i < 22; i++) {
    createTask(db);
    write(db, paper, 'ask_question', { task_id, body, assigned_to: human.actor });
    write(db, human, 'create_reminder', { title: '新提醒', body });
  }
  const snapshot = briefing(db);
  const views = snapshot.views;
  assert.equal(views.waiting_for_xiaolong[0].pinned, true);
  assert.equal(views.waiting_for_xiaolong.length, 20);
  assert.equal(views.waiting_for_others.length, 20);
  assert.equal(views.recent_receipts.length, 20);
  assert.equal(views.reminders.length, 20);
  assert.equal(views.recent_completed[0].evidence_ids.length, 10);
  assert.equal(views.recent_completed[0].evidence_count, 12);
  assert.ok(!JSON.stringify(snapshot).includes('长'.repeat(241)));
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
});

test('审查回归：交付/复核范围与目标一致、空证据交付强绑条件版本、退回强绑状态与版本且递增 work_rev、无法验收不入已完成', t => {
  const db = fixture(t);
  // 1. runtime_state 任务拒绝引用 static_artifact 证据交付或复核，也拒绝跨 target_ref 复核。
  const runtimeTask = write(db, human, 'create_task', {
    ...taskFields, verification_scope: 'runtime_state',
  }).task_id;
  const wrongScopeEv = addEvidence(db, runtimeTask, paper, {
    verification_scope: 'static_artifact', target_ref: 'target-A',
  });
  assert.throws(() => write(db, paper, 'deliver', {
    task_id: runtimeTask, work_rev: 1, criteria_rev: 1, evidence_ids: [wrongScopeEv], body: '错范围交付',
  }), { statusCode: 409, code: 'EVIDENCE_SCOPE_MISMATCH' });

  const rtEvA = addEvidence(db, runtimeTask, paper, {
    verification_scope: 'runtime_state', target_ref: 'target-A',
  });
  const rtEvB = addEvidence(db, runtimeTask, paper, {
    verification_scope: 'runtime_state', target_ref: 'target-B',
  });
  assert.throws(() => write(db, paper, 'deliver', {
    task_id: runtimeTask, work_rev: 1, criteria_rev: 1, evidence_ids: [rtEvA, rtEvB], body: '混目标交付',
  }), { statusCode: 409, code: 'EVIDENCE_TARGET_MISMATCH' });

  const rtDelivered = write(db, paper, 'deliver', {
    task_id: runtimeTask, work_rev: 1, criteria_rev: 1, evidence_ids: [rtEvA], body: '目标 A 运行态交付',
  });
  assert.throws(() => write(db, codex, 'reverify', {
    task_id: runtimeTask, criteria_rev: 1, delivery_event_id: rtDelivered.delivery_event_id,
    verification_scope: 'static_artifact', result: 'pass', body: '降级范围复核',
  }), { statusCode: 409, code: 'VERIFICATION_SCOPE_MISMATCH' });
  assert.throws(() => write(db, codex, 'reverify', {
    task_id: runtimeTask, criteria_rev: 1, delivery_event_id: rtDelivered.delivery_event_id,
    verification_scope: 'runtime_state', target_ref: 'target-B', evidence_ids: [rtEvA], result: 'pass',
  }), { statusCode: 409, code: 'TARGET_REF_MISMATCH' });

  write(db, codex, 'reverify', {
    task_id: runtimeTask, criteria_rev: 1, delivery_event_id: rtDelivered.delivery_event_id,
    verification_scope: 'runtime_state', target_ref: 'target-A', evidence_ids: [rtEvA], result: 'pass',
  });
  write(db, human, 'accept', reviewFields(rtDelivered));
  const completedRow = briefing(db).views.recent_completed.find(r => r.task_id === runtimeTask);
  assert.equal(completedRow.delivery_scope, 'runtime_state');
  assert.equal(completedRow.observed_scope, 'runtime_state');
  assert.equal(completedRow.delivery_target_ref, 'target-A');

  // 2. 空证据交付必须显式绑定 criteria_rev，改条件后旧版空交付返回 409。
  const emptyTask = createTask(db);
  assert.throws(() => write(db, paper, 'deliver', {
    task_id: emptyTask, work_rev: 1, evidence_ids: [], body: '漏传条件版本',
  }), { statusCode: 400 });
  write(db, human, 'change_criteria', { task_id: emptyTask, acceptance_criteria: '新版条件' });
  assert.throws(() => write(db, paper, 'deliver', {
    task_id: emptyTask, work_rev: 1, criteria_rev: 1, evidence_ids: [], body: '旧条件空交付',
  }), { statusCode: 409, code: 'CRITERIA_REV_MISMATCH' });

  // 3. 验收后旧退回请求失效；退回递增 work_rev 使旧交付失效；失败复核在替换为交付 B 后仍保留源交付 A 信息。
  const raceTask = createTask(db);
  const delivA = deliver(db, raceTask);
  const staleReturnFromReview = operation('return', returnFields(delivA, '旧待验收退回'));
  const staleDeliverBeforeReturn = operation('deliver', {
    task_id: raceTask, work_rev: delivA.work_rev, criteria_rev: 1, evidence_ids: [], body: '退回前准备的第二份交付',
  });
  apply(db, codex, recheck(delivA, 'fail'));
  const delivB = deliver(db, raceTask, paper, { body: '替换交付 B' });
  const waitingFailure = briefing(db).views.waiting_for_xiaolong.find(r => r.task_id === raceTask && r.kind === 'review_failure');
  assert.equal(waitingFailure.source_delivery_event_id, delivA.delivery_event_id);
  assert.equal(waitingFailure.current_delivery_event_id, delivB.delivery_event_id);
  assert.equal(waitingFailure.source_criteria_rev, 1);
  assert.equal(waitingFailure.source_verification_scope, 'static_artifact');

  // 针对 A 的旧退回不能撤销 B。
  assert.throws(() => apply(db, human, staleReturnFromReview), { statusCode: 409 });
  // 退回 B 递增 work_rev，使退回前准备的 staleDeliverBeforeReturn 失效。
  const afterReturn = write(db, human, 'return', returnFields(delivB, '先退回处理异议'));
  assert.equal(afterReturn.work_rev, delivB.work_rev + 1);
  assert.throws(() => apply(db, paper, staleDeliverBeforeReturn), { statusCode: 409, code: 'WORK_REV_MISMATCH' });

  // 无阻断项验收也递增 review_rev，验收前准备的退回不能撤销已验收结论。
  const cleanTask = createTask(db);
  const cleanDeliv = deliver(db, cleanTask);
  const preAcceptReturn = operation('return', returnFields(cleanDeliv, '验收前退回'));
  const acceptedClean = write(db, human, 'accept', reviewFields(cleanDeliv));
  assert.equal(acceptedClean.review_rev, cleanDeliv.review_rev + 1);
  assert.throws(() => apply(db, human, preAcceptReturn), { statusCode: 409 });

  // 4. mark_unverifiable 留在待处理视图，严禁出现在 recent_completed。
  const unvTask = createTask(db);
  const unvDeliv = deliver(db, unvTask);
  write(db, human, 'mark_unverifiable', reviewFields(unvDeliv));
  const snap = briefing(db);
  assert.ok(snap.views.waiting_for_xiaolong.some(r => r.task_id === unvTask && r.status === 'unverifiable'));
  assert.ok(!snap.views.recent_completed.some(r => r.task_id === unvTask), '无法验收不得归入最近完成');
});
