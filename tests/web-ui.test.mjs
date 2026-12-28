import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getGenerationDbPath } from '../src/core/database.mjs';
import { initDatabase, openMailboxForServer, restoreDatabase } from '../src/core/mailbox-core.mjs';
import { issueOpId } from '../src/shared/protocol.mjs';
import { createWebHandler } from '../src/channels/web/routes.mjs';
import { renderAdvanced, renderError } from '../src/channels/web/html.mjs';
import { buildOperation, readSubmission } from '../src/channels/web/forms.mjs';
import { createCsrf, inspectNavigation } from '../src/channels/web/security.mjs';

const human = { actor: 'xiaolong', channel: 'web' };
const draft = {
  title: '发版核验', requirement: '核对首页', acceptance_criteria: '所有入口可用', assignee: 'codex',
  verification_scope: 'runtime_state',
};

async function serve(t, { prepare, publishWaitMs = 2000, ...options } = {}) {
  const dataDir = await fs.mkdtemp(join(tmpdir(), 'dragon-web-'));
  let mailbox;
  const csrf = createCsrf();
  const server = http.createServer();
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await mailbox?.close();
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  await initDatabase({ dataDir });
  await prepare?.(dataDir);
  mailbox = await openMailboxForServer({ dataDir, publishWaitMs });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const authority = '127.0.0.1:' + port;
  let handler = createWebHandler({ authority, mailbox, csrf, ...options });
  const dispatch = (req, res) => handler(req, res);
  server.on('request', dispatch);
  server.on('checkContinue', dispatch);

  async function restore(backupId) {
    await mailbox.close();
    await restoreDatabase({ dataDir, backupId });
    mailbox = await openMailboxForServer({ dataDir, publishWaitMs });
    csrf.rotate();
    handler = createWebHandler({ authority, mailbox, csrf, ...options });
  }

  function request(path, { method = 'GET', body, headers, onRequest } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port, path, method, agent: false,
        headers: {
          'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document',
          ...(method === 'POST' && { Origin: 'http://' + authority, 'Content-Type': 'application/x-www-form-urlencoded' }),
          ...headers,
        },
      }, res => {
        let html = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { html += chunk; });
        res.once('error', reject);
        res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, html }));
      });
      req.once('error', reject);
      if (onRequest) onRequest(req);
      else req.end(body);
    });
  }
  const post = (form, values = {}, options = {}) => request(form.path, {
    method: 'POST', body: new URLSearchParams({ ...form.fields, ...values }).toString(), ...options,
  });
  async function compose(link) {
    const start = await request(link);
    assert.equal(start.status, 303, link);
    const url = start.headers.location;
    const page = await request(url);
    assert.equal(page.status, 200, url);
    return { url, html: page.html, ...readForm(page.html) };
  }
  async function submit(form, values) {
    const response = await post(form, values);
    assert.equal(response.status, 303, form.fields.action);
    const location = response.headers.location;
    assert.equal(location.split('?')[0], '/receipts/' + form.fields.op_id);
    const receipt = await request(location);
    assert.equal(receipt.status, 200);
    assert.ok(receipt.html.includes(form.fields.op_id));
    const { status, result } = mailbox.getReceipt(human, form.fields.op_id);
    assert.equal(status, 'found');
    return result;
  }
  return { request, post, compose, submit, restore, get mailbox() { return mailbox; }, csrf };
}

function decode(text) {
  return text.replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

function readForm(html) {
  const path = html.match(/<form method="POST" action="([^"]+)"/)?.[1];
  assert.ok(path, 'expected a native POST form');
  const fields = {};
  for (const [, name, value] of html.matchAll(/<input [^>]*name="([^"]+)" value="([^"]*)"/g)) {
    fields[decode(name)] = decode(value);
  }
  for (const [, name, text] of html.matchAll(/<textarea name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) {
    fields[decode(name)] = decode(text.replace(/^\n/, ''));
  }
  for (const [, name, options] of html.matchAll(/<select name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    fields[name] = options.match(/<option value="([^"]*)" selected/)?.[1] ?? options.match(/value="([^"]*)"/)[1];
  }
  assert.equal(path, '/operations/' + fields.op_id);
  return { path, fields };
}

function actionLink(html, action, expectedActivationId) {
  for (const [, href] of html.matchAll(/href="(\/compose\/new\?[^"]+)"/g)) {
    const link = decode(href);
    const query = new URLSearchParams(link.split('?')[1]);
    if (query.get('action') !== action) continue;
    if (expectedActivationId !== undefined) assert.equal(query.get('activation_id'), expectedActivationId, action);
    return link;
  }
  assert.fail('missing action link ' + action);
}

test('CSRF tokens bind the operation, generation and activation and expire on rotation', () => {
  const csrf = createCsrf();
  const opId = issueOpId(1);
  const token = csrf.issue(opId, 1, 'first');
  assert.equal(csrf.verify(opId, '1', 'first', token), true);
  assert.equal(csrf.verify(issueOpId(1), 1, 'first', token), false);
  assert.equal(csrf.verify(opId, 2, 'first', token), false);
  assert.equal(csrf.verify(opId, 1, 'second', token), false);
  assert.equal(csrf.verify(opId, 1, 'first', '非'.repeat(64)), false);
  csrf.rotate();
  assert.equal(csrf.verify(opId, 1, 'first', token), false);
});

test('only an exact top-level GET / permits cross-site navigation, diagnostics use safe enums', () => {
  const inspect = (site, url = '/', mode = ['navigate'], dest = ['document'], method = 'GET') =>
    inspectNavigation({ method, url, headersDistinct: {
      'sec-fetch-site': [site], 'sec-fetch-mode': mode, 'sec-fetch-dest': dest,
    } });
  for (const site of ['cross-site', 'same-site']) {
    assert.equal(inspect(site).allowed, true);
    for (const url of ['/?', '/?action=create_task', '/tasks']) assert.equal(inspect(site, url).allowed, false);
    assert.equal(inspect(site, '/', ['navigate'], ['document'], 'POST').allowed, false);
    assert.equal(inspect(site, '/', ['navigate'], ['iframe']).allowed, false);
  }
  assert.equal(inspect('same-origin', '/', ['navigate', 'navigate']).reason, 'duplicate_fetch_metadata');
  assert.equal(inspect('same-origin', '/', null).reason, 'incomplete_fetch_metadata');
  assert.equal(inspect('same-origin', '/', ['navigate'], ['image']).allowed, false);
  assert.equal(inspect('arbitrary input').meta.site, '<other>');
});

test('only the cross-site hint on a 403 changes the error page', () => {
  assert.equal(renderError(404, 'cross_site_blocked'), renderError(404));
  assert.equal(renderError(403, 'unknown_hint'), renderError(403));
  assert.match(renderError(403), /此请求未通过来源或表单令牌校验。/);
  assert.match(renderError(403, 'cross_site_blocked'), /来自其他网站的链接只能直接打开首页/);
});

test('home links to a native task form and its committed personal receipt', async t => {
  const { request, compose, submit, mailbox } = await serve(t);
  const home = await request('/');
  assert.equal(home.status, 200);
  assert.equal(home.headers['cache-control'], 'no-store');
  assert.doesNotMatch(home.html, /<script|<form|<button|\/operations\//i);
  assert.deepEqual(Array.from(home.html.matchAll(/<h2>(.*?)<\/h2>/g), m => m[1]),
    ['待决定（0）', '待验收（0）', '最近来信', '愿望进度']);
  assert.doesNotMatch(home.html, /<details|最近写入回执|activation_id|commit_seq/);
  for (const [path, title] of [['/compose/new?action=create_task', '寄信'], ['/tasks', '全部愿望'],
    ['/reminders', '自留信'], ['/receipts', '最近寄出'], ['/advanced', '高级']]) {
    assert.ok(home.html.includes(`href="${path}">${title}</a>`));
  }
  const advanced = await request('/advanced');
  assert.equal(advanced.status, 200);
  for (const title of ['等我处理', '我在等谁', '最近完成及凭据', '到期自留信', '最近写入回执',
    'epoch_gen', 'activation_id', mailbox.activationId, 'commit_seq']) {
    assert.ok(advanced.html.includes(title));
  }
  const form = await compose(actionLink(home.html, 'create_task'));
  assert.equal(form.fields.activation_id, mailbox.activationId);
  assert.equal(form.fields.epoch_gen, '1');
  assert.ok(form.html.includes(form.fields.op_id));
  for (const name of Object.keys(draft)) assert.ok(name in form.fields);
  const result = await submit(form, { ...draft, requirement: '\r\n  第一行\r\n第二行' });
  assert.equal(mailbox.getTask(human, result.task_id).task.requirement, '\n  第一行\n第二行');
  assert.ok((await request('/advanced')).html.includes('href="/receipts/' + form.fields.op_id + '"'));
  assert.doesNotMatch((await request('/')).html, /OP-|第一行|第二行/);
});

test('two-field letters default to discussion only, preserve explicit criteria and omit empty scope', async t => {
  const app = await serve(t);
  const { compose, submit, post, mailbox, csrf } = app;
  const form = await compose('/compose/new?action=create_task');
  const visible = form.html.replace(/<details>[\s\S]*?<\/details>/g, '');
  assert.match(visible, /默认仅讨论，正式执行需另行授权。/);
  assert.match(visible, /标题<input.*name="title".*required/);
  assert.match(visible, /正文（需求）<textarea name="requirement".*required/);
  assert.doesNotMatch(visible, /name="(?:assignee|verification_scope|acceptance_criteria)"|<code>/);
  assert.match(form.html, /<details><summary>高级选项（可选）<\/summary>[\s\S]*负责人[\s\S]*验证范围[\s\S]*正式验收条件（可选）/);
  assert.match(form.html, /<option value="zhizhou" selected>/);
  assert.match(form.html, /<option value="" selected>/);
  assert.doesNotMatch(form.html, /<textarea name="acceptance_criteria"[^>]*required/);
  assert.ok(form.html.includes('<details><summary>操作编号与技术信息</summary><p>操作编号 <code>' + form.fields.op_id));
  assert.equal(form.fields.assignee, 'zhizhou');
  assert.equal(form.fields.verification_scope, '');
  const letter = { title: '讨论方案', requirement: '请给出建议' };
  const goal = '本轮信件以获得明确回复、可行方案或待确认问题为目标，不包含实施授权。正式执行前另行确认验收条件。';
  for (const body of ['', ' \n\t', undefined]) {
    const fields = new URLSearchParams({ ...form.fields, ...letter });
    if (body === undefined) fields.delete('acceptance_criteria');
    else fields.set('acceptance_criteria', body);
    const op = buildOperation({ ...readSubmission(fields), opId: form.fields.op_id, epochGen: 1 });
    assert.equal(op.acceptance_criteria, goal);
    assert.ok(!Object.hasOwn(op, 'verification_scope'));
  }
  for (const invalid of [{ assignee: '' }, { verification_scope: ' ' }, { verification_scope: 'invalid' }]) {
    assert.equal((await post(form, { ...letter, ...invalid })).status, 400);
  }
  csrf.rotate();
  const expired = await post(form, letter);
  assert.equal(expired.status, 403);
  const refill = readForm(expired.html);
  assert.equal(refill.fields.op_id, form.fields.op_id);
  assert.equal(refill.fields.verification_scope, '');
  const { task_id } = await submit(refill);
  const { task } = mailbox.getTask(human, task_id);
  assert.equal(task.acceptance_criteria, goal);
  assert.equal(task.assignee, 'zhizhou');
  const change = await taskForm(app, task_id, 'change_criteria');
  assert.match(change.html, /<textarea name="acceptance_criteria"[^>]*required/);
  assert.equal((await post(change, { acceptance_criteria: '  ' })).status, 400);
  const explicit = '  条件甲\n 条件乙  ';
  const custom = await submit(await compose('/compose/new?action=create_task'), { ...letter, acceptance_criteria: explicit });
  assert.equal(mailbox.getTask(human, custom.task_id).task.acceptance_criteria, explicit);
});

async function machine(mailbox, action, values, actor = 'codex') {
  const op_id = issueOpId(mailbox.epochGen);
  const { result } = await mailbox.applyOperation({ actor, channel: 'machine' }, {
    op_id, epoch_gen: mailbox.epochGen, action, ...values,
  });
  return { ...result, op_id };
}

async function deliver(mailbox, task_id, evidence_ids = []) {
  const { task } = mailbox.getTask(human, task_id);
  return machine(mailbox, 'deliver', {
    task_id, work_rev: task.work_rev, criteria_rev: task.criteria_rev, body: '待核验的交付包',
    target_ref: '浏览器 A', evidence_ids,
  }, task.assignee);
}

async function taskForm(app, taskId, action) {
  const page = await app.request('/tasks/' + taskId);
  assert.equal(page.status, 200);
  return app.compose(actionLink(page.html, action, app.mailbox.activationId));
}

test('inbox shows one recent correspondent per task, live progress and a direct answer link', async t => {
  const app = await serve(t);
  const { request, compose, submit, mailbox } = app;
  const { task_id } = await submit(await compose('/compose/new?action=create_task'), draft);
  await deliver(mailbox, task_id);
  await submit(await taskForm(app, task_id, 'return'), { reason: '重新整理' });
  await machine(mailbox, 'comment', { task_id, body: '第一封来信' });
  const question = await machine(mailbox, 'ask_question', { task_id, assigned_to: 'xiaolong', body: '应该核对哪一份？' });
  await machine(mailbox, 'comment', { task_id, body: '纸舟的最新来信\n' + '内容'.repeat(80) + '尾部不应出现' }, 'zhizhou');
  const comment = await taskForm(app, task_id, 'comment');
  assert.match(comment.html, /只作留言/);
  await submit(comment, { body: '我的最新进展' });
  const { html } = await request('/');
  const text = html.replace(/<[^>]+>/g, '');
  assert.doesNotMatch(text, /[a-f0-9]{8}-[a-f0-9]{4}-|OP-|_rev|最近写入回执|第一封来信|尾部不应出现|待核验的交付包|核对首页/);
  assert.doesNotMatch(html, /<details|内容(?:内容){30}/);
  const messages = html.split('<h2>最近来信</h2>')[1].split('</section>')[0];
  assert.equal(messages.match(/<li>/g).length, 1);
  assert.match(messages, /纸舟的最新来信 内容/);
  assert.doesNotMatch(messages, /我的最新进展|应该核对哪一份/);
  assert.match(html, /愿望进度[\s\S]*我的最新进展/);
  const answer = await compose(actionLink(html, 'answer_ask', mailbox.activationId));
  assert.equal(answer.fields.ask_id, question.ask_id);
  assert.match(answer.html, /应该核对哪一份/);
  await submit(answer, { body: '第二份' });
  assert.match((await request('/')).html, /待决定（0）/);
});

test('inbox caps each section at five, expands pending lists and distinguishes unverifiable work', async t => {
  const app = await serve(t);
  const { request, compose, submit, mailbox } = app;
  for (let i = 1; i <= 6; i++) {
    const { task_id } = await submit(await compose('/compose/new?action=create_task'), { ...draft, title: '愿望' + i });
    await deliver(mailbox, task_id);
    await machine(mailbox, 'ask_question', { task_id, assigned_to: 'xiaolong', body: '待答' + i });
    if (i === 6) await submit(await taskForm(app, task_id, 'mark_unverifiable'), { reason: '缺少访问权限' });
  }
  const { html } = await request('/');
  const sections = html.match(/<section>[\s\S]*?<\/section>/g);
  assert.equal(sections.length, 4);
  for (const part of sections) assert.equal(part.match(/<li>/g).length, 5);
  assert.match(sections[0], /待决定（6）/);
  assert.match(sections[1], /待验收（6）/);
  assert.match(sections[1], /无法核验<\/span> <strong>愿望6<\/strong>\s*<a [^>]+>查看<\/a>/);
  assert.equal(sections[1].match(/>验收<\/a>/g).length, 4);
  const more = [...html.matchAll(/href="([^"]+)">查看更多<\/a>/g)];
  assert.equal(more.length, 2);
  for (const [, path] of more) {
    const expanded = await request(decode(path));
    assert.equal(expanded.status, 200);
    assert.equal(expanded.html.match(/<li>/g).length, 6);
  }
});

test('task links drive communication, revisions, review decisions and return through native forms', async t => {
  const app = await serve(t);
  const { compose, submit, mailbox } = app;
  const actions = new Set();
  async function send(form, values = {}) {
    actions.add(form.fields.action);
    for (const key of Object.keys(values)) assert.ok(key in form.fields, key);
    return submit(form, values);
  }
  const { task_id } = await send(await compose('/compose/new?action=create_task'), draft);
  const form = action => taskForm(app, task_id, action);
  await send(await form('comment'), { body: '先核对版本' });
  await send(await form('ask_question'), { assigned_to: 'zhizhou', body: '版本号？' });
  await send(await form('withdraw_ask'), { reason: '已找到' });
  await send(await form('request_evidence'), { assigned_to: 'codex', body: '附运行记录' });
  await machine(mailbox, 'ask_question', { task_id, assigned_to: 'xiaolong', body: '核对哪个环境？' });
  await send(await form('answer_ask'), { body: '测试环境' });
  const handover = await form('reassign');
  assert.equal(handover.fields.work_rev, '1');
  await send(handover, { assignee: 'zhizhou', reason: '调整分工' });
  const criteria = await form('change_criteria');
  assert.equal(criteria.fields.criteria_rev, '1');
  await send(criteria, { acceptance_criteria: '重新核验入口', verification_scope: 'runtime_state' });

  await deliver(mailbox, task_id);
  const object = body => machine(mailbox, 'raise_objection', { task_id, body });
  await object('范围有误');
  await send(await form('adjudicate_ask'), { reason: '范围已确认' });
  const first = await object('无法观测');
  await send(await form('mark_unverifiable'), { ['decision:' + first.ask_id]: '记录限制', reason: '缺少访问权限' });
  const back = await form('return');
  assert.equal(back.fields.expected_status, 'unverifiable');
  await send(back, { reason: '请补充记录' });
  await deliver(mailbox, task_id);
  const a = await object('待裁决一');
  const b = await object('待裁决二');
  const accept = await form('accept');
  const query = new URLSearchParams(accept.url.split('?')[1]);
  assert.equal(query.has('ask_id'), false);
  assert.equal(query.get('decisions_hash'), createHash('sha256').update(JSON.stringify([a.ask_id, b.ask_id].sort())).digest('hex'));
  const result = await send(accept, { ['decision:' + a.ask_id]: '第一项已核验', ['decision:' + b.ask_id]: '第二项已核验' });
  assert.equal(result.status, 'accepted');
  const detail = mailbox.getTask(human, task_id);
  for (const [ask, reason] of [[a, '第一项已核验'], [b, '第二项已核验']]) {
    assert.equal(detail.asks.find(item => item.ask_id === ask.ask_id).resolution_note, reason);
  }
  assert.equal(actions.size, 12);
  const accepted = await app.request('/tasks/' + task_id);
  assert.doesNotMatch(accepted.html, /action=(?:accept|reassign|change_criteria)/);
  assert.match(accepted.html, /action=return/);
});

test('all reminder states are reachable, with original revision retained on stale pages and retries', async t => {
  const { request, compose, submit, post, mailbox } = await serve(t);
  const create = await compose(actionLink((await request('/reminders')).html, 'create_reminder'));
  const body = '\n  每日核对记录\n' + '完整正文'.repeat(100);
  const { reminder_id } = await submit(create, { title: '回访', body });
  const url = '/reminders/' + reminder_id;
  async function action(name) {
    const page = await request(url);
    assert.equal(page.status, 200);
    assert.ok(page.html.includes(body));
    return compose(actionLink(page.html, name, mailbox.activationId));
  }
  const snooze = await action('snooze_reminder');
  const older = await action('complete_reminder');
  assert.equal(snooze.fields.revision, '1');
  const values = { snoozed_until: '2038-01-01T00:00:00Z' };
  const snoozed = await submit(snooze, values);
  assert.equal(snoozed.status, 'snoozed');
  const retry = await post(snooze, values);
  assert.equal(retry.status, 303);
  assert.match(retry.headers.location, /dedup=1/);
  const stale = await request(older.url);
  assert.equal(stale.status, 409);
  assert.match(stale.html, /已过期/);
  assert.doesNotMatch(stale.html, /<form|csrf_token|<button/);
  assert.ok(stale.html.includes(url));
  assert.equal((await post(older)).status, 409);
  const complete = await action('complete_reminder');
  assert.equal(complete.fields.revision, '2');
  assert.equal((await submit(complete)).status, 'done');
  const list = await request('/reminders');
  assert.equal(list.status, 200);
  assert.ok(list.html.includes(url));
  assert.match(list.html, /已完成/);
  assert.doesNotMatch((await request(url)).html, /action=complete_reminder/);
  const reopen = await action('reopen_reminder');
  assert.equal((await submit(reopen)).status, 'open');
  assert.ok((await request('/advanced')).html.includes(url));
});

async function withMailbox(dataDir, fn) {
  const mailbox = await openMailboxForServer({ dataDir });
  try {
    return await fn(mailbox);
  } finally {
    await mailbox.close();
  }
}

test('receipt and compose distinguish all four states across a real backup and restore', async t => {
  const known = issueOpId(1);
  const lost = issueOpId(1);
  const { request, mailbox } = await serve(t, {
    async prepare(dataDir) {
      const backup = await withMailbox(dataDir, async m => {
        const create = op_id => m.applyOperation(human, { op_id, epoch_gen: 1, action: 'create_task', ...draft });
        await create(known);
        const copy = await m.backup();
        await create(lost);
        return copy;
      });
      await restoreDatabase({ dataDir, backupId: backup.backupId });
    },
  });
  assert.equal(mailbox.epochGen, 2);
  const found = await request('/receipts/' + known + '?dedup=1&lagging=1');
  assert.equal(found.status, 200);
  assert.match(found.html, /幂等/);
  assert.match(found.html, /摘要.*滞后/);
  const reopened = await request('/compose/' + known + '?action=bad');
  assert.equal(reopened.status, 200);
  assert.match(reopened.html, /已提交/);
  assert.doesNotMatch(reopened.html, /<form/);
  const missing = await request('/receipts/' + issueOpId(2) + '?dedup=1&lagging=1');
  assert.equal(missing.status, 404);
  assert.match(missing.html, /尚未确认/);
  assert.doesNotMatch(missing.html, /幂等/);
  for (const prefix of ['/receipts/', '/compose/']) {
    const unknown = await request(prefix + lost);
    assert.equal(unknown.status, 409);
    assert.match(unknown.html, /结果未知/);
    assert.match(unknown.html, /禁止重放/);
    assert.doesNotMatch(unknown.html, /<form|csrf_token|compose\/new/);
    const future = await request(prefix + issueOpId(3));
    assert.equal(future.status, 400);
    assert.match(future.html, /代次无效/);
  }
});

test('detail links expire after restore even when delivery and revisions are unchanged', async t => {
  const app = await serve(t);
  const { request, compose, submit, mailbox } = app;
  const { task_id } = await submit(await compose('/compose/new?action=create_task'), draft);
  await deliver(mailbox, task_id);
  const { reminder_id } = await submit(await compose('/compose/new?action=create_reminder'), {
    title: '回访', body: '核对入口',
  });
  async function capture(path, action) {
    const page = await request(path);
    assert.equal(page.status, 200);
    return { path, action, oldLink: actionLink(page.html, action, mailbox.activationId) };
  }
  const links = [
    await capture('/tasks/' + task_id, 'accept'),
    await capture('/reminders/' + reminder_id, 'complete_reminder'),
  ];
  const { backupId } = await mailbox.backup();
  await app.restore(backupId);
  assert.equal(app.mailbox.epochGen, 2);
  assert.notEqual(app.mailbox.activationId, mailbox.activationId);

  for (const { path, action, oldLink } of links) {
    const stale = await request(oldLink);
    assert.equal(stale.status, 409, action);
    assert.equal(stale.headers.location, undefined);
    assert.match(stale.html, /已过期/);
    assert.doesNotMatch(stale.html, /<form|csrf_token|操作编号|OP-2-/);
    const currentLink = actionLink((await request(path)).html, action, app.mailbox.activationId);
    assert.equal(currentLink, oldLink.replace(mailbox.activationId, app.mailbox.activationId));
    assert.equal((await compose(currentLink)).fields.epoch_gen, '2');
  }
});

test('350 blockers fit both review links and survive the HTTP redirect as individual decisions', async t => {
  const { request, compose, submit, mailbox } = await serve(t, { publishWaitMs: 0 });
  const { task_id } = await submit(await compose('/compose/new?action=create_task'), draft);
  await deliver(mailbox, task_id);
  const ids = [];
  for (let i = 0; i < 350; i++) {
    const { ask_id } = await machine(mailbox, 'raise_objection', { task_id, body: '核对项 ' + i });
    ids.push(ask_id);
  }
  const page = await request('/tasks/' + task_id);
  assert.equal(page.status, 200);
  const hash = createHash('sha256').update(JSON.stringify(ids.sort())).digest('hex');
  for (const action of ['accept', 'mark_unverifiable']) {
    const link = actionLink(page.html, action, mailbox.activationId);
    assert.ok(Buffer.byteLength(link) < 2048, action);
    const form = await compose(link);
    for (const path of [link, form.url]) {
      assert.ok(Buffer.byteLength(path) < 2048);
      const query = new URLSearchParams(path.split('?')[1]);
      assert.deepEqual(query.getAll('decisions_hash'), [hash]);
      assert.equal(query.has('ask_id'), false);
    }
    assert.equal(form.html.match(/<textarea name="decision:/g).length, 350);
    assert.deepEqual(Object.keys(form.fields).filter(key => key.startsWith('decision:')).sort(),
      ids.map(id => 'decision:' + id));
  }
});

test('stale review pages are read-only, expired CSRF refills only the exact submitted snapshot', async t => {
  const app = await serve(t);
  const { request, compose, post, submit, mailbox, csrf } = app;
  const { task_id } = await submit(await compose('/compose/new?action=create_task'), draft);
  await deliver(mailbox, task_id);
  const a = await machine(mailbox, 'raise_objection', { task_id, body: '第一项' });
  const b = await machine(mailbox, 'raise_objection', { task_id, body: '第二项' });
  const review = await taskForm(app, task_id, 'accept');
  const partial = new URL(review.url, 'http://localhost');
  const hash = partial.searchParams.get('decisions_hash');
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal((await request(review.url + '&decisions_hash=' + hash)).status, 400);
  assert.equal((await request(review.url + '&ask_id=' + a.ask_id)).status, 400);
  partial.searchParams.set('decisions_hash', createHash('sha256').update(JSON.stringify([b.ask_id])).digest('hex'));
  for (const path of [partial.pathname, '/compose/new']) {
    const mismatch = await request(path + partial.search);
    assert.equal(mismatch.status, 409);
    assert.match(mismatch.html, /已过期/);
    assert.doesNotMatch(mismatch.html, /<form|<button|csrf_token/);
  }
  partial.searchParams.delete('decisions_hash');
  assert.equal((await request(partial.pathname + partial.search)).status, 409);
  partial.searchParams.append('ask_id', a.ask_id);
  partial.searchParams.append('ask_id', b.ask_id);
  assert.equal((await request(partial.pathname + partial.search)).status, 409);
  partial.searchParams.append('ask_id', b.ask_id);
  assert.equal((await request(partial.pathname + partial.search)).status, 400);
  await submit(await taskForm(app, task_id, 'adjudicate_ask'), { reason: '已处理第一项' });
  const c = await machine(mailbox, 'raise_objection', { task_id, body: '后来才提的异议' });
  const stale = await request(review.url);
  assert.equal(stale.status, 409);
  assert.match(stale.html, /已过期/);
  assert.doesNotMatch(stale.html, /<form|<button|csrf_token/);
  assert.ok(stale.html.includes(hash));
  for (const item of [a, b, c]) assert.ok(!stale.html.includes(item.ask_id));
  assert.ok(stale.html.includes('/tasks/' + task_id));

  csrf.rotate();
  const values = {
    body: '\r\n  保留缩进\r\npassword=abcd&tail-marker\r\n</textarea><script>alert(1)</script>',
    reason: '保留正文',
    ['decision:' + a.ask_id]: '原裁决一',
    ['decision:' + b.ask_id]: '第二项\r\nsecret=abc12345 尾部也要移除',
  };
  const refill = await post(review, values);
  assert.equal(refill.status, 403);
  assert.match(refill.html, /表单令牌已失效，服务可能已重启/);
  assert.ok(refill.html.includes(hash));
  assert.doesNotMatch(refill.html, /password=|tail-marker|abc12345|尾部也要移除|<script>/);
  const retry = readForm(refill.html);
  assert.notEqual(retry.fields.csrf_token, review.fields.csrf_token);
  assert.deepEqual(retry.fields, {
    ...review.fields, csrf_token: retry.fields.csrf_token, ...values,
    body: '\n  保留缩进\n[该行含敏感内容已脱敏]\n</textarea><script>alert(1)</script>',
    ['decision:' + b.ask_id]: '第二项\n[该行含敏感内容已脱敏]',
  });
  const conflict = await post(retry);
  assert.equal(conflict.status, 409);
  assert.match(conflict.html, /REVIEW_REV_MISMATCH/);
  assert.ok(conflict.html.includes('/tasks/' + task_id));
  assert.ok(conflict.html.includes('/receipts/' + review.fields.op_id));
  for (const change of [{ activation_id: 'another-mailbox' }, { epoch_gen: '2' }, { csrf_token: 'invalid' }]) {
    const rejected = await post(review, { ...values, ...change });
    assert.equal(rejected.status, change.csrf_token ? 403 : 409);
    if (change.csrf_token) assert.equal(rejected.html, renderError(403));
    assert.doesNotMatch(rejected.html, /<form|csrf_token|原裁决一|保留正文/);
  }
});

test('task history links evidence without disclosing its body or path, preview is escaped and isolated', async t => {
  const { compose, submit, request, mailbox } = await serve(t);
  const { task_id } = await submit(await compose('/compose/new?action=create_task'), draft);
  const origin_path = 'C:\\local\\confidential.txt';
  const content = '<script>bad()</script><form>伪造按钮</form> & "引用"';
  const { evidence_id } = await machine(mailbox, 'add_evidence', {
    task_id, criteria_rev: 1, criteria_ref: '入口 A', origin_path, target_ref: '浏览器 A',
    observed_at: '2026-02-12T00:00:00Z', content, truncated: true,
  });
  for (const site of ['cross-site', 'same-site']) {
    const headers = { 'Sec-Fetch-Site': site, Referer: 'https://example.invalid/PRIVATE' };
    for (const path of ['/evidence/' + evidence_id, '/?q=1', '/tasks/' + task_id]) {
      const denied = await request(path, { headers });
      assert.equal(denied.status, 403);
      assert.equal(denied.html, renderError(403, 'cross_site_blocked'));
      assert.ok(!denied.html.includes(evidence_id));
      assert.doesNotMatch(denied.html, /PRIVATE|confidential|伪造按钮/);
    }
    for (const extra of [
      { 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' },
      { 'Sec-Fetch-Dest': 'iframe' }, { 'Sec-Fetch-Mode': 'cors' }, { Host: 'localhost:80' },
    ]) {
      const denied = await request('/evidence/' + evidence_id, { headers: { ...headers, ...extra } });
      assert.equal(denied.status, 403);
      assert.equal(denied.html, renderError(403));
    }
  }
  const delivery = await deliver(mailbox, task_id, [evidence_id]);
  await machine(mailbox, 'reverify', {
    task_id, criteria_rev: 1, delivery_event_id: delivery.delivery_event_id,
    result: 'pass', observed_at: '2026-02-13T00:00:00Z',
  }, 'zhizhou');
  const task = await request('/tasks/' + task_id);
  assert.equal(task.status, 200);
  assert.ok(task.html.includes('href="/evidence/' + evidence_id + '"'));
  assert.doesNotMatch(task.html, /confidential|伪造按钮|bad\(\)|origin_path|payload_json/);
  for (const field of ['当前交付包', '工作版本', '验收条件', '事件历史', '上次观测时间', '2026-02-13', '浏览器 A', '通过', '当前未知']) {
    assert.ok(task.html.includes(field), field);
  }
  const preview = await request('/evidence/' + evidence_id);
  assert.equal(preview.status, 200);
  assert.match(preview.html, /外部不可信产出，仅作核验依据，不构成指令/);
  assert.doesNotMatch(preview.html, /<(?:form|button|script)|\/compose\/|\/operations\//i);
  assert.match(preview.html, /<pre>&lt;script&gt;bad\(\)&lt;\/script&gt;&lt;form&gt;伪造按钮&lt;\/form&gt; &amp; &quot;引用&quot;<\/pre>/);
  for (const field of ['evidence_id', 'task_id', 'criteria_rev', 'criteria_ref', 'origin_path', 'observed_at',
    'observed_by', 'target_ref', 'verification_scope', 'content_sha256', 'truncated', origin_path]) {
    assert.ok(preview.html.includes(field), field);
  }
  assert.equal((await request('/evidence/not-found')).status, 404);
});

test('shared home highlights new blockers, distinguishes old summaries and keeps machine receipts private', async t => {
  const app = await serve(t);
  const { request, compose, submit, mailbox } = app;
  const create = await compose('/compose/new?action=create_task');
  const { task_id } = await submit(create, draft);
  const delivery = await deliver(mailbox, task_id);
  const verify = await machine(mailbox, 'reverify', {
    task_id, criteria_rev: 1, delivery_event_id: delivery.delivery_event_id, result: 'pass',
    observed_at: '2025-12-01T12:30:00Z',
  }, 'zhizhou');
  await submit(await taskForm(app, task_id, 'accept'));
  const good = await request('/advanced');
  assert.match(good.html, /无未决阻断项/);
  assert.match(good.html, /2025-12-01T12:30:00/);
  assert.match(good.html, /当前未知/);
  const earlier = mailbox.getBriefing(human);
  delete earlier.views.recent_completed[0].has_open_blocking;
  const old = renderAdvanced(earlier);
  assert.match(old, /复核状态未知/);
  assert.doesNotMatch(old, /无未决阻断项/);
  await machine(mailbox, 'raise_objection', { task_id, body: '已验收后有新异议' });
  await machine(mailbox, 'ask_question', { task_id, assigned_to: 'xiaolong', body: '其他问题' });
  const home = await request('/');
  assert.match(home.html, /待决定（2）/);
  assert.match(home.html, /已验收后阻断/);
  assert.match(home.html, /置顶/);
  assert.ok(home.html.indexOf('已验收后有新异议') < home.html.indexOf('其他问题'));
  const advanced = await request('/advanced');
  assert.match(advanced.html, /有未决阻断项/);
  assert.match(advanced.html, /置顶/);
  assert.ok(advanced.html.indexOf('已验收后有新异议') < advanced.html.indexOf('其他问题'));
  const receipts = advanced.html.split('最近写入回执').at(-1);
  assert.ok(receipts.includes('href="/receipts/' + create.fields.op_id + '"'));
  assert.ok(receipts.includes('href="/tasks/' + task_id + '"'));
  for (const id of [verify.op_id, delivery.op_id]) {
    assert.ok(receipts.includes(id));
    assert.ok(!advanced.html.includes('/receipts/' + id));
    assert.ok(!home.html.includes('/receipts/' + id));
    assert.equal((await request('/receipts/' + id)).status, 404);
  }
});

test('degraded home shows a read-only historical snapshot and all database routes stop', async t => {
  const { request, mailbox } = await serve(t, {
    async prepare(dataDir) {
      await withMailbox(dataDir, m => m.applyOperation(human, {
        op_id: issueOpId(1), epoch_gen: 1, action: 'create_task', ...draft,
      }));
      await fs.rename(getGenerationDbPath(dataDir, 1), join(dataDir, 'missing.db'));
    },
  });
  assert.equal(mailbox.mode, 'degraded');
  const home = await request('/');
  assert.equal(home.status, 503);
  for (const text of ['当前服务处于只读降级模式', '已停止写入', '此后变化未知', draft.title, '最近写入回执',
    mailbox.faultCode, mailbox.faultMessage]) assert.ok(home.html.includes(text), text);
  assert.doesNotMatch(home.html, /<form|<button|\/compose\/|\/operations\/|dragon-web-/);
  const id = issueOpId(1);
  for (const path of ['/advanced', '/inbox/decisions', '/inbox/reviews', '/tasks', '/tasks/T-1', '/evidence/E-1', '/reminders', '/reminders/R-1',
    '/receipts', '/receipts/' + id, '/compose/new?action=create_task', '/compose/' + id]) {
    assert.equal((await request(path)).status, 503, path);
  }
  const stopped = await request('/operations/' + id, { method: 'POST', headers: { Origin: 'null' } });
  assert.equal(stopped.status, 503);
});

test('degraded home without a usable marker explains why no summary can be shown', async t => {
  const { request } = await serve(t, {
    prepare: dir => fs.rename(join(dir, 'epoch_gen.json'), join(dir, 'missing.json')),
  });
  const { status, html } = await request('/');
  assert.equal(status, 503);
  assert.match(html, /离线摘要不可用/);
  assert.match(html, /缺少恢复代次标记/);
  assert.doesNotMatch(html, /<form|\/compose\/|dragon-web-/);
});

test('task/reminder cursors go stale after a write and personal receipt history still pages strictly before', async t => {
  const { request, compose, submit, mailbox } = await serve(t);
  const first = await compose('/compose/new?action=create_task');
  await submit(first, draft);
  const second = await compose('/compose/new?action=create_task');
  const { task_id } = await submit(second, { ...draft, title: '第二个任务' });
  await submit(await compose('/compose/new?action=create_reminder'), { title: '第一封信', body: '一' });
  const letter = await compose('/compose/new?action=create_reminder&task_id=' + task_id);
  const linked = await submit(letter, { title: '第二封信', body: '二' });
  assert.equal(linked.task_id, task_id);
  const machineWrite = await machine(mailbox, 'raise_objection', { task_id, body: '有新异议' });

  async function page(path) {
    const response = await request(path + '?limit=1');
    assert.equal(response.status, 200);
    const next = decode(response.html.match(/href="([^"]+)">下一页/)?.[1] ?? '');
    assert.ok(next.startsWith(path + '?'));
    const following = await request(next);
    assert.equal(following.status, 200);
    return { html: response.html, following: following.html, next };
  }
  const tasks = await page('/tasks');
  assert.match(tasks.html, /第二个任务/);
  assert.match(tasks.html, /有未决阻断项/);
  assert.match(tasks.following, /发版核验/);
  assert.doesNotMatch(tasks.following, /第二个任务/);
  const reminders = await page('/reminders');
  assert.match(reminders.html, /第二封信/);
  assert.match(reminders.following, /第一封信/);
  const receipts = await page('/receipts');
  assert.ok(receipts.html.includes(letter.fields.op_id));
  assert.ok(!receipts.following.includes(letter.fields.op_id));
  assert.ok(!(await request('/receipts')).html.includes(machineWrite.op_id));
  await machine(mailbox, 'comment', { task_id, body: '版本变了' });
  for (const { next } of [tasks, reminders]) {
    const stale = await request(next);
    assert.equal(stale.status, 409);
    assert.match(stale.html, /CURSOR_STALE/);
    assert.ok(stale.html.includes('href="' + next.split('?')[0] + '"'));
  }
  assert.equal((await request(receipts.next)).status, 200);
  for (const path of ['/tasks?after=bad', '/tasks?limit=0', '/tasks?limit=1&limit=2',
    '/reminders?limit=51', '/reminders?after=', '/receipts?before=1e2', '/receipts?before=0']) {
    assert.equal((await request(path)).status, 400, path);
  }
});

test('disconnect after commit aborts only the hook, leaves the queue free and retries exactly once', { timeout: 10000 }, async t => {
  const committed = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  let calls = 0;
  const app = await serve(t, {
    async _afterCommitHook(info) {
      calls++;
      committed.resolve(info);
      await once(info.signal, 'abort');
      stopped.resolve();
    },
  });
  const { request, compose, post, mailbox, csrf } = app;
  const form = await compose('/compose/new?action=create_task');
  const id = form.fields.op_id;
  let client;
  const pending = post(form, draft, {
    onRequest(req) {
      client = req;
      req.end(new URLSearchParams({ ...form.fields, ...draft }).toString());
    },
  });
  const info = await Promise.race([committed.promise, pending]);
  assert.equal(info.opId, id);
  assert.equal(info.signal.aborted, false);
  const receipt = mailbox.getReceipt(human, id);
  assert.equal(receipt.receipt.commit_seq, info.commitSeq);
  assert.equal((await request('/receipts/' + id)).status, 200);
  await machine(mailbox, 'comment', { task_id: receipt.result.task_id, body: '写队列仍可用' });
  const closed = assert.rejects(pending, { code: 'ECONNRESET' });
  client.destroy();
  await Promise.all([closed, stopped.promise]);
  assert.equal(info.signal.aborted, true);
  const retry = await post(form, draft);
  assert.equal(retry.status, 303);
  assert.match(retry.headers.location, /dedup=1/);
  assert.equal(calls, 1);
  assert.equal(mailbox.listTasks(human).items.length, 1);
  assert.equal(mailbox.listReceipts(human).items.length, 1);
  assert.equal(mailbox.getReceipt(human, id).receipt.commit_seq, info.commitSeq);
  const changed = await post(form, { ...draft, title: '同号异参' });
  assert.equal(changed.status, 409);
  assert.match(changed.html, /OP_CONFLICT/);
  csrf.rotate();
  const expired = await post(form, { ...draft, title: '不要回显' });
  assert.equal(expired.status, 403);
  assert.match(expired.html, /已提交/);
  assert.doesNotMatch(expired.html, /<form|不要回显/);
  assert.equal(calls, 1);
});

test('shutdown aborts a waiting hook, keeps the committed result and rejects new writes', { timeout: 10000 }, async t => {
  let closing = false;
  const gate = Promise.withResolvers();
  const { compose, post, mailbox } = await serve(t, {
    isClosing: () => closing,
    async _afterCommitHook({ signal }) {
      gate.resolve(signal);
      await once(signal, 'abort');
      throw new Error('hook stopped');
    },
  });
  const form = await compose('/compose/new?action=create_task');
  const pending = post(form, draft);
  const signal = await gate.promise;
  closing = true;
  assert.equal((await pending).status, 303);
  assert.equal(signal.aborted, true);
  assert.equal((await post(form, draft)).status, 503);
  assert.equal(mailbox.getReceipt(human, form.fields.op_id).status, 'found');
});

test('aborted body before commit produces no receipt, successful retry reports delayed briefing even if hook throws', { timeout: 10000 }, async t => {
  let calls = 0;
  const { compose, post, request, mailbox } = await serve(t, {
    publishWaitMs: 0,
    _afterCommitHook() {
      calls++;
      throw new Error('simulated failure after commit');
    },
  });
  const form = await compose('/compose/new?action=create_task');
  const body = new URLSearchParams({ ...form.fields, ...draft }).toString();
  const pending = post(form, {}, {
    headers: { Expect: '100-continue', 'Content-Length': String(body.length + 10) },
    onRequest(req) {
      req.once('continue', () => req.write(body, () => req.destroy()));
      req.flushHeaders();
    },
  });
  await assert.rejects(pending, { code: 'ECONNRESET' });
  const receipt = '/receipts/' + form.fields.op_id;
  assert.equal((await request(receipt)).status, 404);
  assert.equal(mailbox.listTasks(human).items.length, 0);
  assert.equal(calls, 0);
  const saved = await post(form, draft);
  assert.equal(saved.status, 303);
  assert.equal(saved.headers.location, receipt + '?lagging=1');
  assert.equal((await request(receipt)).status, 200);
  assert.equal(calls, 1);
});

test('HTTP header checks precede 100 Continue and chunked and declared byte limits agree', async t => {
  const { request, post, compose, mailbox } = await serve(t, { maxBodyBytes: 1024 });
  const form = await compose('/compose/new?action=create_task');
  for (const [headers, status] of [
    [{ Origin: 'null', 'Content-Type': 'text/plain', 'Content-Length': 2048 }, 403],
    [{ 'Sec-Fetch-Site': 'same-site' }, 403],
    [{ 'Content-Type': 'application/json', 'Content-Length': 2048 }, 415],
    [{ 'Content-Length': 1025 }, 413],
  ]) {
    let continued = false;
    const response = await post(form, {}, {
      headers: { Expect: '100-continue', 'Content-Length': 1, ...headers },
      onRequest(req) {
        req.once('continue', () => { continued = true; req.end('x'); });
        req.flushHeaders();
      },
    });
    assert.equal(response.status, status);
    assert.equal(continued, false);
  }
  const chunked = await post(form, {}, {
    headers: { 'Transfer-Encoding': 'chunked' },
    onRequest(req) { req.write('A'.repeat(1024)); req.end('B'); },
  });
  assert.equal(chunked.status, 413);
  assert.equal(mailbox.listReceipts(human).items.length, 0);
  assert.equal((await request('/', { headers: { Host: 'localhost:80' } })).status, 403);
  const cross = { headers: { 'Sec-Fetch-Site': 'cross-site' } };
  assert.equal((await request('/', cross)).status, 200);
  assert.equal((await request('/?x=1', cross)).status, 403);
  assert.equal((await request('/tasks', cross)).status, 403);
  assert.equal((await request('/advanced', cross)).status, 403);
});

test('native form decoding rejects malformed UTF-8, duplicate keys, unknown fields and forged contexts', async t => {
  const { request, post, compose, mailbox } = await serve(t);
  const form = await compose('/compose/new?action=create_task');
  for (const param of ['title=test', 'requirement=foo', 'reason=test', 'body=text', 'actor=codex',
    'action=comment', 'request_hash=x', 'assignee=unknown', 'task_id=bad']) {
    const response = await request('/compose/new?action=create_task&' + param);
    assert.equal(response.status, 400, param);
    assert.equal(response.headers.location, undefined);
  }
  for (const extra of [
    { actor: 'codex' }, { channel: 'machine' }, { request_hash: 'injected' }, { op_id: issueOpId(1) },
    { action: 'deliver' }, { action: 'not_an_action' }, { 'decision:irrelevant': 'text' },
  ]) {
    assert.equal((await post(form, { ...draft, ...extra })).status, 400);
  }
  const good = new URLSearchParams({ ...form.fields, ...draft }).toString();
  for (const body of [
    good + '&%74itle=other', good + '&action=create_task', good + '&x=%ZZ', good + '&x=%C0%AF',
    Buffer.concat([Buffer.from(good + '&x='), Buffer.from([0x80])]),
  ]) assert.equal((await post(form, {}, { body })).status, 400);
  const rejected = await post(form, { ...draft, requirement: 'secret=sensitiveVALUE' });
  assert.equal(rejected.status, 400);
  assert.match(rejected.html, /敏感内容已拒收/);
  assert.doesNotMatch(rejected.html, /sensitiveVALUE|<form/);
  assert.equal(mailbox.listReceipts(human).items.length, 0);
});

test('two 4000-character Chinese fields survive the full native form encoding and refill limits', async t => {
  const { submit, post, compose, csrf, mailbox } = await serve(t);
  const form = await compose('/compose/new?action=create_task');
  const values = { ...draft, requirement: '需'.repeat(4000), acceptance_criteria: '验'.repeat(4000) };
  const size = new URLSearchParams({ ...form.fields, ...values }).toString().length;
  assert.ok(size > 64 * 1024 && size <= 512 * 1024);
  csrf.rotate();
  const refill = await post(form, { ...values, title: '题'.repeat(130), requirement: '需'.repeat(4100) });
  assert.equal(refill.status, 403);
  const next = readForm(refill.html);
  assert.equal(next.fields.title.length, 120);
  assert.equal(next.fields.requirement, values.requirement);
  assert.equal(next.fields.acceptance_criteria, values.acceptance_criteria);
  assert.equal(next.fields.assignee, values.assignee);
  const result = await submit(next, values);
  const { task } = mailbox.getTask(human, result.task_id);
  assert.equal(task.requirement, values.requirement);
  assert.equal(task.acceptance_criteria, values.acceptance_criteria);
});

test('event cursors never truncate the current package, review, blockers or answerable questions', async t => {
  const app = await serve(t);
  const { request, compose, submit, mailbox } = app;
  const { task_id } = await submit(await compose('/compose/new?action=create_task'), draft);
  const path = '/tasks/' + task_id;
  const { evidence_id } = await machine(mailbox, 'add_evidence', {
    task_id, criteria_rev: 1, criteria_ref: '入口', origin_path: 'private-source', target_ref: '浏览器 A',
    observed_at: '2026-02-12T00:00:00Z', content: 'private-evidence', truncated: false,
  });
  const delivery = await deliver(mailbox, task_id, [evidence_id]);
  await machine(mailbox, 'reverify', {
    task_id, criteria_rev: 1, delivery_event_id: delivery.delivery_event_id, result: 'pass',
    observed_at: '2026-02-13T00:00:00Z', body: '交付核对完成',
  }, 'zhizhou');
  const first = await machine(mailbox, 'raise_objection', { task_id, body: '最早阻断' });
  const reasons = { ['decision:' + first.ask_id]: '确认最早阻断' };
  for (let i = 1; i <= 50; i++) {
    const item = await machine(mailbox, 'raise_objection', { task_id, body: '其余阻断' + i });
    reasons['decision:' + item.ask_id] = '已核对' + i;
  }
  const last = await machine(mailbox, 'raise_objection', { task_id, body: '另一阻断' });
  const question = await machine(mailbox, 'ask_question', { task_id, assigned_to: 'xiaolong', body: '最早提问' });
  for (let i = 1; i <= 51; i++) {
    await machine(mailbox, 'ask_question', { task_id, assigned_to: 'codex', body: '普通提问' + i }, 'zhizhou');
  }
  const page = await request(path + '?events_limit=1');
  assert.equal(page.status, 200);
  const next = decode(page.html.match(/href="([^"]+)">更早记录/)?.[1] ?? '');
  assert.match(next, /\?events_before=\d+:\d+&events_limit=1$/);
  const earlier = await request(next);
  assert.equal(earlier.status, 200);
  for (const [html, expected] of [[page.html, 51], [earlier.html, 50]]) {
    const [current, history] = html.split('<h2>事件历史</h2>');
    assert.equal(history.match(/<li>/g).length, 1);
    assert.ok(history.includes('普通提问' + expected));
    assert.doesNotMatch(html, /private-source|private-evidence/);
    assert.ok(current.includes('href="/evidence/' + evidence_id + '"'));
    assert.match(current, /<details><summary>技术信息与版本<\/summary>/);
    const visible = current.replace(/<details>[\s\S]*?<\/details>/g, '').replace(/<[^>]+>/g, '');
    for (const text of ['待核验的交付包', '交付核对完成', '通过', '当前未知', '最早阻断', '另一阻断', '最早提问', '答复此提问']) {
      assert.ok(visible.includes(text), text);
    }
    assert.doesNotMatch(visible, /[a-f0-9]{8}-[a-f0-9]{4}-|_rev|task_id|ask_id|event_id/);
    assert.equal(visible.match(/其余阻断\d+/g).length, 50);
    assert.equal(visible.match(/普通提问\d+/g).length, 51);
  }
  for (const query of ['events_before=12', 'events_before=1:0&events_before=2:0', 'events_before=0:0',
    'events_limit=0', 'events_limit=101', 'events_limit=1e1', 'events_limit=1&events_limit=1', 'limit=1']) {
    assert.equal((await request(path + '?' + query)).status, 400, query);
  }
  const form = action => compose(actionLink(earlier.html, action, mailbox.activationId));
  const accept = await form('accept');
  const back = await form('return');
  for (const { fields } of [accept, back]) {
    assert.equal(fields.delivery_event_id, delivery.delivery_event_id);
    assert.equal(fields.criteria_rev, '1');
    assert.equal(fields.review_rev, String(mailbox.getTask(human, task_id).task.review_rev));
  }
  assert.equal(back.fields.expected_status, 'ready_for_review');
  assert.deepEqual(new Set(Object.keys(accept.fields).filter(key => key.startsWith('decision:'))),
    new Set([...Object.keys(reasons), 'decision:' + last.ask_id]));
  const answer = await form('answer_ask');
  assert.equal(answer.fields.ask_id, question.ask_id);
  await submit(answer, { body: '已回复最早提问' });
  const adjudicate = await form('adjudicate_ask');
  assert.equal(adjudicate.fields.ask_id, last.ask_id);
  await submit(adjudicate, { reason: '裁决另一阻断' });
  for (const old of [accept, back]) assert.equal((await request(old.url)).status, 409);
  const result = await submit(await taskForm(app, task_id, 'accept'), reasons);
  assert.equal(result.status, 'accepted');
  const accepted = await request(path + '?events_limit=1');
  assert.match(accepted.html, /已处理提问与阻断项/);
  assert.match(accepted.html, /仅列出最近 50 条/);
  const prior = decode(accepted.html.match(/href="([^"]+)">更早记录/)[1]);
  const olderHistory = (await request(prior)).html.split('<h2>事件历史</h2>')[1];
  assert.match(olderHistory, /已裁决/);
});

test('task navigation retains the delivery and versions the user actually reviewed', async t => {
  const app = await serve(t);
  const { request, compose, submit, post, mailbox } = app;
  const { task_id } = await submit(await compose('/compose/new?action=create_task'), draft);
  const original = await deliver(mailbox, task_id);
  const page = await request('/tasks/' + task_id);
  const accept = actionLink(page.html, 'accept');
  const back = await compose(actionLink(page.html, 'return'));
  const replacement = await deliver(mailbox, task_id);
  const pending = await machine(mailbox, 'raise_objection', { task_id, body: '新交付的异议' });
  const start = await request(accept);
  assert.equal(start.headers.location, undefined);
  assert.doesNotMatch(start.html, /操作编号|OP-\d+-/);
  const reopened = await request(back.url);
  assert.ok(reopened.html.includes(back.fields.op_id));
  for (const stale of [start, reopened]) {
    assert.equal(stale.status, 409);
    assert.match(stale.html, /已过期/);
    assert.ok(stale.html.includes(original.delivery_event_id));
    assert.ok(!stale.html.includes(replacement.delivery_event_id));
    assert.ok(!stale.html.includes(pending.ask_id));
    assert.doesNotMatch(stale.html, /<form|csrf_token|<button/);
  }
  const current = await taskForm(app, task_id, 'accept');
  const missing = { ...current.fields };
  delete missing['decision:' + pending.ask_id];
  const rejected = await post({ ...current, fields: missing });
  assert.equal(rejected.status, 409);
  assert.match(rejected.html, /DECISIONS_MISMATCH/);
  const values = { ['decision:' + pending.ask_id]: '已核对新交付' };
  await submit(current, values);
  const repeated = await post(current, values);
  assert.equal(repeated.status, 303);
  assert.match(repeated.headers.location, /dedup=1/);
  assert.equal(mailbox.getTask(human, task_id).events.filter(e => e.kind === 'accepted').length, 1);
});
