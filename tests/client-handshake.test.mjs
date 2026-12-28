import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMailboxClient, MailboxClientError } from '../src/channels/client.mjs';
import { ensureSecureHomeDirectories, initKeys, writeSecureRuntimeFile } from '../src/channels/keys.mjs';
import { createServer } from '../src/channels/server.mjs';
import { getGenerationDbPath } from '../src/core/database.mjs';
import { initDatabase, openMailbox } from '../src/core/mailbox-core.mjs';
import { resolveHomeLayout } from '../src/shared/home.mjs';
import { issueOpId, parseOpId } from '../src/shared/protocol.mjs';

async function temporaryHome(t) {
  const homeDir = await fs.mkdtemp(join(tmpdir(), 'dragon-client-'));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true, maxRetries: 5 }));
  return resolveHomeLayout(homeDir);
}

function identity(port) {
  return {
    service: 'DragonMailbox', protocol_version: 2, instance_id: 'test-instance', pid: process.pid,
    port, status: 'ok', writable: true, epoch_gen: 2, activation_id: 'test-activation',
  };
}

const stubSecret = randomBytes(32).toString('hex');

function signedHealth(req, health) {
  const challenge = req.headers['x-dragonmailbox-challenge'];
  assert.match(challenge, /^[a-f0-9]{32}$/);
  const { instance_id, pid, port, status, epoch_gen, activation_id } = health;
  const challenge_proof = createHmac('sha256', stubSecret).update(JSON.stringify([
    instance_id, String(pid), String(port), status, String(epoch_gen ?? ''), String(activation_id ?? ''), challenge,
  ])).digest('hex');
  return { ...health, challenge_proof };
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    if (server.listening) return server[Symbol.asyncDispose]();
  });
  return server.address().port;
}

test('独立进程导入客户端和读取离线摘要都不加载服务端、核心或 SQLite', async t => {
  const { homeDir } = await temporaryHome(t);
  const url = new URL('../src/channels/client.mjs', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(name, context, next) {
        const result = next(name, context);
        if (result.url === 'node:sqlite' || result.url.includes('/src/core/')
            || result.url.endsWith('/src/channels/server.mjs')) throw Error(result.url);
        return result;
      },
    });
    const { createMailboxClient } = await import(${JSON.stringify(url)});
    const client = createMailboxClient({ homeDir: ${JSON.stringify(homeDir)} });
    const result = await client.briefing();
    if (result.source !== 'offline_briefing') throw Error('Expected offline fallback');
  `]);
});

test('匿名健康检查与准备操作各用一条无凭据的回环连接', async t => {
  const layout = await temporaryHome(t);
  await ensureSecureHomeDirectories(layout, { create: true });
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req);
    res.end(JSON.stringify(signedHealth(req, health)));
  });
  const health = identity(await listen(t, server));
  await writeSecureRuntimeFile(layout, JSON.stringify({
    ...health, handshake_secret: stubSecret, host: 'invalid.example', url: 'http://invalid.example/', keyPath: 'ignore',
  }));
  const client = createMailboxClient({ homeDir: layout.homeDir });
  assert.deepEqual(await client.health(), { status: 'ok', health });
  const prepared = await client.prepareOp();
  assert.equal(parseOpId(prepared.op_id).epochGen, health.epoch_gen);
  assert.deepEqual(prepared, {
    op_id: prepared.op_id, epoch_gen: health.epoch_gen, activation_id: health.activation_id,
  });
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0].headers['x-dragonmailbox-challenge'], requests[1].headers['x-dragonmailbox-challenge']);
  assert.notEqual(requests[0].socket, requests[1].socket);
  for (const req of requests) {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/health');
    assert.equal(req.headers.host, '127.0.0.1:' + health.port);
    assert.equal(req.headers.connection, 'keep-alive');
    assert.equal(req.headers.authorization, undefined);
  }
});

test('真实信箱的在线摘要、认证失败、停服和持锁降级', async t => {
  const layout = await temporaryHome(t);
  const { homeDir, dataDir, keyPaths } = layout;
  await initKeys(layout);
  await initDatabase({ dataDir });
  const server = createServer({ homeDir, port: 0 });
  const client = createMailboxClient({ homeDir, actor: 'codex' });
  const anonymous = createMailboxClient({ homeDir });
  try {
    const { instanceId, activationId } = await server.start();
    const { status, health } = await client.health();
    assert.equal(status, 'ok');
    assert.equal(health.instance_id, instanceId);
    assert.equal(health.activation_id, activationId);
    const online = await client.briefing();
    assert.equal(online.source, 'online');
    assert.equal(online.briefing.activation_id, activationId);

    const wrongRole = createMailboxClient({ homeDir, actor: 'zhizhou', keyPath: keyPaths.backup });
    await assert.rejects(wrongRole.briefing(), { statusCode: 403, code: 'FORBIDDEN' });
    const original = await fs.readFile(keyPaths.codex);
    try {
      await fs.writeFile(keyPaths.codex, randomBytes(32).toString('hex'));
      await assert.rejects(client.briefing(), { statusCode: 401, code: 'UNAUTHORIZED' });
    } finally {
      await fs.writeFile(keyPaths.codex, original);
    }

    const info = server.getInstanceInfo();
    await server.close();
    await assert.rejects(client.briefing({ fallbackOffline: false }), { code: 'MAILBOX_OFFLINE' });
    const offline = await anonymous.briefing();
    assert.equal(offline.source, 'offline_briefing');
    assert.equal(offline.reason, 'MAILBOX_OFFLINE');
    assert.match(offline.notice, /此后变化未知。当前服务离线/);
    assert.equal(offline.briefing.activation_id, activationId);
    assert.ok(!('filePath' in offline));
    await writeSecureRuntimeFile(layout, JSON.stringify(info));
    await assert.rejects(client.health(), { code: 'MAILBOX_OFFLINE' });
    assert.equal((await client.briefing()).source, 'offline_briefing');

    const db = getGenerationDbPath(dataDir, 1);
    await fs.rename(db, db + '.missing');
    await server.start();
    const degraded = await client.health();
    assert.equal(degraded.status, 'degraded');
    assert.equal(degraded.health.fault_code, 'ERR_DB_MISSING');
    for (const attempt of [() => client.prepareOp(), () => client.briefing({ fallbackOffline: false })]) {
      await assert.rejects(attempt(), {
        name: 'MailboxClientError', statusCode: 503, code: 'MAILBOX_DEGRADED',
        faultCode: 'ERR_DB_MISSING', faultMessage: degraded.health.fault_message,
      });
    }
    const snapshot = await client.briefing();
    assert.equal(snapshot.source, 'degraded_briefing');
    assert.equal(snapshot.reason, 'MAILBOX_DEGRADED');
    assert.equal(snapshot.fault_code, 'ERR_DB_MISSING');
    assert.equal(snapshot.fault_message, degraded.health.fault_message);
    assert.match(snapshot.notice, /此后变化未知。当前服务处于只读降级模式/);
    assert.deepEqual(snapshot.briefing, offline.briefing);
  } finally {
    await server.close();
  }
});

test('连接前拒绝非法身份、缺失操作号、代次冲突、伪造身份和非机器动作', async t => {
  const { homeDir } = await temporaryHome(t);
  for (const actor of ['xiaolong', 'admin', '', null]) {
    assert.throws(() => createMailboxClient({ actor, homeDir }), { code: 'INVALID_ACTOR' });
  }
  const anonymous = createMailboxClient({ homeDir });
  await assert.rejects(anonymous.listTasks(), { code: 'FORBIDDEN' });
  await assert.rejects(anonymous.triggerOnlineBackup(), { code: 'FORBIDDEN' });
  const offline = await anonymous.briefing();
  assert.equal(offline.unavailable.reason, 'missing_marker');
  assert.match(offline.notice, /当前服务离线/);
  const client = createMailboxClient({ homeDir, actor: 'codex' });
  const op = { op_id: issueOpId(1), epoch_gen: 1, action: 'comment', task_id: 't', body: '正文' };
  for (const [input, code] of [
    [null, 'INVALID_OPERATION'], [[], 'INVALID_OPERATION'], [{}, 'INVALID_OP_ID'],
    [{ ...op, op_id: 'invalid' }, 'INVALID_OP_ID'], [{ ...op, epoch_gen: 2 }, 'EPOCH_MISMATCH'],
    [{ ...op, actor: undefined }, 'INVALID_OPERATION'], [{ ...op, channel: 'machine' }, 'INVALID_OPERATION'],
    [{ ...op, action: 'accept' }, 'FORBIDDEN'],
  ]) {
    await assert.rejects(client.applyOp(input), { name: 'MailboxClientError', code });
  }
});

async function seedTasks(dataDir) {
  await initDatabase({ dataDir, epochGen: 2 });
  const box = await openMailbox({ dataDir });
  try {
    const ids = [];
    for (const title of ['甲', '乙']) {
      const { result } = await box.applyOperation({ actor: 'xiaolong', channel: 'web' }, {
        action: 'create_task', op_id: issueOpId(2), epoch_gen: 2, title, assignee: 'codex',
        requirement: '核对', acceptance_criteria: '读写成功',
      });
      ids.push(result.task_id);
    }
    return ids;
  } finally {
    await box.close();
  }
}

test('真实机器 API 与备份', async suite => {
  const layout = await temporaryHome(suite);
  const { homeDir } = layout;
  await initKeys(layout);
  const ids = await seedTasks(layout.dataDir);
  const server = createServer({ homeDir, port: 0 });
  const client = createMailboxClient({ homeDir, actor: 'codex' });
  try {
    await server.start();
    await suite.test('任务按游标翻页，详情和结构化错误原样保留', async () => {
      const first = await client.listTasks({ limit: 1 });
      assert.ok(first.next_after);
      const second = await client.listTasks({ after: first.next_after, limit: 1 });
      assert.equal(second.next_after, null);
      assert.deepEqual([...first.items, ...second.items].map(item => item.task_id).sort(), ids.toSorted());
      assert.equal((await client.getTask(ids[0])).task.title, '甲');
      await assert.rejects(client.getTask('missing'), {
        code: 'TASK_NOT_FOUND', statusCode: 404, message: '任务不存在。',
      });
      await assert.rejects(client.getEvidence('missing'), { code: 'EVIDENCE_NOT_FOUND', statusCode: 404 });
      await assert.rejects(client.listTasks({ after: 'bad&limit=1' }), { code: 'INVALID_CURSOR', statusCode: 400 });
    });
    await suite.test('未找到、跨代未知和未来代次回执按原状态返回', async () => {
      for (const [epoch, statusCode, status] of [
        [2, 404, 'not_found'], [1, 409, 'unknown_cross_epoch'], [3, 400, 'invalid_epoch'],
      ]) {
        assert.deepEqual(await client.getReceipt(issueOpId(epoch)), { statusCode, status });
      }
      assert.deepEqual(await client.listReceipts(), { items: [], next_before: null });
      await assert.rejects(client.listReceipts({ before: 0 }), { statusCode: 400, code: 'INVALID_CURSOR' });
    });
    await suite.test('准备不写库，提交原编号，证据保留警告，回执隔离且可翻页', async () => {
      const prepared = await client.prepareOp();
      assert.equal(prepared.activation_id, server.getAddress().activationId);
      assert.equal(prepared.epoch_gen, 2);
      assert.deepEqual((await client.listReceipts()).items, []);
      const comment = { ...prepared, action: 'comment', task_id: ids[0], body: '核对中文正文' };
      const noKey = createMailboxClient({ homeDir, actor: 'codex', keyPath: join(homeDir, 'absent.key') });
      await assert.rejects(noKey.applyOp(comment, { expectedActivationId: 'other' }), {
        code: 'ACTIVATION_MISMATCH', opId: comment.op_id,
      });
      const first = await client.applyOp(comment, { expectedActivationId: prepared.activation_id });
      assert.equal(first.deduplicated, false);
      const receipt = await client.getReceipt(comment.op_id);
      assert.equal(receipt.statusCode, 200);
      assert.equal(receipt.status, 'found');
      assert.equal(receipt.receipt.actor, 'codex');
      assert.equal(receipt.receipt.commit_seq, first.commit_seq);
      const other = createMailboxClient({ homeDir, actor: 'zhizhou' });
      assert.deepEqual(await other.getReceipt(comment.op_id), { status: 'not_found', statusCode: 404 });
      await assert.rejects(client.applyOp({ ...comment, body: '不同内容' }), {
        code: 'OP_CONFLICT', statusCode: 409,
      });
      await assert.rejects(client.applyOp({ ...comment, op_id: issueOpId(2), unexpected: 'x' }), {
        code: 'INVALID_OPERATION', statusCode: 400,
      });

      const evidence = {
        ...await client.prepareOp(), action: 'add_evidence', task_id: ids[0], criteria_rev: 1,
        criteria_ref: '核对', origin_path: 'log', target_ref: 'v1', content: '核验依据',
      };
      const added = await client.applyOp(evidence);
      const detail = await client.getEvidence(added.result.evidence_id);
      assert.equal(detail.content, evidence.content);
      assert.equal(detail.untrusted, true);
      assert.match(detail.warning, /不可信/);
      const recent = await client.listReceipts({ limit: 1 });
      assert.equal(recent.next_before, added.commit_seq);
      assert.deepEqual(recent.items.map(row => row.op_id), [evidence.op_id]);
      const previous = await client.listReceipts({ before: recent.next_before });
      assert.deepEqual(previous.items.map(row => row.op_id), [comment.op_id]);
      assert.equal(previous.next_before, null);
    });
    await suite.test('仅 backup 可触发在线备份，机器接口与备份凭据隔离', async () => {
      const backup = createMailboxClient({ homeDir, actor: 'backup' });
      const manifest = await backup.triggerOnlineBackup();
      assert.deepEqual(Object.keys(manifest).sort(),
        ['activation_id', 'backup_id', 'commit_seq', 'created_at', 'epoch_gen', 'sha256']);
      assert.equal(manifest.activation_id, server.getAddress().activationId);
      assert.match(manifest.sha256, /^[a-f0-9]{64}$/);
      await assert.rejects(backup.listTasks(), { code: 'FORBIDDEN', statusCode: 403 });
      await assert.rejects(client.triggerOnlineBackup(), { code: 'FORBIDDEN', statusCode: 403 });
      const wrongKey = createMailboxClient({ homeDir, actor: 'backup', keyPath: layout.keyPaths.codex });
      await assert.rejects(wrongKey.triggerOnlineBackup(), { code: 'FORBIDDEN', statusCode: 403 });
    });
  } finally {
    await server.close();
  }
});

function assertNoCredentials(requests) {
  const count = requests.reduce((sum, req) => sum + (req.headersDistinct.authorization?.length ?? 0), 0);
  assert.equal(count, 0, '错误服务收到 Authorization');
  assert.ok(requests.every(req => req.url === '/health' && req.method === 'GET'));
}

// 把冲突值放在前面，确保仅保留最后一个同名键的解析器会得到合法响应。
function duplicateMember(payload, key, conflict) {
  return JSON.stringify({ [key]: conflict }).slice(0, -1) + ',' + JSON.stringify(payload).slice(1);
}

async function stub(t, layout, handle, fields) {
  const requests = [];
  const connections = new Set();
  const server = http.createServer((req, res) => {
    requests.push(req);
    handle(req, res, req.url === '/health' ? signedHealth(req, health) : health);
  });
  server.keepAliveTimeout = 30_000;
  server.on('connection', socket => connections.add(socket));
  const health = { ...identity(await listen(t, server)), ...fields };
  await writeSecureRuntimeFile(layout, JSON.stringify({ ...health, handshake_secret: stubSecret }));
  return { requests, connections, health };
}

const degradedFields = { status: 'degraded', writable: false, epoch_gen: null, activation_id: null };
const fault = { fault_code: 'ERR_DB_MISSING', fault_message: '数据库缺失。' };

test('runtime 联接或 instance.json 权限过宽时拒绝连接和离线回退', async t => {
  const layout = await temporaryHome(t);
  await initKeys(layout);
  const client = createMailboxClient({ homeDir: layout.homeDir, actor: 'codex' });
  const { connections } = await stub(t, layout, (req, res, info) => res.end(JSON.stringify(info)));
  const redirected = join(layout.homeDir, 'redirected');
  await fs.rename(layout.runtimeDir, redirected);
  await fs.symlink(redirected, layout.runtimeDir, 'junction');
  const unsafe = error => error.code === 'HANDSHAKE_FAILED' && error.cause?.code === 'ERR_UNSAFE_ACL';
  await assert.rejects(client.briefing(), unsafe);
  await fs.unlink(layout.runtimeDir);
  await fs.rename(redirected, layout.runtimeDir);
  if (process.platform === 'win32') {
    execFileSync('icacls.exe', [layout.instancePath, '/grant', '*S-1-1-0:(R)'], { windowsHide: true });
  } else {
    await fs.chmod(layout.instancePath, 0o644);
  }
  await assert.rejects(client.briefing(), unsafe);
  assert.equal(connections.size, 0);
});

for (const statusCode of [200, 503]) {
  test('重放旧的 ' + statusCode + ' 健康响应时拒绝握手，零凭据、零回退', async t => {
    const layout = await temporaryHome(t);
    await initKeys(layout);
    const client = createMailboxClient({ homeDir: layout.homeDir, actor: 'codex' });
    let replay;
    const { requests } = await stub(t, layout, (req, res, health) => {
      replay ??= JSON.stringify(health);
      res.writeHead(statusCode).end(replay);
    }, statusCode === 503 ? { ...degradedFields, ...fault } : {});
    assert.equal((await client.health()).status, statusCode === 503 ? 'degraded' : 'ok');
    await assert.rejects(client.briefing(), { code: 'HANDSHAKE_FAILED', statusCode });
    assert.equal(requests.length, 2);
    assertNoCredentials(requests);
  });
}

test('实例文件损坏或身份字段非法时不建立连接，不读取离线摘要', async t => {
  const layout = await temporaryHome(t);
  await ensureSecureHomeDirectories(layout, { create: true });
  const client = createMailboxClient({ homeDir: layout.homeDir, actor: 'codex' });
  const { requests, connections, health } = await stub(t, layout, (req, res) => res.end('{}'));
  for (const invalid of [
    { service: 'other' }, { protocol_version: 1 }, { instance_id: ' ' }, { instance_id: 1 },
    { pid: 0 }, { pid: 1.5 }, { pid: Number.MAX_SAFE_INTEGER + 1 },
    { port: 1023 }, { port: 65536 }, { port: '4410' }, { port: 4410.5 },
    { status: 'unknown' }, { writable: 1 }, { writable: false }, { epoch_gen: 0 },
    { activation_id: '' }, { activation_id: null }, { status: 'degraded' },
    { ...degradedFields, writable: true }, { ...degradedFields, epoch_gen: 1 },
    { ...degradedFields, activation_id: 'old' },
    { handshake_secret: undefined }, { handshake_secret: 'a'.repeat(63) },
    { handshake_secret: 'g'.repeat(64) }, { handshake_secret: [stubSecret] },
  ]) {
    await fs.writeFile(layout.instancePath, JSON.stringify({ ...health, handshake_secret: stubSecret, ...invalid }));
    await assert.rejects(client.briefing(), { code: 'HANDSHAKE_FAILED' });
  }
  for (const malformed of ['{', '[]', 'null', Buffer.from([0xff])]) {
    await fs.writeFile(layout.instancePath, malformed);
    await assert.rejects(client.briefing(), { code: 'HANDSHAKE_FAILED' });
  }
  assertNoCredentials(requests);
  assert.equal(connections.size, 0);
});

test('真实回环握手逐例拒绝异常响应，零凭据、零回退', async suite => {
  const layout = await temporaryHome(suite);
  await initKeys(layout);
  await initDatabase({ dataDir: layout.dataDir });
  const mismatch = patch => (req, res, health) => res.end(JSON.stringify({ ...health, ...patch }));
  const connection = value => (req, res, health) => {
    res.setHeader('Connection', value);
    res.end(JSON.stringify(health));
  };
  const cases = [
    ...Object.entries({
      service: 'WrongService', protocol_version: 1, instance_id: 'other', pid: process.pid + 1,
      activation_id: 'other', epoch_gen: 3, status: 'degraded', writable: false,
    }).map(([key, value]) => [key + ' 不符', mismatch({ [key]: value })]),
    ['端口不符', (req, res, health) => mismatch({ port: health.port + 1 })(req, res, health)],
    ['302 重定向', (req, res, health) => {
      res.writeHead(302, { Location: '/redirected' });
      res.end(JSON.stringify(health));
    }],
    ['101 升级协议', req => {
      req.socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n');
    }],
    ['503 错误页', (req, res) => res.writeHead(503).end('<html>unavailable</html>')],
    ['200 HTML', (req, res) => res.end('<html>ok</html>')],
    ['200 重复 activation_id', (req, res, health) => res.end(duplicateMember(health, 'activation_id', 'other'))],
    ['泄露握手密钥', mismatch({ handshake_secret: stubSecret })],
    ['缺少挑战证明', mismatch({ challenge_proof: undefined })],
    ['挑战证明不是 64 位 hex', mismatch({ challenge_proof: 'g'.repeat(64) })],
    ['503 缺少挑战证明', (req, res, health) => {
      res.writeHead(503).end(JSON.stringify({ ...health, ...fault, challenge_proof: undefined }));
    }, degradedFields],
    ['503 伪造错误码', (req, res) => res.writeHead(503).end(JSON.stringify({
      error: { code: 'MAILBOX_DEGRADED', message: 'fake' },
    }))],
    ['503 将在线实例伪装成降级', (req, res, health) => {
      res.writeHead(503).end(JSON.stringify({ ...health, ...degradedFields, ...fault }));
    }],
    ['503 降级身份不符', (req, res, health) => {
      res.writeHead(503).end(JSON.stringify({ ...health, ...fault, instance_id: 'other' }));
    }, degradedFields],
    ['503 缺少故障信息', (req, res, health) => res.writeHead(503).end(JSON.stringify(health)), degradedFields],
    ['降级返回错误 HTTP 状态', mismatch(fault), degradedFields],
    ['Connection: close', connection('close')],
    ['Connection: keep-alive, close', connection('keep-alive, close')],
    ['混合大小写 close token', connection('keep-alive, ClOsE, other')],
    ['多行 Connection 含 close', connection(['keep-alive', 'close'])],
    ['HTTP/1.0', (req, res, health) => {
      const body = JSON.stringify(health);
      req.socket.write('HTTP/1.0 200 OK\r\nConnection: keep-alive\r\nContent-Length: ' + body.length + '\r\n\r\n' + body);
    }],
    ['UTF-8 非法', (req, res, health) => {
      const body = Buffer.from(JSON.stringify({ ...health, extra: '~' }));
      body[body.indexOf('~')] = 0xff;
      res.end(body);
    }],
    ['定长响应超限', mismatch({ padding: 'a'.repeat(512) })],
    ['分块响应超限', (req, res, health) => {
      res.write(' '.repeat(400));
      res.end(JSON.stringify(health));
    }],
    ['响应不完整', (req, res, health) => {
      req.socket.end('HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n' + JSON.stringify(health));
    }],
    ['收到请求后断开', req => req.socket.destroy()],
    ['响应头后超时', (req, res) => res.write('{'), undefined, 300],
  ];
  for (const [name, handle, fields, timeoutMs] of cases) {
    await suite.test(name, { timeout: 5000 }, async t => {
      const { requests, connections } = await stub(t, layout, handle, fields);
      const client = createMailboxClient({
        homeDir: layout.homeDir, actor: 'codex', timeoutMs, maxResponseBytes: 512,
      });
      try {
        await assert.rejects(client.briefing(), { name: 'MailboxClientError', code: 'HANDSHAKE_FAILED' });
      } finally {
        assertNoCredentials(requests);
        assert.equal(connections.size, 1);
        assert.equal(requests.length, 1);
      }
    });
  }
});

test('握手完成时 TCP 断开，接管同一端口的监听器收不到第二次连接或凭据', async t => {
  const layout = await temporaryHome(t);
  await initKeys(layout);
  const original = [];
  const intercepted = [];
  let connections = 0;
  const replacement = http.createServer((req, res) => {
    intercepted.push(req);
    res.end('{}');
  });
  replacement.on('connection', () => { connections++; });
  const first = http.createServer((req, res) => {
    original.push(req);
    first.close();
    // Rebind before delivering a complete, apparently reusable HTTP/1.1 response and a FIN.
    replacement.listen(health.port, '127.0.0.1', () => {
      const body = JSON.stringify(signedHealth(req, health));
      req.socket.end([
        'HTTP/1.1 200 OK', 'Connection: keep-alive', 'Content-Type: application/json',
        'Content-Length: ' + Buffer.byteLength(body), '', body,
      ].join('\r\n'));
    });
  });
  const health = identity(await listen(t, first));
  t.after(() => replacement[Symbol.asyncDispose]());
  await writeSecureRuntimeFile(layout, JSON.stringify({ ...health, handshake_secret: stubSecret }));
  const client = createMailboxClient({ homeDir: layout.homeDir, actor: 'zhizhou' });
  try {
    await assert.rejects(client.listTasks(), { code: 'ERR_HANDSHAKE_SOCKET_CLOSED' });
  } finally {
    assertNoCredentials(original);
    assertNoCredentials(intercepted);
    assert.equal(original.length, 1);
    assert.equal(replacement.address().port, health.port);
    assert.equal(connections, 0);
  }
});

test('单次建连的凭据边界、提交中断与并发隔离', async suite => {
  const layout = await temporaryHome(suite);
  await initKeys(layout);
  const { homeDir } = layout;
  const client = createMailboxClient({ homeDir, actor: 'codex' });
  const backup = createMailboxClient({ homeDir, actor: 'backup' });
  const op = { op_id: issueOpId(2), epoch_gen: 2, action: 'comment', task_id: 't', body: '消息' };

  await suite.test('握手后核对代次及两处激活身份，失配时不发送任何凭据', async t => {
    const { requests } = await stub(t, layout, (req, res, health) => res.end(JSON.stringify(health)));
    const old = { ...op, op_id: issueOpId(1), epoch_gen: 1 };
    await assert.rejects(client.applyOp(old), { code: 'EPOCH_MISMATCH', opId: old.op_id });
    await assert.rejects(client.applyOp(op, { expectedActivationId: 'other' }), {
      code: 'ACTIVATION_MISMATCH', opId: op.op_id,
    });
    await assert.rejects(client.applyOp({ ...op, activation_id: 'other' }, {
      expectedActivationId: 'test-activation',
    }), { code: 'ACTIVATION_MISMATCH', opId: op.op_id });
    await assert.rejects(createMailboxClient({ homeDir }).briefing(), { code: 'FORBIDDEN' });
    assertNoCredentials(requests);
    assert.equal(requests.length, 4);
  });

  await suite.test('已核实的 503 只返回故障或历史摘要，读写和备份都不发送凭据', async t => {
    const { requests, health } = await stub(t, layout, (req, res, info) => {
      res.writeHead(503).end(JSON.stringify({ ...info, ...fault }));
    }, degradedFields);
    assert.deepEqual(await client.health(), { status: 'degraded', health: { ...health, ...fault } });
    const snapshot = await client.briefing();
    assert.equal(snapshot.source, 'degraded_briefing');
    assert.equal(snapshot.unavailable.reason, 'missing_marker');
    for (const call of [
      () => client.listTasks(), () => client.prepareOp(), () => client.applyOp(op), () => backup.triggerOnlineBackup(),
    ]) {
      await assert.rejects(call(), { code: 'MAILBOX_DEGRADED', statusCode: 503, faultCode: fault.fault_code });
    }
    assertNoCredentials(requests);
    assert.equal(requests.length, 6);
  });

  await suite.test('密钥文件缺失与业务接口错误码不能触发离线回退', async t => {
    const { requests } = await stub(t, layout, (req, res, info) => {
      if (req.url === '/health') return res.end(JSON.stringify(info));
      res.writeHead(403).end(JSON.stringify({ error: { code: 'MAILBOX_OFFLINE', message: '拒绝访问' } }));
    });
    const missing = createMailboxClient({ homeDir, actor: 'codex', keyPath: join(homeDir, 'absent.key') });
    await assert.rejects(missing.briefing(), { name: 'MailboxClientError', code: 'ENOENT' });
    assertNoCredentials(requests);
    await assert.rejects(client.briefing(), { statusCode: 403, code: 'MAILBOX_OFFLINE', message: '拒绝访问' });
    assert.equal(requests.length, 3);
  });

  await suite.test('任务详情原样传递复合事件游标和独立的提问、证据分页参数', async t => {
    await stub(t, layout, (req, res, health) => {
      if (req.url === '/health') return res.end(JSON.stringify(health));
      const url = new URL(req.url, 'http://localhost');
      res.end(JSON.stringify({ path: url.pathname, params: Object.fromEntries(url.searchParams) }));
    });
    assert.deepEqual(await client.getTask('T-1', {
      eventsLimit: 3, eventsBefore: '42:2', asksLimit: 4, asksBefore: 17, evidenceLimit: 5, evidenceBefore: 11,
    }), {
      path: '/api/agent/tasks/T-1',
      params: {
        events_limit: '3', events_before: '42:2', asks_limit: '4', asks_before: '17',
        evidence_limit: '5', evidence_before: '11',
      },
    });
  });

  await suite.test('2xx 回执结果不符、备份清单异常或响应含重复键时保留提交未知语义和原操作号', async t => {
    let statusCode, payload;
    const { requests, health } = await stub(t, layout, (req, res, health) => {
      if (req.url === '/health') return res.end(JSON.stringify(health));
      req.resume();
      res.writeHead(statusCode).end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
    const result = {
      task_id: op.task_id, event_id: 'EV-1', status: 'open', assignee: 'codex',
      criteria_rev: 1, work_rev: 1, review_rev: 1, current_delivery_event_id: null,
    };
    const receipt = {
      op_id: op.op_id, actor: 'codex', channel: 'machine', action: op.action, epoch_gen: op.epoch_gen, commit_seq: 1,
      result_json: JSON.stringify(result),
    };
    const written = { receipt, commit_seq: 1, deduplicated: false, result };
    const manifest = {
      backup_id: 'B-1', activation_id: health.activation_id, epoch_gen: health.epoch_gen, commit_seq: 1,
      created_at: '2026-12-01T00:00:00.000Z', sha256: 'a'.repeat(64),
    };
    const invalidWrites = [
      {}, { ...written, receipt: { ...receipt, actor: 'zhizhou' } },
      { ...written, receipt: { ...receipt, op_id: issueOpId(2) } },
      { ...written, receipt: { ...receipt, channel: 'web' } },
      { ...written, receipt: { ...receipt, action: 'report_progress' } },
      { ...written, receipt: { ...receipt, epoch_gen: op.epoch_gen + 1 } },
      { ...written, receipt: { ...receipt, commit_seq: 2 } },
      { ...written, receipt: { ...receipt, commit_seq: undefined } },
      { ...written, commit_seq: 0, receipt: { ...receipt, commit_seq: 0 } },
      { ...written, deduplicated: 0 }, { ...written, result: [] },
      { ...written, result: { ...result, task_id: 'other' } }, { ...written, result: {} },
      { ...written, receipt: { ...receipt, result_json: undefined } },
      duplicateMember(written, 'commit_seq', 2),
    ];
    const invalidBackups = [
      {}, { ...manifest, backup_id: 'bad id' }, { ...manifest, activation_id: ' ' },
      { ...manifest, activation_id: 'another-activation' }, { ...manifest, epoch_gen: health.epoch_gen + 1 },
      { ...manifest, epoch_gen: 0 }, { ...manifest, commit_seq: -1 }, { ...manifest, commit_seq: 0 },
      { ...manifest, created_at: '2026-02-30T00:00:00Z' }, { ...manifest, sha256: 'a'.repeat(63) },
      duplicateMember(manifest, 'activation_id', 'other'),
    ];
    for (const [valid, invalid, attempt, opId, message] of [
      [written, invalidWrites, () => client.applyOp(op), op.op_id, '提交响应不完整，无法确认写入结果，请先核对原编号回执。'],
      [manifest, invalidBackups, () => backup.triggerOnlineBackup(), undefined, '在线备份响应不完整，无法确认备份结果。'],
    ]) {
      statusCode = 200;
      payload = valid;
      assert.deepEqual(await attempt(), valid);
      for (payload of invalid) {
        await assert.rejects(attempt(), { code: 'SUBMISSION_UNKNOWN', statusCode, opId, message });
      }
      statusCode = 201;
      payload = valid;
      await assert.rejects(attempt(), { code: 'SUBMISSION_UNKNOWN', statusCode, opId, message });
    }
    assert.equal(requests.filter(req => req.method === 'POST').length, invalidWrites.length + invalidBackups.length + 4);

    statusCode = 200;
    const unknown = { code: 'SUBMISSION_UNKNOWN', statusCode, opId: op.op_id };
    await t.test('回执与顶层结果同时为空对象时仍返回 SUBMISSION_UNKNOWN 和原操作号', async () => {
      payload = { ...written, result: {}, receipt: { ...receipt, result_json: '{}' } };
      await assert.rejects(client.applyOp(op), unknown);
    });

    await t.test('回执中的孤立代理项不能与顶层替换字符等同，返回 SUBMISSION_UNKNOWN 和原操作号', async () => {
      const top = { ...result, note: '\uFFFD' };
      const valid = JSON.stringify(top);
      payload = { ...written, result: top, receipt: { ...receipt, result_json: valid } };
      assert.deepEqual(await client.applyOp(op), payload);
      // 在内层序列化后替换，避免 JSON.stringify 将孤立代理项提前转义为六个 ASCII 字符。
      payload.receipt.result_json = valid.replace('\uFFFD', '\uD800');
      assert.equal(Buffer.from(payload.receipt.result_json).toString('utf8'), valid);
      await assert.rejects(client.applyOp(op), unknown);
    });
  });

  for (const [name, isBackup, interrupt] of [
    ['写操作断连', false, req => req.socket.destroy()],
    ['写操作响应不完整', false, req => req.socket.end('HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\n{}')],
    ['写操作超时', false, (req, res) => res.write('{')],
    ['在线备份断连', true, req => req.socket.destroy()],
  ]) {
    await suite.test(name + ' 返回 SUBMISSION_UNKNOWN 且只提交一次', async t => {
      let body;
      const { requests, connections } = await stub(t, layout, (req, res, health) => {
        if (req.url === '/health') return res.end(JSON.stringify(health));
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          body = Buffer.concat(chunks).toString();
          interrupt(req, res);
        });
      });
      const writer = createMailboxClient({ homeDir, actor: isBackup ? 'backup' : 'codex', timeoutMs: 500 });
      const attempt = isBackup ? writer.triggerOnlineBackup() : writer.applyOp(op);
      await assert.rejects(attempt, error => {
        assert.ok(error instanceof MailboxClientError);
        assert.equal(error.code, 'SUBMISSION_UNKNOWN');
        assert.equal(error.opId, isBackup ? undefined : op.op_id);
        assert.ok(error.cause);
        return true;
      });
      assert.equal(connections.size, 1);
      assert.equal(requests.length, 2);
      const [health, post] = requests;
      assertNoCredentials([health]);
      assert.equal(post.socket, health.socket);
      assert.equal(post.method, 'POST');
      assert.equal(post.url, isBackup ? '/api/admin/backup' : '/api/agent/operations/' + op.op_id);
      assert.equal(post.headers.connection, 'close');
      assert.equal(post.headersDistinct.authorization.length, 1);
      assert.equal(post.headers['content-length'], String(Buffer.byteLength(body)));
      if (isBackup) assert.equal(body, '');
      else {
        assert.equal(post.headers['content-type'], 'application/json');
        assert.deepEqual(JSON.parse(body), op);
      }
    });
  }

  await suite.test('并发调用各自握手，仅向已核实的原连接发送一次角色密钥', async t => {
    const { requests, connections, health } = await stub(t, layout, (req, res, info) => {
      if (req.url === '/health') return res.end(JSON.stringify(info));
      res.end(JSON.stringify({ path: req.url }));
    });
    await fs.writeFile(layout.instancePath, JSON.stringify({
      ...health, handshake_secret: stubSecret, host: 'invalid.example', url: 'http://invalid.example', keyPath: layout.keyPaths.backup,
    }));
    const limits = [1, 2, 3, 4, 5, 6];
    const results = await Promise.all(limits.map(limit => client.listTasks({ limit })));
    assert.deepEqual(results.map(item => item.path), limits.map(limit => '/api/agent/tasks?limit=' + limit));
    const key = (await fs.readFile(layout.keyPaths.codex, 'utf8')).trim();
    assert.equal(connections.size, limits.length);
    for (const socket of connections) {
      const pair = requests.filter(req => req.socket === socket);
      assert.equal(pair.length, 2);
      assertNoCredentials([pair[0]]);
      assert.equal(pair[0].headers.connection, 'keep-alive');
      assert.equal(pair[1].headers.connection, 'close');
      assert.equal(pair[1].headersDistinct.authorization.length, 1);
      assert.ok(pair[1].headers.authorization === 'Bearer ' + key);
      for (const req of pair) {
        assert.equal(req.headers.host, '127.0.0.1:' + health.port);
        assert.ok(!Object.keys(req.headers).some(name => name === 'origin' || name.startsWith('sec-fetch-')));
      }
    }
  });
});
