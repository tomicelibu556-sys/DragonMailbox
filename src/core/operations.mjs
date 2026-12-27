import { randomUUID } from 'node:crypto';
import { sha256Hex } from '../shared/content.mjs';
import { MailboxError, normalizeOperation, parseOpId, validateContext } from '../shared/protocol.mjs';
import { getReceiptByOpId } from './queries.mjs';

function conflict(code, message) {
  throw new MailboxError(409, code, message);
}

function forbidden() {
  throw new MailboxError(403, 'FORBIDDEN', '当前身份无权执行此操作。');
}

function requireStatus(row, allowed) {
  if (!allowed.includes(row.status)) conflict('INVALID_STATE', '当前状态不允许此操作。');
}

function loadTask(db, taskId) {
  const task = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
  if (!task) throw new MailboxError(404, 'TASK_NOT_FOUND', '任务不存在。');
  return task;
}

export function applyNormalizedInTransaction(db, identity, op, runtime) {
  const epochGen = runtime?.epochGen;
  if (parseOpId(op.op_id).epochGen !== op.epoch_gen || op.epoch_gen !== epochGen) {
    conflict('EPOCH_MISMATCH', '操作编号、请求和当前数据库代次不一致。');
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    // A former assignee may retry a successful operation after handoff.
    const prior = getReceiptByOpId(db, identity, op.op_id, epochGen);
    if (prior.receipt && prior.receipt.request_hash !== op.request_hash) {
      conflict('OP_CONFLICT', '该操作编号已用于其他请求。');
    }
    const receipt = prior.receipt ?? writeOperation({ db, ...identity, op, now: new Date().toISOString() });
    const result = prior.result ?? JSON.parse(receipt.result_json);
    db.exec('COMMIT');
    return {
      statusCode: receipt.status_code, deduplicated: prior.status === 'found',
      commit_seq: receipt.commit_seq, receipt, result,
    };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function applyInTransaction(db, context, operation, runtime) {
  const identity = validateContext(context);
  const op = normalizeOperation(operation);
  return applyNormalizedInTransaction(db, identity, op, runtime);
}

function insertReceipt({ db, actor, channel, op, now }, result) {
  const receipt = db.prepare(`
    INSERT INTO operation_receipts
      (epoch_gen, actor, channel, op_id, action, request_hash, status_code, result_json, committed_at)
    VALUES (?, ?, ?, ?, ?, ?, 200, ?, ?)
    RETURNING commit_seq, epoch_gen, actor, channel, op_id, action, request_hash, status_code,
              result_json, committed_at
  `).get(op.epoch_gen, actor, channel, op.op_id, op.action, op.request_hash, JSON.stringify(result), now);
  return { ...receipt };
}

function appendEvent(tx, eventId, kind, body, payload) {
  tx.db.prepare(`
    INSERT INTO events
      (event_id, task_id, commit_seq, event_index, kind, actor, channel, body, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(eventId, tx.task.task_id, tx.commitSeq, tx.eventIndex++, kind, tx.actor, tx.channel,
    body, JSON.stringify(payload), tx.now);
}

const humanOnly = [
  'create_task', 'reassign', 'change_criteria', 'accept', 'mark_unverifiable', 'return', 'adjudicate_ask',
  'create_reminder', 'snooze_reminder', 'complete_reminder', 'reopen_reminder',
];
const ownerOnly = ['start_work', 'block_work', 'deliver'];
const machineOnly = [...ownerOnly, 'report_progress', 'add_evidence', 'raise_objection', 'reverify'];

function writeOperation(tx) {
  const { op, actor, db } = tx;
  const forbiddenActions = actor === 'xiaolong' ? machineOnly : humanOnly;
  if (forbiddenActions.includes(op.action)) forbidden();
  if (op.action === 'create_reminder') return createReminder(tx);
  if (op.reminder_id) return updateReminder(tx);
  tx.eventIndex = 0;
  tx.eventId = 'EV-' + randomUUID();
  if (op.action === 'create_task') return createTask(tx);
  if (op.ask_id) tx.ask = loadAsk(db, op);
  tx.task = loadTask(db, op.task_id ?? tx.ask.task_id);
  if (ownerOnly.includes(op.action) && actor !== tx.task.assignee) forbidden();
  checkVersions(tx.task, op);
  switch (op.action) {
    case 'comment': return recordTask(tx, 'comment', op.body);
    case 'report_progress': return recordTask(tx, 'progress', op.body);
    case 'reassign': return reassign(tx);
    case 'change_criteria': return changeCriteria(tx);
    case 'start_work':
    case 'block_work': return changeWork(tx);
    case 'ask_question': return openAsk(tx, 'question');
    case 'request_evidence': return openAsk(tx, 'evidence_request');
    case 'raise_objection': return openAsk(tx, 'objection');
    case 'withdraw_ask':
    case 'answer_ask':
    case 'adjudicate_ask': return resolveAsk(tx);
    case 'add_evidence': return addEvidence(tx);
    case 'deliver': return deliver(tx);
    case 'reverify': return reverify(tx);
    case 'accept':
    case 'mark_unverifiable': return review(tx);
    case 'return': return returnTask(tx);
    default: forbidden();
  }
}

function checkVersions(task, op) {
  if (op.work_rev !== undefined && op.work_rev !== task.work_rev) {
    conflict('WORK_REV_MISMATCH', '工作版本已变化。');
  }
  if (op.criteria_rev !== undefined && op.criteria_rev !== task.criteria_rev) {
    conflict('CRITERIA_REV_MISMATCH', '验收条件已变化。');
  }
  if (op.delivery_event_id !== undefined && op.delivery_event_id !== task.current_delivery_event_id) {
    conflict('DELIVERY_MISMATCH', '当前交付已被替换或撤销。');
  }
  if (op.review_rev !== undefined && op.review_rev !== task.review_rev) {
    conflict('REVIEW_REV_MISMATCH', '验收版本已变化。');
  }
}

function createTask(tx) {
  const { op } = tx;
  tx.task = {
    task_id: 'T-' + randomUUID(), status: 'open', assignee: op.assignee, criteria_rev: 1,
    work_rev: 1, review_rev: 1, current_delivery_event_id: null, verification_scope: op.verification_scope,
  };
  return recordTask(tx, 'task_created', op.requirement, {
    title: op.title, acceptance_criteria: op.acceptance_criteria, criteria_rev: 1,
    assignee: op.assignee, verification_scope: op.verification_scope,
  });
}

function reassign(tx) {
  const { task, op } = tx;
  if (task.status === 'accepted') conflict('INVALID_STATE', '已验收任务须先退回。');
  if (task.assignee === op.assignee) conflict('SAME_ASSIGNEE', '交接须指定另一位责任人。');
  const previous = task.assignee;
  if (task.current_delivery_event_id) task.review_rev++;
  task.assignee = op.assignee;
  task.work_rev++;
  task.current_delivery_event_id = null;
  task.status = 'open';
  return recordTask(tx, 'reassigned', op.reason, {
    previous_assignee: previous, assignee: task.assignee, work_rev: task.work_rev,
  });
}

function changeCriteria(tx) {
  const { task, op } = tx;
  if (task.status === 'accepted') conflict('INVALID_STATE', '已验收任务须先退回。');
  task.acceptance_criteria = op.acceptance_criteria;
  task.verification_scope = op.verification_scope ?? task.verification_scope;
  task.criteria_rev++;
  task.review_rev++;
  task.current_delivery_event_id = null;
  task.status = 'open';
  return recordTask(tx, 'criteria_changed', op.acceptance_criteria, {
    criteria_rev: task.criteria_rev, verification_scope: task.verification_scope, reason: op.reason,
  });
}

function changeWork(tx) {
  const { task, op } = tx;
  const start = op.action === 'start_work';
  requireStatus(task, ['open', 'returned', start ? 'blocked' : 'in_progress']);
  task.status = start ? 'in_progress' : 'blocked';
  task.work_rev++;
  return recordTask(tx, start ? 'work_started' : 'work_blocked', op.body ?? op.reason, {
    work_rev: task.work_rev, reason: op.reason,
  });
}

function loadAsk(db, op) {
  const ask = db.prepare('SELECT * FROM asks WHERE ask_id = ?').get(op.ask_id);
  if (!ask) throw new MailboxError(404, 'ASK_NOT_FOUND', '待答复项不存在。');
  if (op.task_id && op.task_id !== ask.task_id) conflict('ASK_MISMATCH', '待答复项不属于该任务。');
  return ask;
}

function openAsk(tx, kind, eventKind = 'ask_opened', payload = {}, result = {}) {
  const { op, actor, task, db, now, eventId } = tx;
  const ask_id = 'ASK-' + randomUUID();
  const blocking = kind === 'objection' || kind === 'review_failure';
  const assigned_to = blocking ? 'xiaolong' : op.assigned_to;
  const severity = blocking ? 'blocking' : 'normal';
  const body = op.body ?? '复核失败';
  if (blocking) task.review_rev++;
  const receipt = recordTask(tx, kind === 'objection' ? 'objection_raised' : eventKind, body,
    { ...payload, ask_id, kind, assigned_to, severity }, { ...result, ask_id });
  db.prepare(`
    INSERT INTO asks
      (ask_id, task_id, kind, severity, raised_by, assigned_to, source_event_id, body, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
  `).run(ask_id, task.task_id, kind, severity, actor, assigned_to, eventId, body, now);
  return receipt;
}

function closeAsk(tx, askId, status, note, eventId) {
  tx.db.prepare(`
    UPDATE asks SET status = ?, resolution_note = ?, resolved_by = ?, resolved_event_id = ?, resolved_at = ?
    WHERE ask_id = ? AND task_id = ? AND status = 'open'
  `).run(status, note ?? null, tx.actor, eventId, tx.now, askId, tx.task.task_id);
}

function resolveAsk(tx) {
  const { actor, ask, op, task } = tx;
  const adjudicate = op.action === 'adjudicate_ask';
  if (op.action === 'answer_ask' && actor !== ask.assigned_to) forbidden();
  if (op.action === 'withdraw_ask' && actor !== ask.raised_by) forbidden();
  requireStatus(ask, ['open']);
  if (adjudicate !== (ask.severity === 'blocking')) {
    conflict('ASK_KIND_MISMATCH', '阻断项须由小龙裁决，普通项仅能答复或撤回。');
  }
  if (adjudicate) task.review_rev++;
  const status = adjudicate ? 'adjudicated' : op.action === 'withdraw_ask' ? 'withdrawn' : 'answered';
  const note = op.reason ?? op.body;
  const ref = { ask_id: ask.ask_id };
  const receipt = recordTask(tx, 'ask_' + status, note, ref, ref);
  closeAsk(tx, ask.ask_id, status, note, tx.eventId);
  return receipt;
}

function observation({ task, op, actor, now }) {
  return {
    criteria_rev: task.criteria_rev, verification_scope: op.verification_scope ?? task.verification_scope,
    observed_at: op.observed_at ?? now, observed_by: actor, target_ref: op.target_ref,
  };
}

function addEvidence(tx) {
  const { op, task, db, now } = tx;
  const ref = { evidence_id: 'EVD-' + randomUUID(), content_sha256: sha256Hex(op.content) };
  const fact = observation(tx);
  const receipt = recordTask(tx, 'evidence_added', '', {
    ...ref, ...fact, criteria_ref: op.criteria_ref, truncated: op.truncated,
  }, ref);
  db.prepare(`
    INSERT INTO evidence_items
      (evidence_id, task_id, criteria_rev, criteria_ref, origin_path, observed_at, observed_by,
       target_ref, verification_scope, content, content_sha256, truncated, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ref.evidence_id, task.task_id, task.criteria_rev, op.criteria_ref, op.origin_path,
    fact.observed_at, fact.observed_by, fact.target_ref, fact.verification_scope, op.content,
    ref.content_sha256, Number(op.truncated), now);
  return receipt;
}

function checkEvidence({ db, task, op }, { expectedScope, expectedTargetRef } = {}) {
  if (op.evidence_ids.length === 0) return [];
  // The protocol rejects duplicates. Load all matching rows to verify scope and target consistency.
  const rows = db.prepare(`
    SELECT e.evidence_id, e.verification_scope, e.target_ref FROM json_each(?) ids
    JOIN evidence_items e ON e.evidence_id = ids.value
    WHERE e.task_id = ? AND e.criteria_rev = ?
  `).all(JSON.stringify(op.evidence_ids), task.task_id, task.criteria_rev);
  if (rows.length !== op.evidence_ids.length) {
    conflict('EVIDENCE_MISMATCH', '证据不存在或与当前任务及验收条件不符。');
  }
  if (expectedScope && rows.some(row => row.verification_scope !== expectedScope)) {
    conflict('EVIDENCE_SCOPE_MISMATCH', '证据的验证范围与交付或复核范围不一致。');
  }
  if (expectedTargetRef && rows.some(row => row.target_ref !== expectedTargetRef)) {
    conflict('EVIDENCE_TARGET_MISMATCH', '证据的目标标识与交付或复核目标不一致。');
  }
  return rows;
}

function deliver(tx) {
  const { task, eventId, op } = tx;
  requireStatus(task, ['open', 'in_progress', 'returned', 'ready_for_review']);
  const rows = checkEvidence(tx, {
    expectedScope: task.verification_scope,
    expectedTargetRef: op.target_ref,
  });
  let targetRef = op.target_ref ?? null;
  if (targetRef === null && rows.length > 0) {
    const firstTarget = rows[0].target_ref;
    if (rows.some(row => row.target_ref !== firstTarget)) {
      conflict('EVIDENCE_TARGET_MISMATCH', '同一次交付引用的证据目标标识不一致，请统一目标后提交。');
    }
    targetRef = firstTarget;
  }
  task.status = 'ready_for_review';
  task.current_delivery_event_id = eventId;
  task.review_rev++;
  return recordTask(tx, 'delivery', op.body, {
    criteria_rev: task.criteria_rev, work_rev: task.work_rev, review_rev: task.review_rev,
    verification_scope: task.verification_scope, target_ref: targetRef, evidence_ids: op.evidence_ids,
  }, { delivery_event_id: eventId, target_ref: targetRef });
}

function reverify(tx) {
  const { db, task, op, actor } = tx;
  requireStatus(task, ['ready_for_review', 'accepted', 'unverifiable']);
  const delivery = db.prepare(`
    SELECT actor,
           json_extract(payload_json, '$.verification_scope') AS verification_scope,
           json_extract(payload_json, '$.target_ref') AS target_ref
    FROM events WHERE event_id = ? AND task_id = ? AND kind = 'delivery'
      AND json_extract(payload_json, '$.criteria_rev') = ?
  `).get(op.delivery_event_id, task.task_id, op.criteria_rev);
  if (!delivery) conflict('DELIVERY_MISMATCH', '复核对象与当前交付不符。');

  const expectedScope = delivery.verification_scope ?? task.verification_scope;
  const observedScope = op.verification_scope ?? expectedScope;
  if (observedScope !== expectedScope) {
    conflict('VERIFICATION_SCOPE_MISMATCH', '复核验证范围与交付事实范围不一致。');
  }
  if (delivery.target_ref && op.target_ref && op.target_ref !== delivery.target_ref) {
    conflict('TARGET_REF_MISMATCH', '复核目标标识与交付目标标识不一致。');
  }
  const boundTarget = op.target_ref ?? delivery.target_ref ?? undefined;
  const evidenceRows = checkEvidence(tx, {
    expectedScope: observedScope,
    expectedTargetRef: boundTarget,
  });
  let targetRef = boundTarget ?? null;
  if (targetRef === null && evidenceRows.length > 0) {
    const firstTarget = evidenceRows[0].target_ref;
    if (evidenceRows.some(row => row.target_ref !== firstTarget)) {
      conflict('EVIDENCE_TARGET_MISMATCH', '复核引用的证据目标标识不一致。');
    }
    targetRef = firstTarget;
  }

  const result = {
    delivery_event_id: op.delivery_event_id, result: op.result, is_independent: actor !== delivery.actor,
  };
  const fact = {
    ...observation(tx), verification_scope: observedScope, target_ref: targetRef,
  };
  const payload = { ...fact, ...result, evidence_ids: op.evidence_ids };
  if (op.result === 'fail') return openAsk(tx, 'review_failure', 'reverified', payload, result);
  return recordTask(tx, 'reverified', op.body, payload, result);
}

function review(tx) {
  const { db, task, op } = tx;
  requireStatus(task, ['ready_for_review']);
  const pending = db.prepare(`
    SELECT ask_id FROM asks
    WHERE task_id = ? AND status = 'open' AND severity = 'blocking' ORDER BY ask_id
  `).all(task.task_id);
  // Normalization sorts decisions by the same ASCII identifiers and rejects duplicates.
  if (pending.length !== op.decisions.length || pending.some((ask, i) => ask.ask_id !== op.decisions[i].ask_id)) {
    conflict('DECISIONS_MISMATCH', '须对所有未决阻断项逐项裁决。');
  }
  // Always bump both review_rev and work_rev so stale pre-review return/work requests fail cleanly.
  task.review_rev += pending.length + 1;
  task.work_rev++;
  const accept = op.action === 'accept';
  task.status = accept ? 'accepted' : 'unverifiable';
  return recordTask(tx, accept ? 'accepted' : 'marked_unverifiable', op.body ?? op.reason, {
    criteria_rev: op.criteria_rev, delivery_event_id: op.delivery_event_id,
    review_rev: op.review_rev, reason: op.reason, adjudicated_ask_ids: pending.map(ask => ask.ask_id),
  });
}

function returnTask(tx) {
  const { task, op } = tx;
  requireStatus(task, ['ready_for_review', 'unverifiable', 'accepted']);
  if (task.status !== op.expected_status) {
    conflict('INVALID_STATE', '任务当前状态与退回请求预期状态不符。');
  }
  const previous = task.current_delivery_event_id;
  task.current_delivery_event_id = null;
  task.review_rev++;
  task.work_rev++;
  task.status = 'returned';
  return recordTask(tx, 'returned', op.reason, {
    delivery_event_id: previous, criteria_rev: task.criteria_rev, from_status: op.expected_status,
  });
}

function createReminder(tx) {
  const { db, op, now } = tx;
  if (op.task_id) loadTask(db, op.task_id);
  const result = {
    reminder_id: 'REM-' + randomUUID(), task_id: op.task_id ?? null,
    status: 'open', snoozed_until: null, revision: 1,
  };
  const receipt = insertReceipt(tx, result);
  db.prepare(`
    INSERT INTO reminders
      (reminder_id, author, recipient, task_id, title, body, status, revision, created_at, updated_at)
    VALUES (?, 'xiaolong', 'xiaolong', ?, ?, ?, 'open', 1, ?, ?)
  `).run(result.reminder_id, result.task_id, op.title, op.body, now, now);
  return receipt;
}

function updateReminder(tx) {
  const { db, op, now } = tx;
  const reminder = db.prepare('SELECT * FROM reminders WHERE reminder_id = ?').get(op.reminder_id);
  if (!reminder) throw new MailboxError(404, 'REMINDER_NOT_FOUND', '提醒不存在。');
  if (op.revision !== reminder.revision) conflict('REVISION_MISMATCH', '提醒版本已变化。');
  const reopen = op.action === 'reopen_reminder';
  requireStatus(reminder, reopen ? ['done', 'snoozed'] : ['open', 'snoozed']);
  const result = {
    reminder_id: reminder.reminder_id, task_id: reminder.task_id, revision: reminder.revision + 1,
    status: reopen ? 'open' : op.action === 'snooze_reminder' ? 'snoozed' : 'done',
    snoozed_until: op.snoozed_until ?? null,
  };
  const receipt = insertReceipt(tx, result);
  db.prepare(`
    UPDATE reminders SET status = ?, snoozed_until = ?, revision = ?, updated_at = ? WHERE reminder_id = ?
  `).run(result.status, result.snoozed_until, result.revision, now, result.reminder_id);
  return receipt;
}

function insertTask({ db, task, op, now }) {
  db.prepare(`
    INSERT INTO tasks
      (task_id, title, requirement, acceptance_criteria, criteria_rev, assignee, status, review_rev,
       work_rev, verification_scope, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, ?, 'open', 1, 1, ?, ?, ?)
  `).run(task.task_id, op.title, op.requirement, op.acceptance_criteria, task.assignee,
    task.verification_scope, now, now);
}

function updateTask({ db, task, now }) {
  db.prepare(`
    UPDATE tasks SET acceptance_criteria = ?, criteria_rev = ?, assignee = ?, status = ?,
      current_delivery_event_id = ?, review_rev = ?, work_rev = ?, verification_scope = ?, updated_at = ?
    WHERE task_id = ?
  `).run(task.acceptance_criteria, task.criteria_rev, task.assignee, task.status,
    task.current_delivery_event_id, task.review_rev, task.work_rev, task.verification_scope, now, task.task_id);
}

function recordTask(tx, kind, body = '', payload = {}, extra = {}) {
  const { task, eventId } = tx;
  const receipt = insertReceipt(tx, {
    task_id: task.task_id, event_id: eventId, status: task.status, assignee: task.assignee,
    criteria_rev: task.criteria_rev, work_rev: task.work_rev, review_rev: task.review_rev,
    current_delivery_event_id: task.current_delivery_event_id, ...extra,
  });
  tx.commitSeq = receipt.commit_seq;
  if (kind === 'task_created') insertTask(tx);
  for (const { ask_id, reason } of tx.op.decisions ?? []) {
    const decisionId = 'EV-' + randomUUID();
    appendEvent(tx, decisionId, 'ask_adjudicated', reason, { ask_id });
    closeAsk(tx, ask_id, 'adjudicated', reason, decisionId);
  }
  appendEvent(tx, eventId, kind, body, payload);
  if (!['task_created', 'comment', 'progress'].includes(kind)) updateTask(tx);
  return receipt;
}
