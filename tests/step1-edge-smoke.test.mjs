import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSmokeServer } from '../src/server.mjs';

const host = '127.0.0.1';
const csp = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'";

async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dragon-mailbox-step1-'));
  let running;
  let boundPort = 0;
  t.after(async () => {
    try {
      await running?.close();
    } finally {
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  async function restart(settings = {}) {
    await running?.close();
    running = undefined;
    const server = createSmokeServer({ shutdownGraceMs: 250, ...settings, host, port: boundPort, dataDir });
    const address = await server.start();
    boundPort = address.port;
    running = server;
    assert.equal(address.host, host);
    assert.ok(address.port > 0);
    return { ...address, info: server.getInstanceInfo(), restart };
  }
  return restart(options);
}

function checkHeaders(headers) {
  assert.equal(headers['referrer-policy'], 'same-origin');
  assert.equal(headers['content-security-policy'], csp);
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['set-cookie'], undefined);
  assert.ok(!Object.keys(headers).some(name => name.startsWith('access-control-')), '不允许 CORS 响应头');
}

// 直接读取每一跳。用 undefined 显式移除某个请求头，模拟浏览器没有发送它。
async function request({ port }, path, expected = 200, { form, headers = {} } = {}) {
  const authority = `${host}:${port}`;
  const method = form ? 'POST' : 'GET';
  const body = form && new URLSearchParams(form).toString();
  const outgoing = { host: authority };
  if (form) {
    Object.assign(outgoing, {
      origin: `http://${authority}`,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': Buffer.byteLength(body),
    });
  } else if (path.split('?', 1)[0] !== '/health') {
    Object.assign(outgoing, {
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
    });
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) delete outgoing[key];
    else outgoing[key] = value;
  }

  const response = await new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, method, headers: outgoing, agent: false }, resolve);
    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error(`${method} ${path} 超时`)));
    req.end(body);
  });
  const content = await text(response);
  const status = response.statusCode;
  assert.ok([expected].flat().includes(status), `${method} ${path} 预期 ${expected}，实际 ${status}`);
  checkHeaders(response.headers);
  assert.doesNotMatch(content, /<script\b|<[^>]*\son[a-z]+\s*=|(?:href|src)\s*=\s*["']?\s*javascript:/i);
  return { status, headers: response.headers, body: content };
}

function submit(app, form, expected = 303, headers) {
  return request(app, `/operations/${form.op_id}`, expected, { form, headers });
}

function attr(tag, name) {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function testTag(html, id) {
  const tag = html.match(new RegExp(`<[a-z][^>]*\\sdata-testid=["']${id}["'][^>]*>`, 'i'));
  assert.ok(tag, `未找到 data-testid="${id}"`);
  return tag[0];
}

function section(html, id) {
  const tag = testTag(html, id);
  const name = tag.match(/^<([\w-]+)/)[1];
  const start = html.indexOf(tag) + tag.length;
  const tags = new RegExp(`</?${name}\\b[^>]*>`, 'gi');
  tags.lastIndex = start;
  let depth = 1;
  for (const match of html.matchAll(tags)) {
    depth += match[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(start, match.index);
  }
  assert.fail(`${id} 缺少结束标签`);
}

function checkReceiptLink(html, opId) {
  const links = [...html.matchAll(/<a\b[^>]*>/gi)];
  assert.ok(links.some(([tag]) => attr(tag, 'href') === `/receipts/${opId}`), '缺少对应的回执链接');
}

function readForm(html, opId, kind, epoch) {
  const tag = testTag(html, 'compose-form');
  assert.match(tag, /^<form\b/i);
  assert.equal(attr(tag, 'method')?.toUpperCase(), 'POST');
  assert.equal(attr(tag, 'action'), `/operations/${opId}`);
  assert.ok(section(html, 'op-id-display').includes(opId));
  const form = section(html, 'compose-form');
  testTag(form, 'submit-btn');

  const inputs = new Map();
  for (const [input] of form.matchAll(/<input\b[^>]*>/gi)) {
    inputs.set(attr(input, 'name'), input);
  }
  const fields = {};
  for (const name of ['csrf_token', 'op_id', 'kind', 'epoch_gen']) {
    assert.ok(inputs.has(name), `缺少隐藏字段 ${name}`);
    assert.equal(attr(inputs.get(name), 'type'), 'hidden');
    fields[name] = attr(inputs.get(name), 'value');
    assert.ok(fields[name], `${name} 为空`);
  }
  assert.equal(fields.op_id, opId);
  assert.equal(fields.kind, kind);
  assert.equal(fields.epoch_gen, String(epoch));

  const title = inputs.get('title');
  const body = form.match(/(<textarea\b[^>]*>)([\s\S]*?)<\/textarea>/i);
  assert.ok(title && body);
  assert.equal(attr(title, 'maxlength'), '120');
  assert.equal(attr(body[1], 'name'), 'body');
  assert.equal(attr(body[1], 'maxlength'), '4000');
  return { fields, titleHtml: attr(title, 'value') ?? '', bodyHtml: body[2] };
}

async function compose(app, kind = 'task') {
  const { headers } = await request(app, `/compose/new?kind=${kind}`, 303);
  const match = /^\/compose\/(OP-\d{14}-[0-9a-f]{8})\?kind=(task|reminder)$/i.exec(headers.location);
  assert.ok(match, '建单重定向必须包含新操作号和类型');
  assert.equal(match[2], kind);
  const { body } = await request(app, headers.location);
  const { fields } = readForm(body, match[1], kind, app.epochGen);
  return { ...fields, title: `验收-${kind}`, body: '记录本次 Edge 实测结果' };
}

async function checkHome(app, form) {
  const { body } = await request(app, '/');
  const items = section(body, 'items-section').replace(/<[^>]*>/g, '');
  assert.equal(items.split(form.title).length - 1, 1, '条目列表应只出现一次该标题');
  checkReceiptLink(section(body, 'receipts-section'), form.op_id);
}

async function checkUnwritten(app, form) {
  const { body } = await request(app, `/receipts/${form.op_id}`, 404);
  testTag(body, 'receipt-not-found');
  assert.match(body, /尚未确认提交/);
  const home = await request(app, '/');
  assert.ok(!home.body.includes(form.op_id));
  assert.ok(!section(home.body, 'items-section').includes(form.title));
}

test('健康检查只公开实例信息，已有条目和令牌均不出现在响应中', async t => {
  const app = await fixture(t);
  const form = await compose(app);
  await submit(app, form);
  const { body, headers } = await request(app, '/health');
  assert.match(headers['content-type'], /^application\/json\b/i);
  assert.ok(app.instanceId);
  assert.ok(app.epochGen != null);
  assert.deepEqual(JSON.parse(body), {
    service: 'DragonMailbox',
    phase: 'step1-edge-smoke',
    protocol_version: 1,
    instance_id: app.instanceId,
    epoch_gen: app.epochGen,
    status: 'ok',
  });
  assert.deepEqual(JSON.parse(body), app.info);
});

test('首页安全头齐全，只提供无脚本的导航和两个列表', async t => {
  const app = await fixture(t);
  const { body } = await request(app, '/');
  assert.doesNotMatch(body, /<form\b[^>]*\smethod\s*=\s*["']?post\b/i);
  for (const kind of ['task', 'reminder']) {
    const link = testTag(body, `nav-new-${kind}`);
    assert.match(link, /^<a\b/i);
    assert.equal(attr(link, 'href'), `/compose/new?kind=${kind}`);
  }
  testTag(body, 'items-section');
  testTag(body, 'receipts-section');
});

test('任务和提醒均经 303 到达永久回执，重开建单页显示历史回执', async t => {
  const app = await fixture(t);
  await request(app, '/compose/new?kind=unknown', 400);
  await request(app, '/compose/new', 400);

  for (const kind of ['task', 'reminder']) {
    const form = await compose(app, kind);
    const receipt = `/receipts/${form.op_id}`;
    const redirect = await submit(app, form);
    assert.equal(redirect.headers.location, receipt);
    const page = await request(app, receipt);
    testTag(page.body, 'receipt-page');
    assert.ok(page.body.includes(form.op_id));
    assert.match(page.body, /<a\b[^>]*\shref=["']\/["']/i);
    await checkHome(app, form);

    const reopened = await request(app, `/compose/${form.op_id}`);
    testTag(reopened.body, 'compose-already-submitted');
    assert.ok(reopened.body.includes(form.op_id));
    assert.doesNotMatch(reopened.body, /<form\b/i);
  }
});

test('同号同内容只写一次，同号异内容冲突且保留原回执', async t => {
  const app = await fixture(t);
  const form = await compose(app);
  const receipt = `/receipts/${form.op_id}`;
  const first = await submit(app, form);
  assert.equal(first.headers.location, receipt);
  const storePath = join(app.dataDir, 'smoke-store.json');
  const saved = await readFile(storePath, 'utf8');
  const duplicate = await submit(app, form);
  assert.equal(duplicate.headers.location, `${receipt}?dedup=1`);
  await checkHome(app, form);

  const changed = { ...form, title: '不应覆盖原条目' };
  const conflict = await submit(app, changed, 409);
  testTag(conflict.body, 'op-conflict');
  checkReceiptLink(conflict.body, form.op_id);
  const original = await request(app, receipt);
  testTag(original.body, 'receipt-page');
  assert.ok(!original.body.includes(changed.title));
  assert.ok((await readFile(storePath, 'utf8')) === saved, '重复或冲突请求改动了持久化记录');
  await checkHome(app, form);
});

test('跨站、错误请求头、超长请求和不一致的操作号均拒绝写入', async t => {
  const app = await fixture(t);
  const form = await compose(app);
  const badHost = `localhost:${app.port}`;
  await request(app, '/', 403, { headers: { host: badHost } });
  await request(app, '/', 403, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
  });
  for (const headers of [
    { host: badHost },
    { origin: undefined },
    { origin: 'null' },
    { origin: `http://${host}:1` },
    { 'sec-fetch-site': undefined },
    { 'sec-fetch-site': 'none' },
    { 'sec-fetch-site': 'cross-site' },
  ]) {
    const denied = await submit(app, form, 403, headers);
    assert.ok(!denied.body.includes('csrf-refill-notice'));
    assert.ok(!denied.body.includes(form.body));
  }
  await submit(app, form, 415, { 'content-type': 'application/json' });
  await submit(app, { ...form, body: 'x'.repeat(65_537) }, 413);
  await request(app, '/operations/OP-other1234', 400, { form });
  await submit(app, { ...form, op_id: 'OP-short' }, 400);
  await submit(app, { ...form, kind: 'other' }, 400);
  await submit(app, { ...form, body: '' }, 400);
  await submit(app, { ...form, title: '字'.repeat(121) }, 400);
  await submit(app, { ...form, body: '字'.repeat(4001) }, 400);
  await checkUnwritten(app, form);
});

test('同目录重启保留旧回执，旧令牌只能回填，确认后用新令牌写入', async t => {
  const before = await fixture(t);
  const saved = await compose(before, 'reminder');
  await submit(before, saved);
  const draft = {
    ...await compose(before),
    title: '验收 <草稿> & 任务',
    body: '保留输入 </textarea><script>禁止执行</script> & 文字',
  };

  const after = await before.restart();
  assert.equal(after.port, before.port, '重启后应复用原端口以匹配旧表单来源');
  assert.equal(after.url, before.url);
  assert.notEqual(after.instanceId, before.instanceId);
  assert.equal(after.epochGen, before.epochGen);
  const receipt = `/receipts/${saved.op_id}`;
  testTag((await request(after, receipt)).body, 'receipt-page');
  const prior = await submit(after, saved, 403);
  testTag(prior.body, 'csrf-refill-notice');
  checkReceiptLink(prior.body, saved.op_id);

  const sample = 'SyntheticValueForRefillOnly';
  const suffix = 'TrailingSecretPart99';
  const unsafe = await submit(after, { ...draft, title: 'A'.repeat(121), body: `password=${sample}&${suffix}` }, 403);
  testTag(unsafe.body, 'csrf-refill-notice');
  assert.ok(!unsafe.body.includes(sample), '旧表单回填泄露了敏感值');
  assert.ok(!unsafe.body.includes(suffix), '旧表单回填泄露了同行的敏感剩余片段');
  assert.ok(!unsafe.body.includes('A'.repeat(121)), '旧表单未限制标题长度');
  assert.ok(unsafe.body.includes(`/compose/${draft.op_id}?kind=${draft.kind}`), '回填页应提供原建单 GET 链接');
  assert.ok(!unsafe.body.includes('重新打开此页'), '回填页不应诱导重新打开 POST 地址');

  const expired = await submit(after, draft, 403);
  testTag(expired.body, 'csrf-refill-notice');
  const refill = readForm(expired.body, draft.op_id, draft.kind, draft.epoch_gen);
  assert.notEqual(refill.fields.csrf_token, draft.csrf_token);
  assert.equal(refill.titleHtml, '验收 &lt;草稿&gt; &amp; 任务');
  assert.equal(refill.bodyHtml, '保留输入 &lt;/textarea&gt;&lt;script&gt;禁止执行&lt;/script&gt; &amp; 文字');
  await checkUnwritten(after, draft);

  const confirmed = await submit(after, { ...draft, ...refill.fields });
  assert.equal(confirmed.headers.location, `/receipts/${draft.op_id}`);
  testTag((await request(after, confirmed.headers.location)).body, 'receipt-page');
});

test('延迟响应期间可通过回执和首页确认，未知操作号提示尚未确认', async t => {
  const simulateDelayMs = 1200;
  const app = await fixture(t, { simulateDelayMs });
  const form = await compose(app);
  await checkUnwritten(app, form);
  const receipt = `/receipts/${form.op_id}`;
  const start = performance.now();

  async function confirmWhileWaiting() {
    // 只重查 GET，给 Windows 留出原子重命名所需的时间。
    while (performance.now() - start < simulateDelayMs) {
      const page = await request(app, receipt, [200, 404]);
      if (page.status === 200) {
        testTag(page.body, 'receipt-page');
        await checkHome(app, form);
        const store = await readFile(join(app.dataDir, 'smoke-store.json'), 'utf8');
        assert.ok(store.includes(form.op_id), '延迟期间磁盘上还没有对应记录');
        return performance.now();
      }
      await sleep(25);
    }
    assert.fail('延迟窗口内没有查到已落盘的回执');
  }

  const [reply, confirmedAt] = await Promise.all([
    submit(app, form).then(({ headers }) => ({ at: performance.now(), location: headers.location })),
    confirmWhileWaiting(),
  ]);
  assert.equal(reply.location, receipt);
  assert.ok(confirmedAt < reply.at, '应在收到 POST 响应前查到回执和条目');
  assert.ok(reply.at - start >= simulateDelayMs - 10, 'POST 没有按设定延迟响应');
});

test('跨代提交先拒绝写入，不回填旧代输入', async t => {
  const before = await fixture(t, { epochGen: 1 });
  const form = await compose(before);
  assert.equal(form.epoch_gen, '1');
  const after = await before.restart({ epochGen: 2 });
  assert.equal(String(after.epochGen), '2');
  const mismatch = await submit(after, form, 409);
  testTag(mismatch.body, 'epoch-mismatch');
  assert.doesNotMatch(mismatch.body, /<form\b|csrf-refill-notice/i);
  assert.ok(!mismatch.body.includes(form.title));
  assert.ok(!mismatch.body.includes(form.body));
  await checkUnwritten(after, form);
});

test('拒收私钥、访问令牌和口令且不回显，接受 SHA、UUID 和普通技术讨论', async t => {
  const app = await fixture(t);
  const form = await compose(app);
  const sample = 'Ab3Cd5Ef7Gh9'.repeat(4);
  for (const [prefix, value, suffix = ''] of [
    ['-----BEGIN RSA PRIVATE KEY-----\n', sample, '\n-----END RSA PRIVATE KEY-----'],
    ['Bearer ', sample],
    ['sk-', sample],
    ['ghp_', sample.slice(0, 36)],
    ['AKIA', sample.slice(0, 16).toUpperCase()],
    ['password=', sample],
    ['api_key=', sample],
    ['secret=', sample],
    ['{"api_key": "', sample, '"}'],
    ['X-API-Key: ', sample],
    ['Authorization: Basic ', Buffer.from(`user:${sample}`).toString('base64')],
  ]) {
    const denied = await submit(app, { ...form, body: prefix + value + suffix }, 400);
    testTag(denied.body, 'secret-rejected');
    assert.ok(!denied.body.includes(value), '错误页回显了敏感值');
  }
  await checkUnwritten(app, form);

  for (const body of [
    '0123456789abcdef0123456789abcdef01234567',
    '123e4567-e89b-42d3-a456-426614174000',
    '讨论 CSRF token 与验证机制。How does token validation work?',
    'Discuss Bearer implementation details without real values.',
    '占位示例：password=***, api_key=REDACTED, sk-example',
  ]) {
    const accepted = { ...await compose(app), body };
    const result = await submit(app, accepted);
    assert.equal(result.headers.location, `/receipts/${accepted.op_id}`);
  }
});

test('回环端口被占用时 start 明确抛出 EADDRINUSE，不更换端口', async t => {
  const first = await fixture(t);
  const second = createSmokeServer({ host, port: first.port, dataDir: join(first.dataDir, 'second') });
  await assert.rejects(async () => {
    await second.start();
    await second.close(); // 若错误地换了端口，先释放意外启动的实例。
  }, { code: 'EADDRINUSE' });
  const health = await request(first, '/health');
  assert.deepEqual(JSON.parse(health.body), first.info);
});

test('同一数据目录不允许第二个实例并发写入，且禁止恢复代次回滚与特权端口 80', async t => {
  const first = await fixture(t, { epochGen: 2 });
  const form = await compose(first);
  await submit(first, form);

  const contender = createSmokeServer({ host, port: 0, dataDir: first.dataDir });
  await assert.rejects(async () => {
    await contender.start();
    await contender.close();
  }, { code: 'EDATADIRLOCKED' });

  await assert.rejects(() => first.restart({ epochGen: 1 }), /回滚/);

  const privileged = createSmokeServer({ host, port: 80, dataDir: join(first.dataDir, 'port80') });
  await assert.rejects(() => privileged.start(), RangeError);

  const reopened = await first.restart({ epochGen: 2 });
  testTag((await request(reopened, `/receipts/${form.op_id}`)).body, 'receipt-page');
});

test('GET Fetch Metadata 严控、缺 CSRF 禁回填、100-continue 先检后放、保留正文缩进', async t => {
  const rejected = [];
  const app = await fixture(t, { onRejectedNav: entry => rejected.push(entry) });

  // 地址栏、书签、同源、以及从 ChatGPT/外站直达精确 GET / 的顶层文档导航均放行。
  await request(app, '/', 200, { headers: { 'sec-fetch-site': 'same-origin' } });
  await request(app, '/', 200, {
    headers: { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  });
  await request(app, '/', 200, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  });
  await request(app, '/', 200, {
    headers: { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  });
  // 无 Fetch Metadata 仅允许 /health。
  await request(app, '/health', 200);
  await request(app, '/', 403, {
    headers: { 'sec-fetch-site': undefined, 'sec-fetch-mode': undefined, 'sec-fetch-dest': undefined },
  });
  // 跨站访问非首页、跨站子资源、残缺/矛盾头及重复头均拒绝 403。
  await request(app, '/compose/new?kind=task', 403, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  });
  await request(app, '/health', 403, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  });
  await request(app, '/', 403, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' },
  });
  await request(app, '/', 403, {
    headers: { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
  });
  await request(app, '/', 403, {
    headers: { 'sec-fetch-site': 'none', 'sec-fetch-mode': undefined, 'sec-fetch-dest': 'document' },
  });
  await request(app, '/', 403, {
    headers: { 'sec-fetch-site': undefined, 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
  });
  // 重复 Sec-Fetch-Dest 头必须被拒收，且诊断不泄露查询串、Cookie 或 Referer。
  const dupResp = await new Promise((resolve, reject) => {
    const socket = net.connect(app.port, host);
    let data = '';
    socket.on('data', chunk => { data += chunk.toString('utf8'); });
    socket.on('error', reject);
    socket.on('end', () => resolve(data));
    socket.write([
      'GET /?secret_query=MUST_NOT_LOG HTTP/1.1',
      `Host: ${host}:${app.port}`,
      'Sec-Fetch-Site: none',
      'Sec-Fetch-Mode: navigate',
      'Sec-Fetch-Dest: document',
      'Sec-Fetch-Dest: document',
      'Cookie: session=SHOULD_NOT_LOG',
      'Referer: https://evil.example/private',
      'Connection: close',
      '', '',
    ].join('\r\n'));
  });
  assert.match(dupResp, /^HTTP\/1\.1 403\b/);
  const lastDiag = rejected.at(-1);
  assert.equal(lastDiag.reason, 'duplicate_fetch_metadata');
  assert.equal(lastDiag.route, '/');
  assert.ok(!JSON.stringify(lastDiag).includes('MUST_NOT_LOG'));
  assert.ok(!JSON.stringify(lastDiag).includes('SHOULD_NOT_LOG'));
  assert.ok(!JSON.stringify(lastDiag).includes('evil.example'));

  // 审查回归：同源残缺/矛盾头被拒、跨站带查询串首页被拒、未知路径/自定义头不泄露原文。
  await request(app, '/', 403, {
    headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': undefined, 'sec-fetch-dest': undefined },
  });
  await request(app, '/', 403, {
    headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'image' },
  });
  await request(app, '/', 403, {
    headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'document' },
  });
  await request(app, '/?x=1', 403, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  });
  await request(app, '/password=SyntheticPathLeak99', 403, {
    headers: { 'sec-fetch-site': 'evil-custom-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  });
  const sanitizedDiag = rejected.at(-1);
  assert.equal(sanitizedDiag.route, '<unknown>');
  assert.equal(sanitizedDiag.site, '<other>');
  assert.ok(!JSON.stringify(sanitizedDiag).includes('SyntheticPathLeak99'));
  assert.ok(!JSON.stringify(sanitizedDiag).includes('evil-custom-site'));

  const { isAllowedNavigation } = await import('../src/web/security.mjs');
  assert.equal(isAllowedNavigation({
    url: '/receipts/OP-20261227120000-abcdef12',
    headersDistinct: {
      'sec-fetch-site': ['cross-site'],
      'sec-fetch-mode': ['navigate'],
      'sec-fetch-dest': ['document'],
    },
  }), false);

  const form = await compose(app);
  const noToken = await submit(app, { ...form, csrf_token: '' }, 403);
  assert.ok(!noToken.body.includes('csrf-refill-notice'), '缺少令牌不得进入回填');
  const badKind = await submit(app, { ...form, csrf_token: '0'.repeat(64), kind: 'invalid' }, 400);
  assert.ok(!badKind.body.includes('csrf-refill-notice'), '非法类型不得进入回填');

  const rawExpect = await new Promise((resolve, reject) => {
    const socket = net.connect(app.port, host);
    let data = '';
    socket.on('data', chunk => { data += chunk.toString('utf8'); });
    socket.on('error', reject);
    socket.on('end', () => resolve(data));
    socket.write([
      `POST /operations/${form.op_id} HTTP/1.1`,
      `Host: ${host}:${app.port}`,
      `Origin: http://${host}:${app.port}`,
      'Sec-Fetch-Site: same-origin',
      'Content-Type: application/x-www-form-urlencoded',
      'Expect: 100-continue',
      'Content-Length: 70000',
      'Connection: close',
      '', '',
    ].join('\r\n'));
  });
  assert.ok(!rawExpect.startsWith('HTTP/1.1 100'), '超长请求不应先发 100 Continue');
  assert.match(rawExpect, /^HTTP\/1\.1 413\b/);

  const indented = { ...form, body: '    line1\n  line2\n' };
  await submit(app, indented);
  const savedReceipt = await request(app, `/receipts/${form.op_id}`);
  assert.ok(savedReceipt.body.includes('    line1\n  line2\n'), '应保留正文首行缩进和尾行');
  await submit(app, { ...form, body: 'line1\n  line2' }, 409);
});

test('预连接空 TCP 套接字与断开中的延迟请求均不会阻塞停服', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dragon-mailbox-shutdown-'));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5 }));

  const server = createSmokeServer({ host, port: 0, dataDir, simulateDelayMs: 5000, shutdownGraceMs: 150 });
  const addr = await server.start();
  const app = { ...addr };
  const form = await compose(app);

  // 建立一个不发请求的浏览器预连接 TCP 套接字。
  const preconnect = net.connect(addr.port, host);
  await new Promise(resolve => preconnect.once('connect', resolve));
  preconnect.on('error', () => {});

  // 发起带 5s 延迟的 POST，并在落盘后立刻模拟用户按 Esc 断开。
  const body = new URLSearchParams(form).toString();
  const postReq = http.request({
    host, port: addr.port, path: `/operations/${form.op_id}`, method: 'POST', agent: false,
    headers: {
      host: `${host}:${addr.port}`,
      origin: `http://${host}:${addr.port}`,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': Buffer.byteLength(body),
    },
  });
  postReq.on('error', () => {});
  postReq.end(body);

  // 等到回执已落盘，再断开客户端并停服。
  for (let i = 0; i < 40; i++) {
    const check = await request(app, `/receipts/${form.op_id}`, [200, 404]);
    if (check.status === 200) break;
    await sleep(25);
  }
  postReq.destroy();

  const t0 = performance.now();
  await server.close();
  const elapsed = performance.now() - t0;
  preconnect.destroy();
  assert.ok(elapsed < 1200, `停服耗时过长（${elapsed.toFixed(0)}ms），可能被预连接或延迟等待阻塞`);
});
