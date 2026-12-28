import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { HTTP_MAX_BODY_BYTES } from '../src/channels/http-utils.mjs';
import { ensureSecureHomeDirectories, initKeys, readSecureRuntimeFile, rotateKeys } from '../src/channels/keys.mjs';
import { createServer } from '../src/channels/server.mjs';
import { acquireDirectoryLock, getGenerationDbPath } from '../src/core/database.mjs';
import { initDatabase, openMailbox } from '../src/core/mailbox-core.mjs';
import { resolveHomeLayout } from '../src/shared/home.mjs';
import { issueOpId } from '../src/shared/protocol.mjs';

const host = '127.0.0.1';
const nav = {
  'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document',
};
const draft = {
  title: '首页回归验收', requirement: '  核验首页入口\n保留观测结果\n', acceptance_criteria: '所有入口可用',
  assignee: 'zhizhou', verification_scope: 'runtime_state',
};
const instanceFile = async app => JSON.parse(await fs.readFile(app.instancePath, 'utf8'));

async function fixture(t, options = {}) {
  const homeDir = await fs.mkdtemp(join(tmpdir(), 'dragon-http-'));
  const layout = resolveHomeLayout(homeDir);
  const servers = [];
  t.after(async () => {
    try {
      await Promise.all(servers.map(server => server.close()));
    } finally {
      await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  await initKeys(layout);
  const initial = await initDatabase({ dataDir: layout.dataDir });
  const auth = {};
  for (const [name, path] of Object.entries(layout.keyPaths)) {
    auth[name] = { Authorization: 'Bearer ' + (await fs.readFile(path, 'utf8')).trim() };
  }
  function makeServer(settings) {
    const server = createServer({ homeDir, port: 0, logRejectedNav: false, ...settings });
    servers.push(server);
    return server;
  }
  return { ...layout, auth, initial, makeServer, server: makeServer(options) };
}

async function running(t, options) {
  const app = await fixture(t, options);
  return { ...app, ...await app.server.start() };
}

function checkSecurity(headers) {
  assert.equal(headers['referrer-policy'], 'same-origin');
  assert.equal(headers['content-security-policy'],
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['set-cookie'], undefined);
  assert.ok(!Object.keys(headers).some(name => name.startsWith('access-control-')));
}

async function request({ port }, path, expected = 200, { method = 'GET', headers, body, agent = false } = {}) {
  const response = await new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, method, headers, agent }, resolve);
    req.once('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error(method + ' ' + path + ' 超时')));
    req.end(body);
  });
  const socket = response.socket;
  const content = await text(response);
  assert.equal(response.complete, true);
  assert.equal(response.statusCode, expected, method + ' ' + path);
  checkSecurity(response.headers);
  const json = response.headers['content-type']?.startsWith('application/json');
  if (!json && expected !== 303) {
    assert.match(response.headers['content-type'], /^text\/html/);
    assert.doesNotMatch(content, /<script\b|<[^>]*\son[a-z]+\s*=|(?:href|src)\s*=\s*["']?\s*javascript:/i);
  }
  return { headers: response.headers, socket, body: json ? JSON.parse(content) : content };
}

function web(app, path, expected = 200) {
  return request(app, path, expected, { headers: nav });
}

function agentGet(app, actor, path, expected = 200) {
  return request(app, '/api/agent/' + path, expected, { headers: app.auth[actor] }).then(res => res.body);
}

function instanceIdentity(app, address, active) {
  return {
    service: 'DragonMailbox', protocol_version: 2, instance_id: address.instanceId,
    pid: process.pid, port: address.port, status: active ? 'ok' : 'degraded', writable: active,
    epoch_gen: active ? app.initial.epochGen : null, activation_id: active ? app.initial.activationId : null,
  };
}

async function verifyHealthChallenge(address, file, health, status) {
  const { instance_id, pid, port, status: state, epoch_gen, activation_id, handshake_secret } = file;
  assert.match(handshake_secret, /^[0-9a-f]{64}$/);
  const header = 'X-DragonMailbox-Challenge';
  const proofs = new Set();
  for (const challenge of [randomBytes(16).toString('hex'), 'ABcd'.repeat(16)]) {
    const { body } = await request(address, '/health', status, { headers: { [header]: challenge } });
    const signed = [instance_id, String(pid), String(port), state, String(epoch_gen ?? ''), String(activation_id ?? ''), challenge];
    const expected = createHmac('sha256', handshake_secret).update(JSON.stringify(signed)).digest('hex');
    assert.deepEqual(body, { ...health, challenge_proof: expected });
    assert.ok(!JSON.stringify(body).includes(handshake_secret));
    proofs.add(body.challenge_proof);
  }
  assert.equal(proofs.size, 2);
  for (const challenge of ['', 'a'.repeat(31), '0'.repeat(65), 'z'.repeat(32), ['a'.repeat(32), 'a'.repeat(32)]]) {
    const { body } = await request(address, '/health', 400, { headers: { [header]: challenge } });
    assert.equal(body.error.code, 'INVALID_CHALLENGE');
    assert.ok(!('handshake_secret' in body) && !('challenge_proof' in body));
  }
  assert.deepEqual((await request(address, '/health', status)).body, health);
}

test('正常启动原子发布实例身份，健康检查与机器 GET 可以复用同一连接', async t => {
  const app = await fixture(t);
  const { server } = app;
  assert.equal(server.getAddress(), null);
  assert.equal(server.getInstanceInfo(), null);
  const [address, repeated] = await Promise.all([server.start(), server.start()]);
  assert.deepEqual(repeated, address);
  assert.deepEqual(server.getAddress(), address);
  assert.equal(address.host, host);
  assert.ok(address.port >= 1024);
  assert.equal(address.url, 'http://' + host + ':' + address.port);
  assert.match(address.instanceId, /^[0-9a-f-]{36}$/);
  const identity = instanceIdentity(app, address, true);
  const file = await instanceFile(app);
  assert.equal(new Date(file.started_at).toISOString(), file.started_at);
  assert.deepEqual(file, { ...identity, started_at: file.started_at, handshake_secret: file.handshake_secret });
  assert.deepEqual(JSON.parse(await readSecureRuntimeFile(app)), file);
  await verifyHealthChallenge(address, file, identity, 200);
  assert.deepEqual(server.getInstanceInfo(), file);
  repeated.port = 80;
  server.getInstanceInfo().writable = false;
  assert.deepEqual(server.getAddress(), address);
  assert.deepEqual(server.getInstanceInfo(), file);

  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const health = await request(address, '/health', 200, { agent });
    assert.deepEqual(health.body, identity);
    assert.equal(health.headers.connection, 'keep-alive');
    const response = await request(address, '/api/agent/briefing', 200, { agent, headers: app.auth.zhizhou });
    assert.equal(response.socket, health.socket);
    assert.equal(response.body.activation_id, identity.activation_id);
    assert.equal(response.body.commit_seq, app.initial.commitSeq);
  } finally {
    agent.destroy();
  }
  await Promise.all([server.close(), server.close()]);
  assert.equal(server.getAddress(), null);
  assert.equal(server.getInstanceInfo(), null);
  await assert.rejects(fs.stat(app.instancePath), { code: 'ENOENT' });
});

test('原始路径分流将健康检查和机器请求隔离在 Web 导航检查之外', async t => {
  const rejected = [];
  const app = await running(t, { onRejectedNav: entry => rejected.push(entry) });
  const path = '/api/agent/briefing';
  for (const headers of [{}, { 'Sec-Fetch-Site': 'cross-site' }, { ...nav, Origin: app.url }]) {
    assert.deepEqual((await request(app, '/health', 200, { headers })).body, instanceIdentity(app, app, true));
  }
  const post = await request(app, '/health', 405, { method: 'POST' });
  assert.equal(post.headers.allow, 'GET');
  assert.equal(post.body.error.code, 'METHOD_NOT_ALLOWED');
  for (const headers of [{ 'Content-Length': 1 }, { 'Transfer-Encoding': 'chunked' }]) {
    const response = await request(app, '/health', 400, { headers, body: 'x' });
    assert.equal(response.body.error.code, 'UNEXPECTED_BODY');
  }
  assert.equal((await request(app, path, 401)).body.error.code, 'UNAUTHORIZED');
  assert.equal((await agentGet(app, 'codex', 'briefing')).epoch_gen, app.epochGen);
  for (const extra of [
    { Origin: '' }, { Origin: app.url }, { 'Sec-Fetch-Site': 'same-origin' },
    { 'Sec-Fetch-Mode': '' }, { 'Sec-Fetch-User': '?1' }, { 'Sec-Fetch-Custom': '' },
  ]) {
    const denied = await request(app, path, 403, { headers: { ...app.auth.zhizhou, ...extra } });
    assert.equal(denied.body.error.code, 'FORBIDDEN');
    const backup = await request(app, '/api/admin/backup', 403, {
      method: 'POST', headers: { ...app.auth.backup, ...extra },
    });
    assert.equal(backup.body.error.code, 'FORBIDDEN');
  }
  await agentGet(app, 'codex', 'tasks?limit=2');
  await agentGet(app, 'codex', '../agent/briefing', 404);
  assert.deepEqual(rejected, []);
  for (const target of ['/health?x=1', '/health?', '/health/', '/a/../health', '/%68ealth', '/x/../api/agent/briefing']) {
    await request(app, target, 403);
    await web(app, target, 404);
  }
  assert.ok(rejected.every(entry => entry.reason === 'missing_fetch_metadata'));
});

function connect({ port }) {
  const socket = net.connect(port, host);
  socket.setTimeout(8000, () => socket.destroy(new Error('TCP 响应超时')));
  return socket;
}

async function raw(app, lines, body = '') {
  const socket = connect(app);
  try {
    socket.write([...lines, 'Connection: close', '', body].join('\r\n'));
    return await text(socket);
  } finally {
    socket.destroy();
  }
}

function checkRaw(response, expected, type) {
  const [first, ...lines] = response.split('\r\n\r\n', 1)[0].split('\r\n');
  assert.equal(first, 'HTTP/1.1 ' + expected + ' ' + http.STATUS_CODES[expected]);
  const headers = Object.fromEntries(lines.map(line => {
    const i = line.indexOf(':');
    return [line.slice(0, i).toLowerCase(), line.slice(i + 1).trim()];
  }));
  checkSecurity(headers);
  assert.equal(headers.connection, 'close');
  if (type) assert.ok(headers['content-type'].startsWith(type));
}

function checkGenericForbidden(body) {
  assert.match(body, /此请求未通过来源或表单令牌校验。/);
  assert.doesNotMatch(body, /来自其他网站的链接|完整证据地址/);
}

test('回环 HTTP 边界与脱敏诊断', async t => {
  const rejected = [];
  const app = await running(t, { onRejectedNav: entry => rejected.push(entry) });
  const authority = host + ':' + app.port;
  const validHost = 'Host: ' + authority;

  await t.test('只允许跨站顶层访问精确首页，拒绝残缺、矛盾或重复的 Fetch Metadata', async () => {
    for (const site of ['none', 'same-origin', 'cross-site', 'same-site']) {
      const headers = { ...nav, 'Sec-Fetch-Site': site };
      const home = await request(app, '/', 200, { headers });
      assert.match(home.body, /待决定/);
      assert.match(home.body, /待验收/);
      assert.match(home.body, /最近来信/);
      assert.match(home.body, /愿望进度/);
      assert.doesNotMatch(home.body, /<(?:form|button)\b/);
      if (site === 'same-site' || site === 'cross-site') {
        for (const target of [
          '/?', '/?x=1', '/?q=1', '/tasks', '/tasks/T-12345', '/evidence/E-67890',
          '/compose/new?action=create_task', '/receipts/' + issueOpId(1),
        ]) {
          const { body } = await request(app, target, 403, {
            headers: { ...headers, Referer: 'https://example.invalid/PRIVATE', Cookie: 'session=PRIVATE' },
          });
          assert.equal(rejected.at(-1).reason, 'cross_site_blocked');
          assert.ok(body.includes('为保护信箱内容，来自其他网站的链接只能直接打开首页。请点击顶部「首页」，进入「全部愿望」，选择对应任务后查看证据。也可核对本机信箱地址后，在新标签页的地址栏粘贴完整证据地址。'));
          assert.match(body, /<header><a href="\/">DragonMailbox · 首页<\/a><\/header>/);
          assert.deepEqual(body.match(/<a\b[^>]*>/gi), ['<a href="/">']);
          assert.ok(!body.includes(target));
          assert.doesNotMatch(body, /此请求未通过来源或表单令牌校验|E-67890|T-12345|q=1|PRIVATE|example\.invalid/);
        }
      }
    }
    for (const [headers, reason] of [
      [{}, 'missing_fetch_metadata'],
      [{ 'Sec-Fetch-Site': 'same-origin' }, 'incomplete_fetch_metadata'],
      [{ 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' }, 'incomplete_fetch_metadata'],
      [{ ...nav, 'Sec-Fetch-Mode': 'cors' }, 'inconsistent_same_origin_metadata'],
      [{ ...nav, 'Sec-Fetch-Dest': 'image' }, 'inconsistent_same_origin_metadata'],
      [{ ...nav, 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Dest': 'iframe' }, 'none_non_navigate'],
      [{ ...nav, 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'iframe' }, 'cross_site_blocked'],
      [{ 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' }, 'cross_site_blocked'],
      [{ ...nav, 'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'cors' }, 'cross_site_blocked'],
      [{ ...nav, 'Sec-Fetch-Site': 'cross-site', Host: 'localhost:' + app.port }, 'invalid_host'],
    ]) {
      const { body } = await request(app, '/', 403, { headers });
      checkGenericForbidden(body);
      assert.equal(rejected.at(-1).reason, reason);
    }
    for (const [name, value] of Object.entries(nav)) {
      const response = await raw(app, [
        'GET /?query=PRIVATE HTTP/1.1', validHost,
        ...Object.entries(nav).map(([key, v]) => key + ': ' + v), name + ': ' + value,
        'Cookie: session=PRIVATE', 'Referer: https://example.invalid/PRIVATE',
      ]);
      checkRaw(response, 403, 'text/html');
      checkGenericForbidden(response);
      const entry = rejected.at(-1);
      assert.equal(entry.reason, 'duplicate_fetch_metadata');
      assert.equal(entry[name.split('-').at(-1).toLowerCase()], 'duplicate');
      assert.equal(entry.route, '/');
    }
  });

  await t.test('日志只使用固定路由、方法与枚举，隐藏身份、路径、查询和请求头原文', async () => {
    const opId = issueOpId(1);
    const headers = {
      'Sec-Fetch-Site': 'PRIVATE-site', 'Sec-Fetch-Dest': 'PRIVATE-dest', 'Sec-Fetch-Mode': 'PRIVATE-mode',
      Cookie: 'cookie=PRIVATE', Referer: 'https://example.invalid/PRIVATE', Authorization: 'Bearer PRIVATE',
    };
    for (const route of [
      '/', '/tasks', '/tasks/*', '/evidence/*', '/reminders', '/reminders/*', '/receipts',
      '/receipts/*', '/compose/*', '/operations/*', '<unknown>',
    ]) {
      const path = route === '<unknown>' ? '/PRIVATE-path' : route.replace('*', opId);
      await request(app, path + '?q=PRIVATE', 403, { headers });
      assert.deepEqual(rejected.at(-1), {
        method: 'GET', route, host_ok: true, reason: 'unknown_fetch_site',
        site: '<other>', mode: '<other>', dest: '<other>',
      });
    }
    assert.doesNotMatch(JSON.stringify(rejected), /PRIVATE|example\.invalid|OP-/);
  });

  await t.test('缺失、重复、别名及错误端口的 Host 一律先拒绝，错误响应区分 HTML 与 JSON', async () => {
    for (const path of ['/', '/health', '/api/agent/briefing?limit=1', '/api/admin/backup']) {
      for (const lines of [[], [validHost, validHost], ['Host: localhost:' + app.port], ['Host: 127.0.0.1:1']]) {
        const response = await raw(app, ['GET ' + path + ' HTTP/1.1', ...lines, 'Expect: unknown']);
        checkRaw(response, 403, path === '/' ? 'text/html' : 'application/json');
        assert.equal(rejected.at(-1).reason, 'invalid_host');
        assert.equal(rejected.at(-1).host_ok, false);
      }
    }
    const invalid = await raw(app, ['TRACE /PRIVATE?body=PRIVATE HTTP/1.1', 'Host: PRIVATE']);
    checkRaw(invalid, 403, 'text/html');
    assert.equal(rejected.at(-1).method, '<other>');
    assert.doesNotMatch(JSON.stringify(rejected), /PRIVATE|localhost|127\.0\.0\.1/);
    // A second Host must still be seen beyond Node's default 2000-header cutoff.
    const many = await raw(app, ['GET /health HTTP/1.1', validHost, ...Array(2000).fill('X: a'), validHost]);
    checkRaw(many, 403, 'application/json');
  });

  await t.test('在 HTTP 解析器拒绝畸形报文时仍然返回安全头并断开', async () => {
    const response = await raw(app, ['GET / HTTP/1.1', validHost, 'Bad\u0001Name: invalid']);
    checkRaw(response, 400);
    assert.match(response, /\r\nContent-Length: 0\r\n\r\n$/i);
  });

  await t.test('Expect 必须为单值 100-continue，鉴权、同源、类型或长度失败时不发中间响应', async () => {
    const op = issueOpId(app.epochGen);
    const machine = 'POST /api/agent/operations/' + op + ' HTTP/1.1';
    const webPost = 'POST /operations/' + op + ' HTTP/1.1';
    const backup = 'POST /api/admin/backup HTTP/1.1';
    const auth = 'Authorization: ' + app.auth.zhizhou.Authorization;
    const admin = 'Authorization: ' + app.auth.backup.Authorization;
    const form = 'Content-Type: application/x-www-form-urlencoded';
    const same = ['Origin: ' + app.url, 'Sec-Fetch-Site: same-origin'];
    const json = 'Content-Type: application/json';
    for (const start of [machine, webPost, backup, 'GET /health HTTP/1.1']) {
      for (const expect of [['unknown'], [''], ['100-continue, unknown'], ['100-continue', '100-continue']]) {
        const response = await raw(app, [start, validHost, ...expect.map(value => 'Expect: ' + value)]);
        checkRaw(response, 417, start === webPost ? 'text/html' : 'application/json');
      }
    }
    const over = HTTP_MAX_BODY_BYTES + 1;
    for (const [start, headers, status, length = 2] of [
      [machine, [json], 401], [machine, [auth, auth, json], 401], [machine, [admin, json], 403],
      [machine, [auth, json, 'Origin:'], 403], [machine, [auth, form], 415], [machine, [auth, json], 413, over],
      [backup, [auth, json], 403], [backup, [admin, form], 415], [backup, [admin, json], 413, over],
      [webPost, [form], 403], [webPost, ['Origin: null', 'Sec-Fetch-Site: same-origin', form], 403],
      [webPost, [...same, json], 415], [webPost, [...same, form], 413, over],
    ]) {
      const response = await raw(app, [
        start, validHost, ...headers, 'Expect: 100-continue', 'Content-Length: ' + length,
      ]);
      checkRaw(response, status, start === webPost ? 'text/html' : 'application/json');
      assert.doesNotMatch(response, /100 Continue/);
    }
    for (const [start, headers] of [[machine, [auth, json]], [webPost, [...same, form]]]) {
      const response = await raw(app, [
        start, validHost, ...headers, 'Expect: 100-Continue', 'Content-Length: 2',
      ], '{}');
      assert.match(response, /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 400 /);
    }
  });
});

async function assertUnlocked(dataDir) {
  const lock = await acquireDirectoryLock(dataDir);
  await lock.release();
}

test('参数越界拒启，端口冲突先于目录访问，另一个端口仍受数据目录锁约束', async t => {
  const app = await running(t);
  const missing = join(app.homeDir, 'not-initialized');
  for (const options of [
    { port: 80 }, { port: -1 }, { port: 65536 }, { port: 1024.5 }, { port: '4410' },
    { shutdownGraceMs: -1 }, { shutdownGraceMs: 60_001 }, { shutdownGraceMs: 1.5 },
    { maxBodyBytes: -1 }, { maxBodyBytes: Number.MAX_SAFE_INTEGER + 1 }, { maxBodyBytes: 0.5 },
    { publishWaitMs: -1 }, { publishWaitMs: Infinity }, { publishWaitMs: 2 ** 31 },
    { keepBriefings: 0 }, { keepBriefings: 0.5 }, { dataDir: ' ' },
  ]) {
    await assert.rejects(app.makeServer(options).start(), RangeError);
  }
  for (const host of ['0.0.0.0', 'localhost', '::1', '127.0.0.2']) {
    await assert.rejects(app.makeServer({ host }).start(), /127\.0\.0\.1/);
  }
  const busy = app.makeServer({ port: app.port, dataDir: missing });
  await assert.rejects(busy.start(), { code: 'EADDRINUSE' });
  assert.equal(busy.getAddress(), null);
  await assert.rejects(app.makeServer({ dataDir: missing }).start(), { code: 'DATA_DIR_MISSING' });
  await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
  await assert.rejects(app.makeServer({ privateDir: missing }).start(), { code: 'EDATADIRLOCKED' });
  assert.equal((await instanceFile(app)).instance_id, app.instanceId);
  assert.equal((await request(app, '/health')).body.instance_id, app.instanceId);
});

test('数据目录或其祖先是联接时，在核心取锁、清理初始化记录和发布摘要前拒启', async t => {
  const app = await fixture(t);
  const { homeDir, dataDir } = app;
  const diagnostic = join(dataDir, '.dragonmailbox.lock');
  const pending = join(dataDir, 'init_pending.json');
  await fs.writeFile(diagnostic, 'original lock');
  await fs.writeFile(pending, 'original pending');
  await fs.unlink(join(dataDir, 'briefings', 'briefing.1.1.json'));
  const database = getGenerationDbPath(dataDir, 1);
  const bytes = await fs.readFile(database);
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  const alias = join(homeDir, 'alias');
  const ancestor = homeDir + '-link';
  await fs.symlink(dataDir, alias, kind);
  await fs.symlink(homeDir, ancestor, kind);
  try {
    for (const path of [alias, join(ancestor, 'data')]) {
      await assert.rejects(app.makeServer({ dataDir: path }).start(), { code: 'ERR_UNSAFE_ACL' });
      assert.equal(await fs.readFile(diagnostic, 'utf8'), 'original lock');
      assert.equal(await fs.readFile(pending, 'utf8'), 'original pending');
      assert.deepEqual(await fs.readdir(join(dataDir, 'briefings')), []);
      assert.deepEqual(await fs.readFile(database), bytes);
      await assert.rejects(fs.stat(app.instancePath), { code: 'ENOENT' });
    }
  } finally {
    await fs.unlink(ancestor);
  }
});

test('覆盖数据目录时仍持有原私钥目录锁，停服后允许轮换', async t => {
  const app = await fixture(t);
  const other = resolveHomeLayout(join(app.homeDir, 'other'));
  await ensureSecureHomeDirectories(other, { create: true });
  await initDatabase(other);
  const server = app.makeServer({ homeDir: app.homeDir, dataDir: other.dataDir });
  await server.start();
  const original = await fs.readFile(app.keyPaths.codex);
  await assertUnlocked(app.dataDir);
  await assert.rejects(rotateKeys({ homeDir: app.homeDir }), { code: 'EDATADIRLOCKED' });
  assert.deepEqual(await fs.readFile(app.keyPaths.codex), original);
  await assertUnlocked(app.dataDir);
  await server.close();
  await rotateKeys({ homeDir: app.homeDir, targets: ['codex'] });
  assert.notDeepEqual(await fs.readFile(app.keyPaths.codex), original);
});

test('持锁读取密钥，发布前拒收业务，密钥或原子发布失败后原端口与锁可重用', async t => {
  const app = await fixture(t);
  const listener = net.createServer();
  listener.listen(0, host);
  await once(listener, 'listening');
  const { port } = listener.address();
  await listener[Symbol.asyncDispose]();
  const server = app.makeServer({ port });
  const key = await fs.readFile(app.keyPaths.backup);
  await fs.writeFile(app.keyPaths.backup, 'invalid');
  // Probe the real listener at the final key read without relying on ACL validation speed.
  const open = fs.open;
  let probed = false;
  const probe = t.mock.method(fs, 'open', async (path, ...args) => {
    if (path === app.keyPaths.backup) {
      await assert.rejects(assertUnlocked(app.dataDir), { code: 'EDATADIRLOCKED' });
      await assert.rejects(fs.stat(app.instancePath), { code: 'ENOENT' });
      assert.equal(server.getAddress(), null);
      for (const target of ['/health', '/api/agent/briefing']) {
        const res = await request({ port }, target, 503);
        assert.equal(res.body.error.code, 'MAILBOX_STARTING');
        assert.equal(res.headers.connection, 'close');
      }
      await web({ port }, '/', 503);
      probed = true;
    }
    return open(path, ...args);
  });
  await assert.rejects(server.start(), { code: 'ERR_INVALID_KEY' });
  probe.mock.restore();
  assert.equal(probed, true);
  assert.equal(server.getInstanceInfo(), null);
  await assert.rejects(fs.stat(app.instancePath), { code: 'ENOENT' });
  await assertUnlocked(app.dataDir);
  await fs.writeFile(app.keyPaths.backup, key);

  // A directory at the destination makes the final rename fail even with full access.
  await fs.mkdir(app.instancePath);
  await assert.rejects(server.start(), { syscall: 'rename' });
  assert.equal(server.getAddress(), null);
  assert.deepEqual(await fs.readdir(app.runtimeDir), ['instance.json']);
  await assertUnlocked(app.dataDir);
  await fs.rmdir(app.instancePath);
  const ready = await server.start();
  assert.equal(ready.port, port);
  assert.equal((await instanceFile(app)).instance_id, ready.instanceId);
  await fs.unlink(app.instancePath);
  await server.close();
  await assertUnlocked(app.dataDir);
});

test('目录覆盖重新派生密钥与实例路径，启动停服串行，保留其他实例发布的文件', async t => {
  const app = await fixture(t);
  const empty = join(app.homeDir, 'empty');
  await fs.mkdir(empty);
  const server = app.makeServer({
    homeDir: empty, dataDir: app.dataDir, privateDir: app.privateDir, runtimeDir: app.runtimeDir,
  });
  const firstReady = server.start().then(address => ({ ...address, secret: server.getInstanceInfo().handshake_secret }));
  const [first, , second] = await Promise.all([firstReady, server.close(), server.start()]);
  assert.notEqual(first.instanceId, second.instanceId);
  assert.notEqual(first.secret, server.getInstanceInfo().handshake_secret);
  assert.equal(first.activationId, second.activationId);
  assert.equal((await instanceFile(app)).instance_id, second.instanceId);
  assert.equal((await agentGet({ ...app, ...second }, 'codex', 'briefing')).activation_id, second.activationId);
  assert.deepEqual(await fs.readdir(empty), []);
  const replacement = { ...await instanceFile(app), instance_id: first.instanceId };
  await fs.writeFile(app.instancePath, JSON.stringify(replacement));
  await server.close();
  assert.deepEqual(await instanceFile(app), replacement);
  await assertUnlocked(app.dataDir);
});

test('缺库与损坏时持锁降级，健康、历史快照、机器与备份接口均反映只读故障', async t => {
  const app = await fixture(t);
  const { server, dataDir, initial } = app;
  const mailbox = await openMailbox({ dataDir });
  try {
    await mailbox.applyOperation({ actor: 'xiaolong', channel: 'web' }, {
      ...draft, op_id: issueOpId(initial.epochGen), epoch_gen: initial.epochGen, action: 'create_task',
    });
  } finally {
    await mailbox.close();
  }
  const path = getGenerationDbPath(dataDir, initial.epochGen);
  await fs.unlink(path);
  for (const code of ['ERR_DB_MISSING', 'ERR_DB_CORRUPT']) {
    if (code === 'ERR_DB_CORRUPT') await fs.writeFile(path, 'invalid sqlite content');
    const address = await server.start();
    const identity = instanceIdentity(app, address, false);
    const file = await instanceFile(app);
    assert.equal(new Date(file.started_at).toISOString(), file.started_at);
    assert.deepEqual(file, { ...identity, started_at: file.started_at, handshake_secret: file.handshake_secret });
    assert.equal(address.epochGen, null);
    assert.equal(address.activationId, null);
    await assert.rejects(app.makeServer().start(), { code: 'EDATADIRLOCKED' });
    const health = (await request(address, '/health', 503)).body;
    assert.match(health.fault_message, /数据库/);
    assert.deepEqual(health, { ...identity, fault_code: code, fault_message: health.fault_message });
    await verifyHealthChallenge(address, file, health, 503);
    const home = (await web(address, '/', 503)).body;
    for (const value of [code, health.fault_message, '只读降级模式', '此后变化未知', draft.title]) {
      assert.ok(home.includes(value), value);
    }
    assert.doesNotMatch(home, /<form|<button|\/compose\/|\/operations\/|dragon-http-/);
    await web(address, '/tasks', 503);
    for (const [path, method, headers] of [
      ['/api/agent/briefing', 'GET', app.auth.zhizhou],
      ['/api/agent/operations/' + issueOpId(1), 'POST', app.auth.codex],
      ['/api/admin/backup', 'POST', app.auth.backup],
    ]) {
      const { body } = await request(address, path, 503, { headers, method });
      assert.equal(body.error.code, 'MAILBOX_DEGRADED');
      assert.equal(body.error.fault_code, code);
      assert.equal(body.error.fault_message, health.fault_message);
    }
    await server.close();
    await assert.rejects(fs.stat(app.instancePath), { code: 'ENOENT' });
    await assertUnlocked(dataDir);
    if (code === 'ERR_DB_MISSING') await assert.rejects(fs.stat(path), { code: 'ENOENT' });
    else assert.equal(await fs.readFile(path, 'utf8'), 'invalid sqlite content');
  }
});

function hiddenFields(html) {
  const fields = {};
  for (const [, name, value] of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields[name] = value.replaceAll('&amp;', '&');
  }
  assert.ok(html.includes('<form method="POST" action="/operations/' + fields.op_id + '">'));
  assert.match(fields.csrf_token, /^[0-9a-f]{64}$/);
  return fields;
}

async function compose(app, link = '/compose/new?action=create_task') {
  const { headers } = await web(app, link, 303);
  const page = await web(app, headers.location);
  const fields = hiddenFields(page.body);
  assert.equal(fields.activation_id, app.activationId);
  assert.equal(fields.epoch_gen, String(app.epochGen));
  assert.equal(headers.location.split('?')[0], '/compose/' + fields.op_id);
  return fields;
}

function submit(app, fields, expected = 303, overrides = {}) {
  return request(app, '/operations/' + fields.op_id, expected, {
    method: 'POST', body: new URLSearchParams(fields).toString(),
    headers: {
      Origin: app.url, 'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/x-www-form-urlencoded', ...overrides,
    },
  });
}

// Pause after the server has accepted the headers, before the whole form arrives.
async function pendingForm(t, app, fields) {
  const socket = connect(app);
  t.after(() => socket.destroy());
  const body = new URLSearchParams(fields).toString();
  socket.write([
    'POST /operations/' + fields.op_id + ' HTTP/1.1', 'Host: ' + host + ':' + app.port,
    'Origin: ' + app.url, 'Sec-Fetch-Site: same-origin', 'Content-Type: application/x-www-form-urlencoded',
    'Expect: 100-continue', 'Content-Length: ' + Buffer.byteLength(body), '', '',
  ].join('\r\n'));
  const [interim] = await once(socket, 'data');
  assert.equal(interim.toString(), 'HTTP/1.1 100 Continue\r\n\r\n');
  return { socket, body };
}

test('Web 正文尚未收齐时断连不写入，提交后在 303 前断连可凭原编号核对和重试', async t => {
  const committed = Promise.withResolvers();
  let calls = 0;
  const app = await running(t, {
    _afterCommitHook(info) {
      calls++;
      committed.resolve(info);
      return once(info.signal, 'abort');
    },
  });
  const form = { ...await compose(app), ...draft };
  const receipt = '/receipts/' + form.op_id;
  const incomplete = await pendingForm(t, app, form);
  const disconnected = once(incomplete.socket, 'close');
  incomplete.socket.write(incomplete.body.slice(0, -1), () => incomplete.socket.destroy());
  await disconnected;
  await web(app, receipt, 404);
  assert.equal((await agentGet(app, 'codex', 'tasks')).items.length, 0);
  assert.equal(calls, 0);

  const { socket, body } = await pendingForm(t, app, form);
  socket.write(body);
  const info = await Promise.race([committed.promise, once(socket, 'data')]);
  assert.equal(info.opId, form.op_id);
  assert.equal(info.signal.aborted, false);
  await web(app, receipt);
  const aborted = once(info.signal, 'abort', { signal: AbortSignal.timeout(5000) });
  socket.destroy();
  await aborted;
  const retry = await submit(app, form);
  assert.equal(retry.headers.location.split('?')[0], receipt);
  assert.match(retry.headers.location, /dedup=1/);
  assert.equal(calls, 1);
  await submit(app, { ...form, title: '同号不同内容' }, 409);
  const briefing = await agentGet(app, 'zhizhou', 'briefing');
  assert.equal(briefing.commit_seq, info.commitSeq);
  assert.deepEqual(briefing.views.recent_receipts.map(item => item.op_id), [form.op_id]);
  assert.equal((await agentGet(app, 'codex', 'tasks')).items.length, 1);
});

test('停服中止阻塞的提交钩子，有界关闭预连接和未发完的正文，保留已提交回执', async t => {
  const committed = Promise.withResolvers();
  const app = await running(t, {
    shutdownGraceMs: 350,
    _afterCommitHook(info) {
      committed.resolve(info);
      return new Promise(() => {});
    },
  });
  const preconnect = connect(app);
  t.after(() => preconnect.destroy());
  await once(preconnect, 'connect');
  preconnect.on('error', () => {});
  const idleClosed = new Promise(resolve => preconnect.once('close', resolve));
  const stalled = await pendingForm(t, app, { ...await compose(app), ...draft });
  stalled.socket.on('error', () => {});
  const stalledClosed = new Promise(resolve => stalled.socket.once('close', resolve));
  const form = { ...await compose(app), ...draft };
  const pending = submit(app, form);
  const info = await Promise.race([committed.promise, pending]);
  assert.equal(info.opId, form.op_id);
  const time = performance.now();
  await Promise.all([app.server.close(), app.server.close(), pending, idleClosed, stalledClosed]);
  assert.ok(performance.now() - time < 3000, '不应等待 15 秒正文超时或无限期等待钩子');
  assert.equal(info.signal.aborted, true);
  await assert.rejects(fs.stat(app.instancePath), { code: 'ENOENT' });
  const reopened = await openMailbox({ dataDir: app.dataDir });
  try {
    const ctx = { actor: 'xiaolong', channel: 'web' };
    assert.equal(reopened.getReceipt(ctx, form.op_id).receipt.commit_seq, info.commitSeq);
    assert.equal(reopened.listReceipts(ctx).items.length, 1);
  } finally {
    await reopened.close();
  }
});

test('正式 Web 入口限制同源、请求体、激活身份和 CSRF，轮换后仅允许安全回填', async t => {
  const app = await running(t, { maxBodyBytes: 1024 });
  const form = { ...await compose(app), ...draft };
  for (const headers of [
    { Origin: 'null' }, { Origin: 'http://127.0.0.1:1' }, { 'Sec-Fetch-Site': 'cross-site' },
    { 'Sec-Fetch-Site': 'none' }, { Host: 'localhost:' + app.port },
  ]) {
    const denied = await submit(app, form, 403, headers);
    checkGenericForbidden(denied.body);
    assert.ok(!denied.body.includes(draft.title));
  }
  await submit(app, form, 415, { 'Content-Type': 'application/json' });
  const large = { ...form, requirement: '字'.repeat(1024) };
  await submit(app, large, 413);
  await submit(app, large, 413, { 'Transfer-Encoding': 'chunked' });
  const missing = await submit(app, { ...form, csrf_token: '' }, 403);
  checkGenericForbidden(missing.body);
  assert.doesNotMatch(missing.body, /<form|表单令牌已失效/);
  for (const conflict of [{ activation_id: 'other' }, { epoch_gen: '2' }]) {
    const mismatch = await submit(app, { ...form, ...conflict }, 409);
    assert.doesNotMatch(mismatch.body, /<form|表单令牌已失效/);
  }
  app.server.rotateCsrfSecret();
  const expired = await submit(app, { ...form, requirement: 'password=PrivateExampleForRefill123' }, 403);
  assert.match(expired.body, /表单令牌已失效/);
  assert.doesNotMatch(expired.body, /PrivateExampleForRefill123/);
  const fresh = hiddenFields(expired.body);
  assert.equal(fresh.op_id, form.op_id);
  assert.notEqual(fresh.csrf_token, form.csrf_token);
  await web(app, '/receipts/' + form.op_id, 404);
  await submit(app, { ...form, ...fresh });
  const prior = await submit(app, form, 403);
  assert.match(prior.body, /已提交/);
  assert.doesNotMatch(prior.body, /<form/);
  const { items } = await agentGet(app, 'codex', 'tasks');
  assert.equal(items.length, 1);
  assert.equal((await agentGet(app, 'codex', 'tasks/' + items[0].task_id)).task.requirement, draft.requirement);
});

function actionLink(html, action) {
  for (const [, href] of html.matchAll(/href="(\/compose\/new\?[^"]+)"/g)) {
    const link = href.replaceAll('&amp;', '&');
    if (new URLSearchParams(link.split('?')[1]).get('action') === action) return link;
  }
  assert.fail('缺少操作入口 ' + action);
}

async function webOperation(app, form) {
  const { headers } = await submit(app, form);
  assert.equal(headers.location.split('?')[0], '/receipts/' + form.op_id);
  const { body } = await web(app, headers.location);
  assert.ok(body.includes(form.op_id));
  return body;
}

async function machineOperation(app, actor, action, values) {
  const op_id = issueOpId(app.epochGen);
  const { body } = await request(app, '/api/agent/operations/' + op_id, 200, {
    method: 'POST', headers: { ...app.auth[actor], 'Content-Type': 'application/json' },
    body: JSON.stringify({ op_id, epoch_gen: app.epochGen, action, ...values }),
  });
  assert.equal(body.deduplicated, false);
  assert.equal(body.receipt.op_id, op_id);
  assert.equal(body.receipt.actor, actor);
  assert.equal(body.receipt.channel, 'machine');
  assert.equal(body.receipt.action, action);
  return { ...body.result, op_id };
}

test('小龙 Web 建单 → 纸舟开工、传证与交付 → Codex 独立复核 → 小龙验收 → 独立凭据在线备份', async t => {
  const app = await running(t);
  const home = await web(app, '/');
  const create = await compose(app, actionLink(home.body, 'create_task'));
  const created = await webOperation(app, { ...create, ...draft });
  const task_id = created.match(/href="\/tasks\/([^"]+)"/)?.[1];
  assert.ok(task_id);
  const { task } = await agentGet(app, 'zhizhou', 'tasks/' + task_id);
  assert.equal(task.title, draft.title);
  assert.equal(task.assignee, 'zhizhou');
  assert.equal(task.status, 'open');
  const work = await machineOperation(app, 'zhizhou', 'start_work', { task_id, work_rev: task.work_rev });
  assert.equal(work.status, 'in_progress');
  const target_ref = '验收环境 A';
  const content = '所有入口已通过，<外部核验结果>';
  const evidence = await machineOperation(app, 'zhizhou', 'add_evidence', {
    task_id, criteria_rev: work.criteria_rev, criteria_ref: draft.acceptance_criteria, target_ref,
    origin_path: 'checks/report.txt', content, truncated: false,
  });
  const evidence_ids = [evidence.evidence_id];
  const delivery = await machineOperation(app, 'zhizhou', 'deliver', {
    task_id, work_rev: work.work_rev, criteria_rev: work.criteria_rev, evidence_ids, target_ref, body: '请独立复测',
  });
  assert.equal(delivery.status, 'ready_for_review');
  const item = await agentGet(app, 'codex', 'evidence/' + evidence.evidence_id);
  assert.equal(item.content, content);
  assert.equal(item.observed_by, 'zhizhou');
  assert.equal(item.untrusted, true);
  const verification = await machineOperation(app, 'codex', 'reverify', {
    task_id, criteria_rev: delivery.criteria_rev, delivery_event_id: delivery.delivery_event_id,
    target_ref, result: 'pass', body: '独立复测通过',
  });
  assert.equal(verification.is_independent, true);
  assert.equal(verification.result, 'pass');
  const review = await web(app, '/tasks/' + task_id);
  assert.ok(review.body.includes('href="/evidence/' + evidence.evidence_id + '"'));
  assert.doesNotMatch(review.body, /外部核验结果/);
  const preview = await web(app, '/evidence/' + evidence.evidence_id);
  assert.match(preview.body, /&lt;外部核验结果&gt;/);
  assert.doesNotMatch(preview.body, /<form|<button/);
  const accept = await compose(app, actionLink(review.body, 'accept'));
  assert.equal(accept.task_id, task_id);
  assert.equal(accept.delivery_event_id, delivery.delivery_event_id);
  assert.equal(accept.review_rev, String(verification.review_rev));
  assert.match(await webOperation(app, { ...accept, body: '验收通过' }), /<dd>accepted<\/dd>/);

  const detail = await agentGet(app, 'zhizhou', 'tasks/' + task_id);
  assert.equal(detail.task.status, 'accepted');
  assert.deepEqual(detail.events.map(event => [event.kind, event.actor, event.channel]), [
    ['task_created', 'xiaolong', 'web'], ['work_started', 'zhizhou', 'machine'],
    ['evidence_added', 'zhizhou', 'machine'], ['delivery', 'zhizhou', 'machine'],
    ['reverified', 'codex', 'machine'], ['accepted', 'xiaolong', 'web'],
  ]);
  const briefing = await agentGet(app, 'codex', 'briefing');
  const [completed] = briefing.views.recent_completed;
  assert.equal(completed.task_id, task_id);
  assert.equal(completed.is_independent, true);
  assert.equal(completed.observed_by, 'codex');
  assert.equal(completed.verification_result, 'pass');
  assert.deepEqual(completed.evidence_ids, evidence_ids);
  assert.equal(briefing.commit_seq, app.initial.commitSeq + 6);
  assert.deepEqual((await agentGet(app, 'zhizhou', 'receipts')).items.map(r => r.op_id),
    [delivery.op_id, evidence.op_id, work.op_id]);
  assert.equal((await agentGet(app, 'codex', 'receipts/' + verification.op_id)).status, 'found');
  assert.equal((await agentGet(app, 'codex', 'receipts/' + delivery.op_id, 404)).status, 'not_found');
  await web(app, '/receipts/' + verification.op_id, 404);

  await agentGet(app, 'backup', 'briefing', 403);
  for (const headers of [app.auth.zhizhou, app.auth.codex]) {
    await request(app, '/api/admin/backup', 403, { method: 'POST', headers });
  }
  const { body: backup } = await request(app, '/api/admin/backup', 200, {
    method: 'POST', headers: app.auth.backup,
  });
  assert.deepEqual(Object.keys(backup).sort(),
    ['activation_id', 'backup_id', 'commit_seq', 'created_at', 'epoch_gen', 'sha256']);
  assert.equal(backup.epoch_gen, app.epochGen);
  assert.equal(backup.activation_id, app.activationId);
  assert.equal(backup.commit_seq, briefing.commit_seq);
  assert.match(backup.sha256, /^[0-9a-f]{64}$/);
  const base = join(app.dataDir, 'backups', 'backup.' + backup.backup_id);
  const manifest = JSON.parse(await fs.readFile(base + '.json', 'utf8'));
  assert.equal(manifest.sha256, backup.sha256);
  assert.equal(manifest.integrity_check, 'ok');
  assert.ok((await fs.stat(base + '.db')).size > 0);
});

test('停服宽限期内，已有 Keep-Alive 连接上的后续健康检查和业务请求只能收到 503', async t => {
  const app = await running(t, { shutdownGraceMs: 1500 });
  const form = { ...await compose(app), ...draft };
  const requests = [
    ['GET /health HTTP/1.1'],
    ['POST /api/admin/backup HTTP/1.1', 'Authorization: ' + app.auth.backup.Authorization, 'Content-Length: 0'],
    ['GET /api/agent/briefing HTTP/1.1', 'Authorization: ' + app.auth.zhizhou.Authorization],
  ];
  const pending = await Promise.all(requests.map(() => pendingForm(t, app, form)));
  const closing = app.server.close();
  await Promise.all(pending.map(async ({ socket, body }, i) => {
    // Complete the original request and pipeline a second one on the very same socket.
    const response = text(socket);
    socket.write(body + [...requests[i], 'Host: ' + host + ':' + app.port, '', ''].join('\r\n'));
    const replies = (await response).split(/(?=HTTP\/1\.1 )/);
    assert.equal(replies.length, 2, requests[i][0] + ' ' + replies[0].slice(0, 500));
    assert.match(replies[0], /^HTTP\/1\.1 503 /);
    checkRaw(replies[1], 503, 'application/json');
    assert.match(replies[1], /"code":"MAILBOX_CLOSING"/);
  }));
  await closing;
  const reopened = await openMailbox({ dataDir: app.dataDir });
  try {
    assert.equal(reopened.listReceipts({ actor: 'xiaolong', channel: 'web' }).items.length, 0);
  } finally {
    await reopened.close();
  }
});
