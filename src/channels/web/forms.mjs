import { ACTORS, VERIFICATION_SCOPES, WEB_ACTIONS, isEntityId, parseOpId } from '../../shared/protocol.mjs';
import { normalizeLineEndings, sha256Hex } from '../../shared/content.mjs';
import { BODY_LIMIT, RequestError, TITLE_LIMIT, redactForRefill } from './security.mjs';

export const XIAOLONG = Object.freeze({ actor: 'xiaolong', channel: 'web' });
export const DEFAULT_ASSIGNEE = 'zhizhou';

export const CHOICES = {
  assignee: ACTORS.filter(actor => actor !== XIAOLONG.actor),
  assigned_to: ACTORS,
  verification_scope: VERIFICATION_SCOPES,
};

const ask = ['task_id', 'ask_id'];
const review = ['task_id', 'criteria_rev', 'delivery_event_id', 'review_rev'];
const decisionForm = { target: review, inputs: ['body', 'reason'], optional: ['body', 'reason'], decisions: true };
const question = { target: ['task_id'], inputs: ['assigned_to', 'body'] };
const reminder = ['reminder_id', 'revision'];
const discussionGoal = '本轮信件以获得明确回复、可行方案或待确认问题为目标，不包含实施授权。正式执行前另行确认验收条件。';

export const FORMS = {
  create_task: {
    target: [], inputs: ['title', 'requirement', 'assignee', 'verification_scope', 'acceptance_criteria'],
    optional: ['verification_scope', 'acceptance_criteria'],
  },
  reassign: { target: ['task_id', 'work_rev'], inputs: ['assignee', 'reason'], optional: ['reason'] },
  change_criteria: {
    target: ['task_id', 'criteria_rev'], inputs: ['acceptance_criteria', 'verification_scope', 'reason'],
    optional: ['verification_scope', 'reason'],
  },
  comment: { target: ['task_id'], inputs: ['body'] },
  ask_question: question,
  request_evidence: question,
  answer_ask: { target: ask, inputs: ['body'] },
  withdraw_ask: { target: ask, inputs: ['reason'], optional: ['reason'] },
  adjudicate_ask: { target: ask, inputs: ['reason'] },
  accept: decisionForm,
  mark_unverifiable: decisionForm,
  return: { target: [...review, 'expected_status'], inputs: ['reason'] },
  create_reminder: { target: ['task_id'], inputs: ['title', 'body'], optional: ['task_id'] },
  snooze_reminder: { target: reminder, inputs: ['snoozed_until'] },
  complete_reminder: { target: reminder, inputs: [] },
  reopen_reminder: { target: reminder, inputs: [] },
};

const returnable = ['ready_for_review', 'unverifiable', 'accepted'];
const revisions = ['work_rev', 'criteria_rev', 'review_rev', 'revision'];

export function taskActions(task) {
  const actions = ['comment', 'ask_question', 'request_evidence'];
  if (task.status !== 'accepted') actions.push('reassign', 'change_criteria');
  if (task.current_delivery_event_id) {
    if (task.status === 'ready_for_review') actions.push('accept', 'mark_unverifiable');
    if (returnable.includes(task.status)) actions.push('return');
  }
  return actions;
}

export function askActions(item) {
  if (item.status !== 'open') return [];
  if (item.severity === 'blocking') return ['adjudicate_ask'];
  const actions = [];
  if (item.assigned_to === XIAOLONG.actor) actions.push('answer_ask');
  if (item.raised_by === XIAOLONG.actor) actions.push('withdraw_ask');
  return actions;
}

export function reminderActions(item) {
  const actions = [];
  if (item.status !== 'done') actions.push('snooze_reminder', 'complete_reminder');
  if (item.status !== 'open') actions.push('reopen_reminder');
  return actions;
}

function invalid() {
  throw new RequestError(400);
}

function checkAction(action) {
  if (!WEB_ACTIONS.includes(action)) invalid();
  return FORMS[action];
}

function checkChoice(form, name, value) {
  if (value === '' && form.optional?.includes(name)) return value;
  if (!CHOICES[name].includes(value)) invalid();
  return value;
}

function checkTarget(name, value) {
  if (revisions.includes(name)) {
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) invalid();
    return Number(value);
  }
  if (name === 'expected_status' ? !returnable.includes(value) : !isEntityId(value)) invalid();
  return value;
}

function decisionsHash(ids) {
  return sha256Hex(JSON.stringify([...new Set(ids)].sort()));
}

function parseContext(query) {
  const action = query.get('action');
  const form = checkAction(action);
  const context = {};
  const values = {};
  const decisions_hash = query.get('decisions_hash');
  const seen = new Set();
  for (const [key, value] of query) {
    // Validate old links for duplicates but never use their IDs to populate a form.
    const legacyId = form.decisions && decisions_hash === null && key === 'ask_id';
    const name = legacyId ? 'decision:' + checkTarget(key, value) : key;
    if (seen.has(name)) invalid();
    seen.add(name);
    if (legacyId || key === 'action' || key === 'activation_id') continue;
    if (form.decisions && key === 'decisions_hash') {
      if (!/^[a-f0-9]{64}$/.test(value)) invalid();
    } else if (form.target.includes(key)) context[key] = checkTarget(key, value);
    else if (form.inputs.includes(key) && Object.hasOwn(CHOICES, key)) values[key] = checkChoice(form, key, value);
    else invalid();
  }
  return { action, context, values, decisions_hash, decision_ids: [] };
}

export function taskVersions(task) {
  return {
    work_rev: task.work_rev, criteria_rev: task.criteria_rev, review_rev: task.review_rev,
    delivery_event_id: task.current_delivery_event_id, expected_status: task.status,
  };
}

function taskSnapshot(model, detail, fresh) {
  const { action, context, values } = model;
  const { task, blocking_asks: blocking, open_asks: questions } = detail;
  const form = FORMS[action];
  const asks = action === 'adjudicate_ask' ? blocking : questions;
  const item = context.ask_id && asks.find(row => row.ask_id === context.ask_id);
  const allowed = context.ask_id ? item && askActions(item) : taskActions(task);
  if (!allowed?.includes(action)) model.stale = true;

  if (form.decisions) {
    const ids = blocking.map(row => row.ask_id);
    if (model.decisions_hash !== decisionsHash(ids)) model.stale = true;
    if (!model.stale) {
      model.decision_ids = ids;
      model.blocking = blocking;
    }
  }
  if (fresh && !model.stale) {
    if (action === 'reassign') values.assignee ??= CHOICES.assignee.find(name => name !== task.assignee);
    if (action === 'change_criteria') values.verification_scope ??= task.verification_scope;
    if (form.inputs.includes('assigned_to')) values.assigned_to ??= task.assignee;
  }
  model.title = task.title;
  model.askBody = item?.body;
  return taskVersions(task);
}

export function composeModel(mailbox, query, fresh) {
  const model = parseContext(query);
  const { action, context } = model;
  const { target, optional } = FORMS[action];
  model.activationId = query.get('activation_id') ?? (fresh ? mailbox.activationId : null);
  if (!model.activationId) invalid();
  model.stale = model.activationId !== mailbox.activationId;
  if (model.stale) return model;

  for (const key of target) {
    if (['task_id', 'ask_id', 'reminder_id'].includes(key) && !optional?.includes(key) && !context[key]) invalid();
  }
  let snapshot = {};
  if (context.task_id) {
    const detail = mailbox.getWebTaskDetail(XIAOLONG, context.task_id, { eventsLimit: 1 });
    if (!detail) throw new RequestError(404);
    if (action === 'create_reminder') model.title = detail.task.title;
    else snapshot = taskSnapshot(model, detail, fresh);
  } else if (context.reminder_id) {
    const item = mailbox.getReminder(XIAOLONG, context.reminder_id);
    if (!item) throw new RequestError(404);
    if (!reminderActions(item).includes(action)) model.stale = true;
    model.title = item.title;
    snapshot = { revision: item.revision };
  }
  for (const key of target) {
    if (!Object.hasOwn(snapshot, key)) continue;
    // Only /compose/new can capture a missing version. Reopening never rebases it.
    if (fresh && context[key] === undefined && snapshot[key] != null) context[key] = snapshot[key];
    if (context[key] !== snapshot[key]) model.stale = true;
  }
  return model;
}

export function composeLocation(opId, { action, activationId, context, values = {}, decision_ids = [] }) {
  const form = checkAction(action);
  const query = new URLSearchParams({ action });
  if (activationId) query.set('activation_id', activationId);
  for (const name of form.target) {
    if (context[name] != null) query.set(name, context[name]);
  }
  for (const name of form.inputs) {
    if (Object.hasOwn(CHOICES, name) && values[name]) query.set(name, values[name]);
  }
  if (form.decisions) query.set('decisions_hash', decisionsHash(decision_ids));
  return '/compose/' + opId + '?' + query;
}

export function checkOperationId(fields, opId) {
  const parsed = parseOpId(opId);
  if (!parsed || fields.get('op_id') !== opId) invalid();
  checkAction(fields.get('action'));
  return parsed.epochGen;
}

const hidden = ['action', 'op_id', 'epoch_gen', 'activation_id', 'csrf_token'];

export function readSubmission(fields) {
  const action = fields.get('action');
  const form = checkAction(action);
  const context = {};
  const values = {};
  const decision_ids = [];
  for (const key of form.target) {
    if (!fields.has(key) && form.optional?.includes(key)) continue;
    context[key] = checkTarget(key, fields.get(key));
  }
  for (const [key, value] of fields) {
    if (hidden.includes(key) || form.target.includes(key)) continue;
    if (key.startsWith('decision:') && form.decisions) {
      decision_ids.push(checkTarget('ask_id', key.slice('decision:'.length)));
      values[key] = normalizeLineEndings(value);
      continue;
    }
    if (!form.inputs.includes(key)) invalid();
    values[key] = Object.hasOwn(CHOICES, key) ? checkChoice(form, key, value) : normalizeLineEndings(value);
  }
  return { action, context, values, decision_ids, activationId: fields.get('activation_id') };
}

// The posted fields are the only source for a refill, even if the target has since changed.
export function refillModel(fields) {
  const model = readSubmission(fields);
  if (FORMS[model.action].decisions) model.decisions_hash = decisionsHash(model.decision_ids);
  for (const [name, value] of Object.entries(model.values)) {
    if (Object.hasOwn(CHOICES, name)) continue;
    if (name === 'snoozed_until') {
      if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)?$/.test(value)) invalid();
      continue;
    }
    model.values[name] = redactForRefill(value, name === 'title' ? TITLE_LIMIT : BODY_LIMIT);
  }
  return { ...model, refill: true };
}

// Native datetime-local uses the clock of this loopback host. The core accepts an explicit zone only.
function reminderTime(value) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(value)) return value;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) invalid();
  const wallTime = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  if (!wallTime.toISOString().startsWith(value)) invalid();
  return date.toISOString();
}

export function buildOperation({ opId, epochGen, action, context, values, decision_ids }) {
  const op = { op_id: opId, epoch_gen: epochGen, action, ...context };
  const form = FORMS[action];
  if (form.decisions) {
    op.decisions = decision_ids.map(ask_id => ({ ask_id, reason: values['decision:' + ask_id] }));
  }
  for (const key of form.inputs) {
    const value = values[key];
    if (form.optional?.includes(key) && !value?.trim()) continue;
    op[key] = key === 'snoozed_until' ? reminderTime(value) : value;
  }
  if (action === 'create_task') {
    op.assignee ??= DEFAULT_ASSIGNEE;
    op.acceptance_criteria ??= discussionGoal;
  }
  return op;
}
