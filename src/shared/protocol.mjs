import { randomUUID } from 'node:crypto';
import {
  BODY_LIMIT, EVIDENCE_MAX_BYTES, MailboxError, TITLE_LIMIT, assertNoHighConfidenceSecret,
  normalizeLineEndings, sha256Hex, utf8ByteLength,
} from './content.mjs';

export { MailboxError };

// The system activation anchor is internal and never a client identity or action.
const MACHINES = ['zhizhou', 'codex'];
export const ACTORS = Object.freeze(['xiaolong', ...MACHINES]);
export const CHANNELS = Object.freeze(['web', 'machine']);
export const TASK_STATUSES = Object.freeze([
  'open', 'in_progress', 'blocked', 'ready_for_review', 'returned', 'accepted', 'unverifiable',
]);
export const ASK_KINDS = Object.freeze(['question', 'evidence_request', 'objection', 'review_failure']);
export const REMINDER_STATUSES = Object.freeze(['open', 'snoozed', 'done']);
export const VERIFICATION_SCOPES = Object.freeze(['static_artifact', 'runtime_state']);

export function validateContext(context) {
  const { actor, channel } = context ?? {};
  if (!ACTORS.includes(actor) || channel !== (actor === 'xiaolong' ? 'web' : 'machine')) {
    throw new MailboxError(403, 'FORBIDDEN', '身份与通道不匹配。');
  }
  return { actor, channel };
}

const OP_ID = /^OP-([1-9]\d{0,15})-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

export function issueOpId(epochGen) {
  if (!Number.isSafeInteger(epochGen) || epochGen < 1) {
    throw new MailboxError(400, 'INVALID_EPOCH', '代次必须为正整数。');
  }
  return 'OP-' + epochGen + '-' + randomUUID();
}

export function parseOpId(opId) {
  const match = typeof opId === 'string' && OP_ID.exec(opId);
  if (!match || !Number.isSafeInteger(Number(match[1]))) return null;
  return { epochGen: Number(match[1]), uuid: match[2], raw: opId };
}

function invalid(field) {
  throw new MailboxError(400, 'INVALID_OPERATION', '操作字段缺失或无效。', { field });
}

function isRecord(value) {
  return value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function revision(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) invalid(field);
  return value;
}

export function isEntityId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function id(value, field) {
  if (!isEntityId(value)) invalid(field);
  return value;
}

function text(value, field) {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed()) invalid(field);
  const normalized = normalizeLineEndings(value);
  if (!normalized.trim()) invalid(field);
  if (field === 'content') {
    if (utf8ByteLength(normalized) > EVIDENCE_MAX_BYTES) {
      throw new MailboxError(400, 'EVIDENCE_TOO_LARGE', '证据超过 UTF-8 字节限制。');
    }
  } else if (normalized.length > (field === 'title' ? TITLE_LIMIT : BODY_LIMIT)) {
    invalid(field);
  }
  return normalized;
}

function timestamp(value, field) {
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
  if (typeof value !== 'string' || !iso.test(value) || !Number.isFinite(Date.parse(value))) invalid(field);
  // Date.parse silently rolls some invalid calendar dates into the next month.
  const date = value.slice(0, 10);
  if (new Date(date).toISOString().slice(0, 10) !== date) invalid(field);
  return new Date(value).toISOString();
}

function truncated(value = false) {
  if (![true, false, 0, 1].includes(value)) invalid('truncated');
  return Boolean(value);
}

function evidenceIds(values) {
  if (!Array.isArray(values)) invalid('evidence_ids');
  const ids = Array.from(values, value => id(value, 'evidence_ids')).sort();
  if (new Set(ids).size !== ids.length) invalid('evidence_ids');
  return ids;
}

function decisions(values = []) {
  if (!Array.isArray(values)) invalid('decisions');
  const seen = new Set();
  const items = [];
  for (const item of values) {
    if (!isRecord(item) || Object.keys(item).length !== 2) invalid('decisions');
    const ask_id = id(item.ask_id, 'ask_id');
    if (seen.has(ask_id)) invalid('decisions');
    seen.add(ask_id);
    items.push({ ask_id, reason: text(item.reason, 'reason') });
  }
  return items.sort((a, b) => (a.ask_id > b.ask_id) - (a.ask_id < b.ask_id));
}

const optionalRevision = (value, field) => value === undefined ? undefined : revision(value, field);
const optionalText = (value, field) => value === undefined ? undefined : text(value, field);
const optionalTime = (value, field) => value === undefined ? undefined : timestamp(value, field);
const optionalId = (value, field) => value == null ? undefined : id(value, field);
const scope = value => {
  if (value !== undefined && !VERIFICATION_SCOPES.includes(value)) invalid('verification_scope');
  return value;
};

const askTarget = { task_id: optionalId, ask_id: id };
const work = { task_id: id, work_rev: revision };
const observation = { verification_scope: scope, observed_at: optionalTime };
const review = {
  task_id: id, criteria_rev: revision, delivery_event_id: id, review_rev: revision,
  decisions, body: optionalText, reason: optionalText,
};
const reminder = { reminder_id: id, revision };

// The field order here also fixes the JSON representation used for the request hash.
const fieldsByAction = {
  create_task: {
    title: text, requirement: text, acceptance_criteria: text, assignee: MACHINES,
    verification_scope: value => scope(value) ?? 'static_artifact',
  },
  reassign: { task_id: id, assignee: MACHINES, work_rev: optionalRevision, reason: optionalText },
  change_criteria: {
    task_id: id, acceptance_criteria: text, criteria_rev: optionalRevision,
    verification_scope: scope, reason: optionalText,
  },
  comment: { task_id: id, body: text },
  ask_question: { task_id: id, assigned_to: ACTORS, body: text },
  request_evidence: { task_id: id, assigned_to: ACTORS, body: text },
  answer_ask: { ...askTarget, body: text },
  withdraw_ask: { ...askTarget, reason: optionalText },
  report_progress: { task_id: id, body: text },
  start_work: { ...work, body: optionalText },
  block_work: { ...work, body: optionalText, reason: optionalText },
  add_evidence: {
    task_id: id, criteria_rev: revision, criteria_ref: text, origin_path: text,
    ...observation, target_ref: text, content: text, truncated,
  },
  raise_objection: { task_id: id, body: text },
  deliver: { ...work, criteria_rev: revision, target_ref: optionalText, body: text, evidence_ids: evidenceIds },
  reverify: {
    task_id: id, criteria_rev: revision, delivery_event_id: id, result: ['pass', 'fail'],
    ...observation, target_ref: optionalText, body: optionalText, evidence_ids: (value = []) => evidenceIds(value),
  },
  accept: review,
  mark_unverifiable: review,
  return: {
    task_id: id, expected_status: ['ready_for_review', 'unverifiable', 'accepted'],
    criteria_rev: revision, delivery_event_id: id, review_rev: revision, reason: text,
  },
  adjudicate_ask: { ...askTarget, reason: text },
  create_reminder: { task_id: optionalId, title: text, body: text },
  snooze_reminder: { ...reminder, snoozed_until: timestamp },
  complete_reminder: reminder,
  reopen_reminder: reminder,
};
export const ACTIONS = Object.freeze(Object.keys(fieldsByAction));
export const WEB_ACTIONS = Object.freeze([
  'create_task', 'reassign', 'change_criteria', 'comment', 'ask_question', 'request_evidence',
  'answer_ask', 'withdraw_ask', 'accept', 'mark_unverifiable', 'return', 'adjudicate_ask',
  'create_reminder', 'snooze_reminder', 'complete_reminder', 'reopen_reminder',
]);
export const MACHINE_ACTIONS = Object.freeze([
  'comment', 'report_progress', 'ask_question', 'request_evidence', 'answer_ask', 'withdraw_ask',
  'start_work', 'block_work', 'add_evidence', 'raise_objection', 'deliver', 'reverify',
]);

function normalizeField(rule, value, key) {
  if (typeof rule === 'function') return rule(value, key);
  if (!rule.includes(value)) invalid(key);
  return value;
}

export function normalizeOperation(input) {
  if (!isRecord(input)) invalid('operation');
  if ('actor' in input || 'channel' in input) invalid('identity');
  const { op_id, epoch_gen, action } = input;
  if (!parseOpId(op_id)) invalid('op_id');
  revision(epoch_gen, 'epoch_gen');
  if (!ACTIONS.includes(action)) invalid('action');
  const rules = fieldsByAction[action];
  for (const key of Object.keys(input)) {
    if (!['op_id', 'epoch_gen', 'action'].includes(key) && !Object.hasOwn(rules, key)) invalid('operation');
  }
  const request = { epoch_gen, action };
  for (const [key, rule] of Object.entries(rules)) {
    const value = normalizeField(rule, input[key], key);
    if (value !== undefined) request[key] = value;
  }
  assertNoHighConfidenceSecret(request);
  return { op_id, ...request, request_hash: sha256Hex(JSON.stringify(request)) };
}
