import { BODY_LIMIT, TITLE_LIMIT } from './security.mjs';
import { CHOICES, DEFAULT_ASSIGNEE, FORMS, askActions, composeLocation, reminderActions, taskActions, taskVersions } from './forms.mjs';

const labels = {
  create_task: '寄信', create_reminder: '新建自留信',
  snooze_reminder: '推迟提醒', complete_reminder: '完成自留信', reopen_reminder: '重新开启自留信',
  reminder_id: '自留信编号', revision: '自留信版本', snoozed_until: '提醒时间（本机时间）',
  snoozed: '已推迟', done: '已完成', updated_at: '更新时间', created_at: '创建时间',
  reassign: '转交任务', change_criteria: '修改验收条件', comment: '留言', ask_question: '提问',
  request_evidence: '请求证据', answer_ask: '答复', withdraw_ask: '撤回', adjudicate_ask: '裁决阻断项',
  accept: '验收', mark_unverifiable: '标记为无法核验', return: '退回',
  assigned_to: '请谁答复', reason: '理由', body: '正文', task_id: '任务编号', ask_id: '待答复项编号',
  work_rev: '工作版本', criteria_rev: '验收条件版本', review_rev: '审阅版本',
  delivery_event_id: '交付编号', expected_status: '预期状态',
  decisions_hash: '待裁决项集合摘要',
  epoch_gen: '恢复代次', activation_id: '激活身份', action: '动作', status: '状态',
  event_id: '事件编号', current_delivery_event_id: '当前交付编号', committed_at: '提交时间',
  source_event_id: '发起事件编号', resolved_event_id: '处理事件编号',
  actor: '操作人', channel: '通道', commit_seq: '提交序号',
  evidence_id: '证据编号', criteria_ref: '条件引用', origin_path: '来源路径', observed_at: '观测时间',
  observed_by: '观测人', target_ref: '观测目标', content_sha256: '内容摘要', truncated: '是否截断',
  pass: '通过', fail: '失败', result: '结果', from_status: '原状态',
  report_progress: '报告进度', start_work: '开始工作', block_work: '报告受阻', add_evidence: '添加证据',
  raise_objection: '提出异议', deliver: '交付', reverify: '复核', task: '任务',
  task_created: '创建任务', reassigned: '转交任务', criteria_changed: '修改验收条件', progress: '进度',
  work_started: '开始工作', work_blocked: '工作受阻', ask_opened: '提出问题或证据请求',
  objection_raised: '提出异议', ask_answered: '已答复', ask_withdrawn: '已撤回', ask_adjudicated: '已裁决',
  evidence_added: '添加证据', delivery: '交付', reverified: '复核', marked_unverifiable: '标记为无法核验',
  open: '待处理', blocked: '受阻', in_progress: '进行中', ready_for_review: '待验收', returned: '已退回',
  accepted: '已验收', unverifiable: '无法核验', question: '问题', evidence_request: '证据请求',
  objection: '异议', review_failure: '复核失败', answered: '已答复', adjudicated: '已裁决', withdrawn: '已撤回',
  title: '标题', requirement: '需求', acceptance_criteria: '验收条件', assignee: '责任人',
  verification_scope: '验证范围', static_artifact: '静态产物', runtime_state: '运行状态',
  xiaolong: '小龙', codex: 'Codex', zhizhou: '纸舟',
};

export function escapeHtml(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const h = escapeHtml;
const label = key => Object.hasOwn(labels, key) ? labels[key] : key;
const link = (url, text) => `<a href="${h(url)}">${h(text)}</a>`;
const composeLink = (action, context = {}, decision_ids, activationId, caption = label(action)) =>
  link(composeLocation('new', { action, context, decision_ids, activationId }), caption);

function nav(...links) {
  const content = links.filter(Boolean).join(' ');
  return content ? `<nav>${content}</nav>` : '';
}

function page(title, content) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h(title)} · DragonMailbox</title>
<style>
*{box-sizing:border-box}
body{max-width:54rem;margin:auto;padding:1.2rem;color:#182935;font:1rem/1.65 system-ui,sans-serif;overflow-wrap:anywhere}
header,nav{display:flex;align-items:center;gap:.6rem 1.2rem;flex-wrap:wrap}
header{border-bottom:2px solid #164e63;padding-bottom:.7rem}
h1,h2,h3{line-height:1.4;margin:1em 0 .5em}
h1{font-size:1.65rem}h2{font-size:1.25rem}h3{font-size:1.05rem}
a{color:#075686;text-underline-offset:.2em}
p{margin:.4em 0}ul,ol{padding-left:1.4rem}li{margin:.65rem 0}
dl{display:grid;grid-template-columns:minmax(6em,auto) 1fr;gap:.35rem 1rem}dt{font-weight:600}dd{margin:0}
small{color:#445967}pre,.text{white-space:pre-wrap;overflow-wrap:anywhere}
pre{background:#f1f5f7;padding:1rem}
.notice,.alert{padding:.75rem 1rem;margin:1rem 0;background:#edf6fa;border-left:4px solid #075686}
.alert{color:#8d1111;background:#fff0ed;border-color:#b82020}
label{display:block;margin:1rem 0}
input,textarea,select,button{font:inherit;padding:.45rem .65rem;border:1px solid #7b8e98;border-radius:.25rem}
input,textarea,select{display:block;width:100%;margin-top:.25rem}
button{background:#164e63;color:white;cursor:pointer;padding:.55rem 1.5rem}
summary{cursor:pointer;color:#164e63}details{margin:.7rem 0}
.inbox section{border-bottom:1px solid #dce5e8;padding-bottom:.6rem;margin-bottom:.8rem}
.inbox ul{list-style:none;padding:0;margin:0}
.inbox li{margin:.4rem 0}
.line{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#445967}
.tag{font-size:.88em;color:#164e63;background:#e4f2f3;padding:.1em .45em;border-radius:.25em}
.urgent{color:#872f13;background:#ffecdf}
</style></head><body>
<header>${link('/', 'DragonMailbox · 首页')}</header>
<main><h1>${h(title)}</h1>${content}</main></body></html>`;
}

function section(title, items, render, footer = '') {
  const content = items.length ? '<ul>' + items.map(item => '<li>' + render(item) + '</li>').join('') + '</ul>'
    : '<p>暂无记录</p>';
  return `<section><h2>${h(title)}</h2>${content}${footer}</section>`;
}

function metadata(row, keys) {
  return '<dl>' + keys.filter(key => row[key] != null).map(key =>
    `<dt>${h(label(key))} <small>${h(key)}</small></dt><dd>${h(row[key])}</dd>`).join('') + '</dl>';
}

function receiptSummary(item, ref = link) {
  const op = item.actor === 'xiaolong' ? ref('/receipts/' + item.op_id, item.op_id) : h(item.op_id);
  return `#${h(item.commit_seq)} · ${h(label(item.actor))} · ${h(label(item.action))} · ${op}
    ${item.task_id ? ref('/tasks/' + item.task_id, '关联任务') : ''}
    ${item.reminder_id ? ref('/reminders/' + item.reminder_id, '关联自留信') : ''}
    <small>${h(item.committed_at)}</small>`;
}

function blockingStatus(item) {
  if (item.has_open_blocking === true) return '<strong>有未决阻断项</strong>';
  if (item.has_open_blocking === false) return '无未决阻断项';
  return '复核状态未知';
}

function views({ views: v }, live = true) {
  // Historical snapshots have no functioning links to the unavailable database.
  const ref = live ? link : (_path, text) => h(text);
  const task = item => ref('/tasks/' + item.task_id, item.title);
  function pending(item) {
    const marker = item.pinned ? '置顶 · 阻断' : item.severity === 'blocking' ? '阻断' : '';
    return `${marker ? `<strong>${marker}</strong> · ` : ''}${task(item)} · ${h(label(item.kind))}
      · ${h(label(item.status))} · 等待${h(label(item.assigned_to))}
      <p class="text">${h(item.body)}</p>`;
  }
  function completed(item) {
    return `${task(item)} · ${blockingStatus(item)} · <small>${h(item.completed_at)}</small>
      <p class="text">${h(item.body)}</p>
      <p>${h(label(item.delivery_actor))} 交付 · 证据 ${h(item.evidence_count)} 份
        ${evidenceLinks(item.evidence_ids, ref)}</p>
      ${observation(item.verification_scope, { ...item, result: item.verification_result }, item.delivery_target_ref)}`;
  }
  // The core orders pinned items first, then blocking items and newest activity.
  return section('等我处理', v.waiting_for_xiaolong, pending)
    + section('我在等谁', v.waiting_for_others, pending)
    + section('最近完成及凭据', v.recent_completed, completed)
    + section('到期自留信', v.reminders, item =>
      reminderSummary(item, ref) + `<p class="text">${h(item.body)}</p>`)
    + section('最近写入回执', v.recent_receipts, item => receiptSummary(item, ref));
}

// Bound the actual response text as well as the displayed line on narrow screens.
function excerpt(value, limit = 56) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
    .replace(/(?:(?:OP-\d+|T|ASK|EV|E)-)?[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi, '〔编号〕')
    .replace(/(?:work|criteria|review)_rev\s*[:=]?\s*\d+/gi, '〔版本〕');
  const chars = Array.from(text);
  return h(chars.length > limit ? chars.slice(0, limit).join('') + '…' : text);
}

function inboxItem(item, tag, summary, caption, { url = '/tasks/' + item.task_id, urgent = false } = {}) {
  return `<span class="tag${urgent ? ' urgent' : ''}">${h(tag)}</span> <strong>${excerpt(item.title, 36)}</strong>
    ${link(url, caption)}<span class="line">${excerpt(summary)}</span>`;
}

function decisionItem(item, activationId) {
  if (item.severity === 'blocking') {
    return inboxItem(item, item.pinned ? '置顶 · 已验收后阻断' : '阻断', item.body, '处理', { urgent: true });
  }
  const url = composeLocation('new', { action: 'answer_ask', context: item, activationId });
  return inboxItem(item, '待答复', item.body, '回信', { url });
}

function reviewItem(item) {
  const ready = item.status === 'ready_for_review';
  const tag = label(item.status) + (item.has_open_blocking ? ' · 有阻断' : '');
  return inboxItem(item, tag, item.delivery_summary || '暂无交付摘要', ready ? '验收' : '查看',
    { urgent: !ready || item.has_open_blocking });
}

function progressItem(item) {
  const { latest_event_kind: kind, latest_summary: body, status } = item;
  const waiting = '等待' + label(item.waiting_for);
  if (kind === 'task_created') return inboxItem(item, label(status), '已寄出，' + waiting + '回复', '查看');

  let next;
  if (item.has_open_blocking) next = '有阻断，' + waiting + '裁决';
  else if (item.pending_severity === 'normal') next = waiting + '答复';
  else if (status === 'ready_for_review') next = waiting + '验收';
  else next = waiting + (status === 'unverifiable' ? '处理' : '跟进');
  const tag = status === 'open' || (status === 'ready_for_review' && !item.pending_severity)
    ? next : label(status) + ' · ' + next;
  const resolved = ['ask_answered', 'ask_withdrawn', 'ask_adjudicated'].includes(kind);
  const summary = resolved && body ? label(kind) + ' · ' + body : body || label(kind) || '暂无新进展';
  return inboxItem(item, tag, summary, '查看');
}

function inboxSection(title, group, render, morePath) {
  const heading = title + '（' + group.total + '）';
  return section(heading, group.items, render, group.has_more ? nav(link(morePath, '查看更多')) : '');
}

export function renderHome(inbox, activationId) {
  const decisions = inboxSection('待决定', inbox.pending_decisions, item => decisionItem(item, activationId), '/inbox/decisions');
  const reviews = inboxSection('待验收', inbox.pending_reviews, reviewItem, '/inbox/reviews');
  const messages = section('最近来信', inbox.recent_messages.items, item =>
    inboxItem(item, item.kind === 'ask_withdrawn' ? label(item.actor) + ' · ' + label(item.kind) : label(item.actor),
      item.body || label(item.kind), '阅读'));
  const progress = section('愿望进度', inbox.wish_progress.items, progressItem);
  const links = nav(link('/compose/new?action=create_task', '寄信'), link('/tasks', '全部愿望'),
    link('/reminders', '自留信'), link('/receipts', '最近寄出'), link('/advanced', '高级'));
  return page('小龙的信箱', `<div class="inbox">${decisions}${reviews}${messages}${progress}</div>${links}`);
}

export function renderInboxMore(inbox, path, activationId) {
  const decisions = path === '/inbox/decisions';
  const group = decisions ? inbox.pending_decisions : inbox.pending_reviews;
  const render = decisions ? item => decisionItem(item, activationId) : reviewItem;
  const more = group.has_more ? `<p>已列出前 ${group.items.length} 条，其余请查阅${link('/tasks', '全部愿望')}。</p>` : '';
  return page(decisions ? '待决定' : '待验收', `<div class="inbox">${section('共 ' + group.total + ' 条', group.items, render)}</div>${more}`);
}

export function renderAdvanced(briefing) {
  return page('高级', nav(composeLink('create_task'), composeLink('create_reminder'),
    link('/tasks', '全部任务'), link('/reminders', '全部自留信'), link('/receipts', '个人回执'))
    + metadata(briefing, ['epoch_gen', 'activation_id', 'commit_seq']) + views(briefing));
}

export function renderDegradedHome({ faultCode, faultMessage, offlineBriefing }) {
  const banner = `<div class="alert" role="alert"><strong>当前服务处于只读降级模式，已停止写入。</strong>
    <p>${h(faultCode)} · ${h(faultMessage)}</p></div>`;
  const history = offlineBriefing.status === 'ok'
    ? `<h2>历史离线摘要</h2><p class="notice">${h(offlineBriefing.notice)}</p>${views(offlineBriefing.briefing, false)}`
    : `<h2>离线摘要不可用</h2><p>${h(offlineBriefing.message)}（${h(offlineBriefing.reason)}）</p>`;
  return page('信箱故障', banner + history);
}

function askSummary(item, activationId) {
  const context = { task_id: item.task_id, ask_id: item.ask_id };
  return `<strong>${h(label(item.kind))} · ${h(label(item.status))}</strong>
    ${h(label(item.raised_by))} → ${h(label(item.assigned_to))}
    <p class="text">${h(item.body)}</p>
    ${item.resolution_note ? `<p class="text">处理记录　${h(item.resolution_note)}</p>` : ''}
    ${nav(...askActions(item).map(action => composeLink(action, context, undefined, activationId,
      action === 'answer_ask' ? '答复此提问' : label(action))))}
    ${technical(metadata(item, ['ask_id', 'source_event_id', 'resolved_event_id']))}`;
}

function technical(content) {
  return `<details><summary>技术信息与版本</summary>${content}</details>`;
}

function evidenceLinks(ids = [], ref) {
  return ids.map((id, index) => ref ? ref('/evidence/' + id, id)
    : link('/evidence/' + id, '证据 ' + (index + 1))).join(' ');
}

function observation(scope, item, target) {
  if (scope !== 'runtime_state' && !item?.observed_at) return '';
  const independence = item?.is_independent == null ? '' : item.is_independent ? '（独立复核）' : '（交付人自查）';
  return `<p>上次观测时间 ${h(item?.observed_at ?? '未知')} · 目标 ${h(item?.target_ref ?? target ?? '未知')}
    · 结果 ${h(label(item?.result ?? '未知'))}${independence}
    ${item?.observed_by ? ' · ' + h(label(item.observed_by)) : ''}
    ${scope === 'runtime_state' ? ' · <strong>当前未知</strong>' : ''}</p>`;
}

function eventSummary(event) {
  const { payload } = event;
  const keys = ['ask_id', 'assignee', 'assigned_to', 'work_rev', 'criteria_rev', 'review_rev',
    'delivery_event_id', 'verification_scope', 'result', 'observed_at', 'from_status'];
  const evidence = payload.evidence_id ? [payload.evidence_id] : payload.evidence_ids;
  return `<strong>${h(label(event.kind))}</strong> · ${h(label(event.actor))} · ${h(event.created_at)}
    <p class="text">${h(event.body)}</p>${evidenceLinks(evidence)}
    ${technical(metadata(event, ['commit_seq', 'event_id']) + metadata(payload, keys))}`;
}

function taskNavigation(task, blocking, activationId) {
  const { task_id } = task;
  const context = { task_id, ...taskVersions(task) };
  const ids = blocking.map(item => item.ask_id);
  const main = { comment: '回信', accept: '验收', return: '退回', mark_unverifiable: '无法核验', ask_question: '提问' };
  const actions = taskActions(task);
  const primary = Object.keys(main).filter(action => actions.includes(action))
    .map(action => composeLink(action, context, ids, activationId, main[action]));
  const other = actions.filter(action => !Object.hasOwn(main, action))
    .map(action => composeLink(action, context, ids, activationId));
  return nav(...primary) + `<details><summary>更多操作</summary>${nav(...other,
    composeLink('create_reminder', { task_id }, undefined, activationId), link('/tasks', '全部任务'))}</details>`;
}

export function renderTaskDetail(detail, activationId, { eventsLimit, eventsBefore } = {}) {
  const { task, current_delivery: delivery, latest_reverification: latest, blocking_asks: blocking,
    open_asks, resolved_asks, resolved_asks_has_more, events, next_events_before } = detail;
  const renderAsk = item => askSummary(item, activationId);
  const versions = metadata(task, ['task_id', 'work_rev', 'criteria_rev', 'review_rev', 'current_delivery_event_id'])
    + (delivery ? '<h3>交付时的版本</h3>' + metadata(delivery.payload, ['criteria_rev', 'work_rev', 'review_rev']) : '')
    + (latest ? '<h3>最新复核</h3>' + metadata(latest, ['event_id']) + metadata(latest.payload, ['delivery_event_id']) : '');
  const resolved = resolved_asks.length ? `<details><summary>已处理提问与阻断项</summary>
    ${resolved_asks_has_more ? '<p>仅列出最近 50 条，更早的处理记录可在事件历史中查阅。</p>' : ''}
    ${section('处理记录', resolved_asks, renderAsk)}</details>` : '';
  const path = '/tasks/' + task.task_id;
  const earlier = next_events_before && link(path + '?events_before=' + next_events_before
    + (eventsLimit ? '&events_limit=' + eventsLimit : ''), '更早记录');
  return page(task.title, `<p><strong>${h(label(task.status))}</strong> · 负责人 ${h(label(task.assignee))}
    · ${h(label(task.verification_scope))}</p>
    ${taskNavigation(task, blocking, activationId)}
    <h2>需求正文</h2><p class="text">${h(task.requirement)}</p>
    <h2>验收条件</h2><p class="text">${h(task.acceptance_criteria)}</p>
    <h2>当前交付包</h2>${delivery ? `<p>${h(label(delivery.actor))} 交付 · ${h(delivery.created_at)}
    · 目标 ${h(delivery.payload.target_ref ?? '未指定')}</p>
    <p class="text">${h(delivery.body)}</p>
    <p>${evidenceLinks(delivery.payload.evidence_ids) || '未附证据'}</p>` : '<p>暂无交付</p>'}
    <h2>最新复核观测</h2>
    ${observation(task.verification_scope, latest?.payload, delivery?.payload.target_ref) || '<p>暂无复核</p>'}
    ${latest ? `<p class="text">${h(latest.body)}</p>${evidenceLinks(latest.payload.evidence_ids)}` : ''}
    ${technical(versions)}
    ${section('未决阻断项', blocking, renderAsk)}
    ${section('未决普通提问', open_asks, renderAsk)}
    ${resolved}
    ${section('事件历史', events, eventSummary, nav(earlier, eventsBefore && link(path, '最新记录')))}`);
}

export function renderEvidencePreview(item) {
  const info = { ...item, truncated: item.truncated ? '是' : '否' };
  return page('证据预览', `<p class="alert" role="alert"><strong>${h(item.warning)}</strong></p>
    ${metadata(info, ['evidence_id', 'task_id', 'criteria_rev', 'criteria_ref', 'origin_path', 'observed_at',
      'observed_by', 'target_ref', 'verification_scope', 'content_sha256', 'truncated'])}
    <h2>证据原文</h2><pre>${h(item.content)}</pre>${nav(link('/tasks/' + item.task_id, '返回任务'))}`);
}

function targetLinks(item) {
  return nav(item.task_id && link('/tasks/' + item.task_id, '查看任务'),
    item.reminder_id && link('/reminders/' + item.reminder_id, '查看自留信'));
}

function nextPage(path, name, value, limit) {
  if (value == null) return '';
  const params = new URLSearchParams({ [name]: value });
  if (limit) params.set('limit', limit);
  return nav(link(path + '?' + params, '下一页'));
}

function staleList(path) {
  return `<p class="alert" role="alert">列表已更新（CURSOR_STALE），请${link(path, '从第一页重新浏览')}。</p>`;
}

export function renderTasksPage({ items, next_after, limit, stale }) {
  function summary(task) {
    return `${link('/tasks/' + task.task_id, task.title)} · ${h(label(task.status))} · ${blockingStatus(task)}
      <p>责任人 ${h(label(task.assignee))} · ${h(label(task.verification_scope))}
      <small>更新于 ${h(task.updated_at)}</small></p>`;
  }
  return page('全部任务', stale ? staleList('/tasks') : nav(composeLink('create_task'))
    + section('最近更新', items, summary) + nextPage('/tasks', 'after', next_after, limit));
}

export function renderReceiptsPage({ items, next_before, limit }) {
  return page('个人回执', section('小龙的提交记录', items, receiptSummary)
    + nextPage('/receipts', 'before', next_before, limit));
}

function reminderSummary(item, ref = link) {
  return `${ref('/reminders/' + item.reminder_id, item.title)} · ${h(label(item.status))}
    <small>${h(item.snoozed_until ?? item.updated_at)}</small>`;
}

export function renderRemindersPage({ items, next_after, limit, stale }) {
  return page('全部自留信', stale ? staleList('/reminders') : nav(composeLink('create_reminder'))
    + section('所有状态', items, reminderSummary) + nextPage('/reminders', 'after', next_after, limit));
}

export function renderReminderDetail(reminder, activationId) {
  const { reminder_id, revision } = reminder;
  const actions = reminderActions(reminder).map(action =>
    composeLink(action, { reminder_id, revision }, undefined, activationId));
  return page(reminder.title, `<p>${h(label(reminder.status))}</p>
    ${metadata(reminder, ['reminder_id', 'revision', 'snoozed_until', 'created_at', 'updated_at'])}
    <h2>自留信正文</h2><p class="text">${h(reminder.body)}</p>
    ${nav(...actions, reminder.task_id && link('/tasks/' + reminder.task_id, '关联任务'), link('/reminders', '全部自留信'))}`);
}

export function renderReceipt(receipt, result, flags = {}) {
  return page('写入回执', `${flags.alreadySubmitted ? '<p class="notice">此编号已提交，请核对原回执，避免重复操作。</p>' : ''}
    ${flags.dedup ? '<p class="notice">幂等重试提示，以下为原操作的回执。</p>' : ''}
    ${flags.lagging ? '<p class="notice">提交时离线摘要可能滞后，请以此回执为准。</p>' : ''}
    <h2>${h(label(receipt.action))}</h2><p>操作编号 <code>${h(receipt.op_id)}</code></p>
    ${metadata(receipt, ['action', 'epoch_gen', 'commit_seq', 'committed_at', 'actor', 'channel'])}
    <h2>提交时的结果</h2>${metadata(result, ['task_id', 'reminder_id', 'status', 'event_id', 'ask_id',
      'assignee', 'work_rev', 'criteria_rev', 'review_rev', 'current_delivery_event_id', 'revision', 'snoozed_until'])}
    ${targetLinks(result)}${nav(link('/receipts', '个人回执'))}`);
}

function receiptNotice(opId, title, message) {
  return page(title, `<p class="alert" role="alert">${h(message)}</p><p>操作编号 <code>${h(opId)}</code></p>
    ${nav(link('/receipts/' + opId, '再次查询此编号'), link('/receipts', '个人回执'))}`);
}

export function renderMissingReceipt(opId) {
  return receiptNotice(opId, '尚未确认', '当前代次尚无此编号的个人回执。请保留原编号，稍后再次查询。');
}

export function renderCrossEpochUnknown(opId) {
  return receiptNotice(opId, '跨代操作结果未知', '恢复后无法确认该历史操作的结果，禁止重放。请核对任务或自留信记录。');
}

export function renderInvalidEpoch(opId) {
  return receiptNotice(opId, '操作代次无效', '此编号的代次晚于当前数据库，请核对信箱和操作编号。');
}

function hidden(name, value) {
  return `<input type="hidden" name="${h(name)}" value="${h(value)}">`;
}

function input(name, value = '', optional = false, caption = label(name)) {
  const required = optional ? '' : ' required';
  let control;
  if (Object.hasOwn(CHOICES, name)) {
    const options = CHOICES[name].map(choice =>
      `<option value="${h(choice)}"${choice === value ? ' selected' : ''}>${h(label(choice))}</option>`);
    if (optional) options.unshift(`<option value=""${value === '' ? ' selected' : ''}>未指定</option>`);
    control = `<select name="${h(name)}"${required}>${options.join('')}</select>`;
  } else if (name === 'title') {
    control = `<input type="text" name="title" value="${h(value)}" maxlength="${TITLE_LIMIT}" required>`;
  } else if (name === 'snoozed_until') {
    control = `<input type="datetime-local" name="snoozed_until" value="${h(value)}" step="1" required>`;
  } else {
    // The HTML parser consumes one initial line feed in a textarea.
    const body = value.startsWith('\n') ? '\n' + value : value;
    control = `<textarea name="${h(name)}" rows="5" maxlength="${BODY_LIMIT}"${required}>${h(body)}</textarea>`;
  }
  return `<label>${h(caption)}${optional ? '（可选）' : ''}${control}</label>`;
}

function composeInputs(action, values) {
  if (action === 'create_task') {
    return `<p class="notice">默认仅讨论，正式执行需另行授权。</p>
      ${input('title', values.title)}${input('requirement', values.requirement, false, '正文（需求）')}
      <details><summary>高级选项（可选）</summary>
      ${input('assignee', values.assignee ?? DEFAULT_ASSIGNEE, false, '负责人')}
      ${input('verification_scope', values.verification_scope, true)}
      ${input('acceptance_criteria', values.acceptance_criteria, true, '正式验收条件')}</details>`;
  }
  const form = FORMS[action];
  const hint = action === 'comment' ? '<p>这封回信只作留言。答复提问或修改验收条件，请在任务详情选择对应操作。</p>' : '';
  return hint + form.inputs.map(name => input(name, values[name], form.optional?.includes(name))).join('');
}

export function renderCompose(model) {
  const { opId, epochGen, activationId, csrfToken, action, context, values, decision_ids, decisions_hash } = model;
  const identity = opId === 'new' ? '' : `<p>操作编号 <code>${h(opId)}</code></p>`;
  if (model.stale) {
    return page(label(action), `<p class="alert" role="alert">原表单已过期。请返回详情页核对当前状态，再重新发起操作。</p>
      ${identity}<h2>原操作上下文（只读）</h2>
      ${metadata({ epoch_gen: epochGen, activation_id: activationId, action, ...context, ...values, decisions_hash },
        ['epoch_gen', 'activation_id', 'action', ...Object.keys(context), ...Object.keys(values), 'decisions_hash'])}
      ${targetLinks(context)}`);
  }
  const prompts = new Map(model.blocking?.map(item => [item.ask_id, item.body]));
  const decisions = decision_ids.map((id, index) => {
    const name = 'decision:' + id;
    return `<fieldset><legend>阻断项 ${index + 1}</legend><p class="text">${h(prompts.get(id))}</p>
      ${input(name, values[name], false, '裁决理由')}</fieldset>`;
  });
  const fields = { op_id: opId, epoch_gen: epochGen, activation_id: activationId, action, csrf_token: csrfToken, ...context };
  const warning = model.refill ? `<p class="alert" role="alert">表单令牌已失效，服务可能已重启。
    尚未查到此编号的个人回执。已保留原编号和原版本，敏感行已脱敏。请仔细核对后再提交。</p>` : '';
  return page(label(action), `${warning}
    ${model.title ? `<p>${h(model.title)}</p>` : ''}
    ${model.askBody ? `<p class="text">${h(model.askBody)}</p>` : ''}
    <form method="POST" action="/operations/${h(opId)}">
    ${Object.entries(fields).map(([key, value]) => hidden(key, value)).join('')}
    ${composeInputs(action, values)}
    ${decisions.join('')}
    <details><summary>操作编号与技术信息</summary>${identity}
    ${metadata({ ...fields, decisions_hash }, ['epoch_gen', 'activation_id', ...Object.keys(context), 'decisions_hash'])}
    ${decision_ids.map((id, index) => `<p>阻断项 ${index + 1}　${h(id)}</p>`).join('')}</details>
    <button type="submit">确认${h(label(action))}</button></form>`);
}

export function renderConflict(op, code) {
  const message = code === 'OP_CONFLICT' ? '此编号已用于其他提交，请核对原回执。'
    : '状态、版本或待裁决项已变化。请查看最新详情，再决定是否重新发起操作。';
  return page('操作冲突', `<p class="alert" role="alert">${h(message)}（${h(code)}）</p>
    ${targetLinks(op)}${nav(link('/receipts/' + op.op_id, '核对回执 ' + op.op_id))}`);
}

export function renderEpochMismatch(opId) {
  return receiptNotice(opId, '恢复代次或激活身份不匹配', '表单与当前信箱不一致。此次提交已拒绝，请核对原信箱与回执。');
}

export function renderSecretRejected() {
  return page('敏感内容已拒收', '<p class="alert" role="alert">检测到高可信敏感信息。请移除密钥、口令等敏感内容，再重新提交。</p>');
}

const errors = {
  400: '请求字段或格式无效，请核对后重试。', 403: '此请求未通过来源或表单令牌校验。',
  404: '找不到请求的页面或记录。', 405: '此页面不支持该请求方法。', 408: '读取请求超时。',
  413: '请求体超过大小限制。', 415: '请使用原生表单提交。', 417: '不支持此请求预期。',
  503: '信箱服务暂不可用，已停止写入。请稍后核对原操作回执。',
};

export function renderError(status, hint) {
  const message = status === 403 && hint === 'cross_site_blocked'
    ? '为保护信箱内容，来自其他网站的链接只能直接打开首页。请点击顶部「首页」，进入「全部愿望」，选择对应任务后查看证据。也可核对本机信箱地址后，在新标签页的地址栏粘贴完整证据地址。'
    : errors[status] ?? '无法处理请求，请稍后核对原操作回执。';
  return page('请求失败 ' + status, `<p>${h(message)}</p>`);
}
