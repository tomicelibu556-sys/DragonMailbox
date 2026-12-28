import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildHealthPayload, createAgentApiHandler, PROTOCOL_VERSION } from '../src/channels/agent-api.mjs';
import { HTTP_MAX_BODY_BYTES } from '../src/channels/http-utils.mjs';
import {
  acquirePrivateDirLock, ensureSecureDataDirectory, ensureSecureHomeDirectories, initKeys, KEY_BYTES, KEY_NAMES, loadKeys, readKeyFile,
  readSecureRuntimeFile, rotateKeys, validateKeyHex,
} from '../src/channels/keys.mjs';
import { initDatabase, openMailboxForServer } from '../src/core/mailbox-core.mjs';
import { resolveHomeLayout } from '../src/shared/home.mjs';
import { ACTIONS, issueOpId, MACHINE_ACTIONS } from '../src/shared/protocol.mjs';

const windows = process.platform === 'win32';

async function temporaryLayout(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'dragon-keys-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return resolveHomeLayout(join(root, "信箱 [test] '"));
}

test('secure directory setup never creates paths in check mode and refuses extra grants', async t => {
  const layout = await temporaryLayout(t);
  await assert.rejects(ensureSecureHomeDirectories(layout), { code: 'ENOENT' });
  await assert.rejects(ensureSecureDataDirectory(layout.dataDir), { code: 'DATA_DIR_MISSING' });
  assert.equal(await readSecureRuntimeFile(layout), null);
  await assert.rejects(fs.stat(layout.homeDir), { code: 'ENOENT' });
  await ensureSecureHomeDirectories(layout, { create: true });
  await ensureSecureHomeDirectories(layout);
  await ensureSecureDataDirectory(layout.dataDir);
  assert.equal(await readSecureRuntimeFile(layout), null);
  await fs.access(layout.privateDir, fs.constants.W_OK);
  if (windows) {
    verifyAclAndGrantExtraRead(layout.runtimeDir);
  } else {
    await fs.chmod(layout.runtimeDir, 0o755);
  }
  await assert.rejects(ensureSecureHomeDirectories(layout, { create: true }), { code: 'ERR_UNSAFE_ACL' });
  await assert.rejects(ensureSecureHomeDirectories(layout), { code: 'ERR_UNSAFE_ACL' });
  await assert.rejects(readSecureRuntimeFile(layout), { code: 'ERR_UNSAFE_ACL' });
  if (windows) verifyAclAndGrantExtraRead(layout.dataDir);
  else await fs.chmod(layout.dataDir, 0o755);
  await assert.rejects(ensureSecureDataDirectory(layout.dataDir), { code: 'ERR_UNSAFE_ACL' });
});

test('runtime reads check the protected file, directory and ancestors even for missing descendants', async t => {
  const layout = await temporaryLayout(t);
  const { homeDir, runtimeDir, instancePath } = layout;
  await initKeys(layout);
  // Moving a protected file within the volume preserves its ACL.
  await fs.rename(layout.keyPaths.backup, instancePath);
  const bytes = Buffer.from('{"instance_id":"test"}');
  await fs.writeFile(instancePath, bytes);
  assert.deepEqual(await readSecureRuntimeFile(layout), bytes);
  if (windows) verifyAclAndGrantExtraRead(instancePath);
  else await fs.chmod(instancePath, 0o644);
  await assert.rejects(readSecureRuntimeFile(layout), { code: 'ERR_UNSAFE_ACL' });
  await fs.unlink(instancePath);
  const kind = windows ? 'junction' : 'dir';
  await fs.symlink(layout.privateDir, instancePath, kind);
  await assert.rejects(readSecureRuntimeFile(layout), { code: 'ERR_UNSAFE_ACL' });
  await fs.unlink(instancePath);
  await fs.rmdir(runtimeDir);
  await fs.symlink(layout.privateDir, runtimeDir, kind);
  await assert.rejects(readSecureRuntimeFile(layout), { code: 'ERR_UNSAFE_ACL' });
  const nested = resolveHomeLayout(join(homeDir, 'runtime', 'absent'));
  await assert.rejects(readSecureRuntimeFile(nested), { code: 'ERR_UNSAFE_ACL' });
  await assert.rejects(ensureSecureDataDirectory(nested.dataDir), { code: 'ERR_UNSAFE_ACL' });
});

function verifyAclAndGrantExtraRead(path) {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $target = Get-Item -LiteralPath $env:TEST_ACL_PATH
    $acl = $target.GetAccessControl()
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $type = [System.Security.Principal.SecurityIdentifier]
    $rules = $acl.GetAccessRules($true, $true, $type)
    if (!$acl.AreAccessRulesProtected -or !$sid.Equals($acl.GetOwner($type)) -or $rules.Count -ne 1) {
      throw 'Expected a protected DACL owned by the current user with exactly one rule'
    }
    $rule = $rules[0]
    $inherit = if ($target.PSIsContainer) { 'ObjectInherit, ContainerInherit' } else { 'None' }
    if (!$sid.Equals($rule.IdentityReference) -or $rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or
        $rule.FileSystemRights -ne 'FullControl' -or $rule.PropagationFlags -ne 'None' -or
        $rule.InheritanceFlags -ne [System.Security.AccessControl.InheritanceFlags]$inherit) {
      throw 'Unexpected access rule'
    }
    $everyone = [System.Security.Principal.SecurityIdentifier]::new('S-1-1-0')
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($everyone,'Read','Allow'))
    $target.SetAccessControl($acl)
  `], { env: { ...process.env, TEST_ACL_PATH: path } });
}

test('keys can be imported in an offline process without loading core or SQLite', () => {
  const url = new URL('../src/channels/keys.mjs', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(name, context, next) {
        const result = next(name, context);
        if (result.url === 'node:sqlite' || result.url.includes('/src/core/')) throw Error(result.url);
        return result;
      },
    });
    const { acquirePrivateDirLock } = await import(${JSON.stringify(url)});
    const lock = await acquirePrivateDirLock(process.cwd());
    await lock.release();
  `]);
});

test('key format is 32 bytes of hex with only trailing whitespace permitted', () => {
  assert.deepEqual(KEY_NAMES, ['zhizhou', 'codex', 'backup']);
  assert.ok(Object.isFrozen(KEY_NAMES));
  assert.equal(KEY_BYTES, 32);
  const hex = 'aB'.repeat(32);
  assert.deepEqual(validateKeyHex(hex + ' \r\n'), Buffer.alloc(32, 0xab));
  for (const raw of [null, {}, ' ' + hex, hex.slice(1), hex + '0', hex + '\0', 'zz'.repeat(32)]) {
    assert.throws(() => validateKeyHex(raw), { code: 'ERR_INVALID_KEY' });
  }
});

test('init resumes without replacing existing credentials and authenticates distinct roles', async t => {
  const layout = await temporaryLayout(t);
  assert.deepEqual(await initKeys(layout), { created: KEY_NAMES, existing: [] });
  const keys = await loadKeys(layout);
  assert.ok(Object.isFrozen(keys));
  for (const role of KEY_NAMES) {
    const hex = keys[role].toString('hex');
    assert.match(hex, /^[0-9a-f]{64}$/);
    assert.equal(await fs.readFile(layout.keyPaths[role], 'utf8'), hex + '\n');
    assert.deepEqual(await readKeyFile(layout.keyPaths[role]), { hex, bytes: keys[role] });
    assert.deepEqual(keys.authenticate('Bearer ' + hex.toUpperCase()), { role });
    assert.deepEqual(keys.authenticateAgent('Bearer ' + hex), role === 'backup' ? { forbidden: true } : role);
  }
  const hex = keys.codex.toString('hex');
  for (const bad of [undefined, null, 'Bearer ' + 'f'.repeat(64), 'Bearer  ' + hex, 'bearer ' + hex,
    'Bearer ' + hex + '\n', 'Bearer ' + hex + '0', 'Basic ' + hex, hex]) {
    assert.equal(keys.authenticate(bad), null);
    assert.equal(keys.authenticateAgent(bad), null);
  }
  await fs.unlink(layout.keyPaths.backup);
  assert.deepEqual(await initKeys(layout), { created: ['backup'], existing: ['zhizhou', 'codex'] });
  const next = await loadKeys(layout);
  assert.deepEqual(next.codex, keys.codex);
  assert.deepEqual(next.zhizhou, keys.zhizhou);
  assert.notDeepEqual(next.backup, keys.backup);
});

test('init publishes only protected, complete keys and resumes after interruption or a competing link', async t => {
  const layout = await temporaryLayout(t);
  const { privateDir, keyPaths } = layout;
  const link = fs.link;
  const interruption = Object.assign(new Error('interrupted'), { code: 'EIO' });
  const publish = t.mock.method(fs, 'link', async (temp, target) => {
    assert.ok(temp.startsWith(target + '.'));
    assert.match(temp.slice(target.length), /^\.[0-9a-f-]{36}\.init\.tmp$/);
    await assert.rejects(fs.stat(target), { code: 'ENOENT' });
    const { hex } = await readKeyFile(temp);
    assert.equal(await fs.readFile(temp, 'utf8'), hex + '\n');
    if (target === keyPaths.codex) throw interruption;
    await link(temp, target);
  });
  await assert.rejects(initKeys(layout), error => error === interruption);
  publish.mock.restore();
  assert.deepEqual(await fs.readdir(privateDir), ['zhizhou.key']);
  const original = await readKeyFile(keyPaths.zhizhou);
  const winner = join(privateDir, 'winner');
  await fs.rename(keyPaths.zhizhou, winner);
  t.mock.method(fs, 'link', async (temp, target) => {
    if (target === keyPaths.zhizhou) await fs.rename(winner, target);
    await link(temp, target);
  });
  assert.deepEqual(await initKeys(layout), { created: ['codex', 'backup'], existing: ['zhizhou'] });
  assert.deepEqual(await readKeyFile(keyPaths.zhizhou), original);
  assert.deepEqual((await fs.readdir(privateDir)).sort(), ['backup.key', 'codex.key', 'zhizhou.key']);
});

test('init resumes both sides of link without replacing the published key or weakening load', async t => {
  const layout = await temporaryLayout(t);
  const { zhizhou, codex } = layout.keyPaths;
  const unlink = fs.unlink;
  let leftover;
  const interrupted = t.mock.method(fs, 'unlink', async path => {
    if (!path.startsWith(zhizhou + '.')) return unlink(path);
    leftover = path;
    throw Object.assign(new Error('interrupted after link'), { code: 'EIO' });
  });
  await assert.rejects(initKeys(layout), { code: 'EIO' });
  interrupted.mock.restore();
  assert.match(leftover, /\.init\.tmp$/);
  const original = await fs.readFile(zhizhou);
  const stat = await fs.lstat(zhizhou, { bigint: true });
  assert.equal(stat.nlink, 2n);
  await assert.rejects(loadKeys(layout), { code: 'ERR_UNSAFE_ACL' });

  const unpublished = codex + '.' + randomUUID() + '.init.tmp';
  const unrelated = zhizhou + '.' + randomUUID() + '.init.tmp';
  await fs.writeFile(unpublished, 'partial');
  await fs.writeFile(unrelated, 'unrelated');
  assert.deepEqual(await initKeys(layout), { created: ['codex', 'backup'], existing: ['zhizhou'] });
  for (const path of [leftover, unpublished]) await assert.rejects(fs.lstat(path), { code: 'ENOENT' });
  assert.equal(await fs.readFile(unrelated, 'utf8'), 'unrelated');
  const restored = await fs.lstat(zhizhou, { bigint: true });
  assert.equal(restored.ino, stat.ino);
  assert.equal(restored.nlink, 1n);
  assert.deepEqual(await fs.readFile(zhizhou), original);
  assert.equal((await loadKeys(layout)).zhizhou.toString('hex'), original.toString().trim());
});

test('init preserves non-UUIDv4 lookalikes and rejects them as extra hard links', async t => {
  const layout = await temporaryLayout(t);
  await ensureSecureHomeDirectories(layout, { create: true });
  const key = layout.keyPaths.zhizhou;
  const lookalikes = [
    '-'.repeat(36),
    '12345678-1234-1234-8123-123456789abc',
    '12345678-1234-4234-7123-123456789abc',
  ].map(name => key + '.' + name + '.init.tmp');
  for (const path of lookalikes) await fs.writeFile(path, 'unrelated');
  assert.deepEqual(await initKeys(layout), { created: KEY_NAMES, existing: [] });
  for (const path of lookalikes) {
    assert.equal(await fs.readFile(path, 'utf8'), 'unrelated');
    await fs.unlink(path);
    await fs.link(key, path);
    await assert.rejects(initKeys(layout), { code: 'ERR_UNSAFE_ACL' });
    assert.equal((await fs.lstat(key)).nlink, 2);
    await fs.unlink(path);
  }
});

test('init and load refuse external, unrecognized and additional hard links', async t => {
  const layout = await temporaryLayout(t);
  await initKeys(layout);
  const key = layout.keyPaths.backup;
  const temp = key + '.' + randomUUID() + '.init.tmp';
  const outside = join(layout.homeDir, 'backup.key.' + randomUUID() + '.init.tmp');
  for (const links of [[outside], [key + '.' + randomUUID() + '.tmp'], [temp, outside]]) {
    for (const link of links) await fs.link(key, link);
    await assert.rejects(initKeys(layout), { code: 'ERR_UNSAFE_ACL' });
    await assert.rejects(loadKeys(layout), { code: 'ERR_UNSAFE_ACL' });
    for (const link of links) await fs.unlink(link);
  }
});

test('init and load fail closed on duplicate decoded bytes and invalid existing files', async t => {
  const layout = await temporaryLayout(t);
  await initKeys(layout);
  const { zhizhou, backup } = layout.keyPaths;
  await fs.writeFile(zhizhou, 'ab'.repeat(32));
  await fs.writeFile(backup, 'AB'.repeat(32));
  await assert.rejects(loadKeys(layout), { code: 'ERR_DUPLICATE_KEY' });
  await assert.rejects(initKeys(layout), { code: 'ERR_DUPLICATE_KEY' });
  await fs.writeFile(backup, 'broken');
  await assert.rejects(initKeys(layout), { code: 'ERR_INVALID_KEY' });
  assert.equal(await fs.readFile(backup, 'utf8'), 'broken');
});

test('permissions are verified on key files separately from their parent', async t => {
  const layout = await temporaryLayout(t);
  await initKeys(layout);
  const path = layout.keyPaths.codex;
  if (windows) verifyAclAndGrantExtraRead(path);
  else await fs.chmod(path, 0o640);
  await assert.rejects(readKeyFile(path), { code: 'ERR_UNSAFE_ACL' });
  await assert.rejects(loadKeys(layout), { code: 'ERR_UNSAFE_ACL' });
  await assert.rejects(rotateKeys(layout), { code: 'ERR_UNSAFE_ACL', rotated: [], failed: KEY_NAMES });
  await fs.unlink(layout.keyPaths.backup);
  await assert.rejects(initKeys(layout), { code: 'ERR_UNSAFE_ACL' });
  await assert.rejects(fs.stat(layout.keyPaths.backup), { code: 'ENOENT' });
});

test('even a valid key cannot be read through a linked private directory', async t => {
  const layout = await temporaryLayout(t);
  await initKeys(layout);
  const alias = join(layout.homeDir, 'alias');
  await fs.symlink(layout.privateDir, alias, windows ? 'junction' : 'dir');
  await assert.rejects(readKeyFile(join(alias, 'zhizhou.key')), { code: 'ERR_UNSAFE_ACL' });
});

test('links and junctions cannot redirect initialization or key reads', async t => {
  const layout = await temporaryLayout(t);
  const target = join(layout.homeDir, 'target');
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  await fs.symlink(target, layout.privateDir, windows ? 'junction' : 'dir');
  await assert.rejects(initKeys(layout), { code: 'ERR_UNSAFE_ACL' });
  assert.deepEqual(await fs.readdir(target), []);
  const linkedFile = join(layout.homeDir, 'linked.key');
  await fs.symlink(target, linkedFile, windows ? 'junction' : 'dir');
  await assert.rejects(readKeyFile(linkedFile), { code: 'ERR_UNSAFE_ACL' });
});

test('init cannot clean up an in-progress key while the private directory is locked', async t => {
  const layout = await temporaryLayout(t);
  await ensureSecureHomeDirectories(layout, { create: true });
  const temp = layout.keyPaths.zhizhou + '.' + randomUUID() + '.init.tmp';
  const lock = await acquirePrivateDirLock(layout.privateDir);
  try {
    await fs.writeFile(temp, 'partial');
    await assert.rejects(initKeys(layout), { code: 'EDATADIRLOCKED' });
    assert.equal(await fs.readFile(temp, 'utf8'), 'partial');
    await assert.rejects(fs.stat(layout.keyPaths.zhizhou), { code: 'ENOENT' });
  } finally {
    await lock.release();
  }
  assert.deepEqual(await initKeys(layout), { created: KEY_NAMES, existing: [] });
  await assert.rejects(fs.stat(temp), { code: 'ENOENT' });
});

test('private directory lock excludes aliases and rotation independently of the data directory', async t => {
  const layout = await temporaryLayout(t);
  await ensureSecureHomeDirectories(layout, { create: true });
  const alias = join(layout.homeDir, 'alias');
  await fs.symlink(layout.privateDir, alias, windows ? 'junction' : 'dir');
  const lock = await acquirePrivateDirLock(layout.privateDir);
  try {
    assert.ok(lock.pipeName.startsWith(String.raw`\\.\pipe\DragonMailbox-keys-`));
    assert.match(lock.pipeName, /-[a-f0-9]{32}$/);
    for (const path of [alias, windows ? layout.privateDir.toUpperCase() : layout.privateDir]) {
      await assert.rejects(acquirePrivateDirLock(path).then(other => other.release()), { code: 'EDATADIRLOCKED' });
    }
    await assert.rejects(rotateKeys(layout), { code: 'EDATADIRLOCKED' });
    assert.deepEqual(await fs.readdir(layout.dataDir), []);
  } finally {
    await Promise.all([lock.release(), lock.release()]);
  }
  const next = await acquirePrivateDirLock(alias);
  await next.release();
});

test('rotation requires an existing unlocked data directory and a valid target set', async t => {
  const layout = await temporaryLayout(t);
  const { homeDir, dataDir } = layout;
  for (const targets of [[], ['admin'], ['all', 'codex'], ['codex', 'codex'], 'backup']) {
    await assert.rejects(rotateKeys({ homeDir, targets }), { code: 'ERR_INVALID_TARGET' });
  }
  await assert.rejects(rotateKeys({ homeDir }), { code: 'DATA_DIR_MISSING' });
  await assert.rejects(fs.stat(dataDir), { code: 'ENOENT' });

  await initKeys(layout);
  await initDatabase({ dataDir });
  const old = await loadKeys(layout);
  const mailbox = await openMailboxForServer({ dataDir });
  try {
    assert.equal(mailbox.mode, 'active');
    await assert.rejects(rotateKeys({ homeDir }), { code: 'EDATADIRLOCKED' });
  } finally {
    await mailbox.close();
  }
  assert.deepEqual(await rotateKeys({ homeDir, targets: ['codex'] }), { rotated: ['codex'], failed: [] });
  const next = await loadKeys(layout);
  assert.notDeepEqual(next.codex, old.codex);
  assert.deepEqual(next.zhizhou, old.zhizhou);
  assert.deepEqual(next.backup, old.backup);
  assert.deepEqual(await rotateKeys({ homeDir }), { rotated: KEY_NAMES, failed: [] });
  const final = await loadKeys(layout);
  for (const name of KEY_NAMES) assert.notDeepEqual(final[name], next[name]);
  assert.deepEqual((await fs.readdir(layout.privateDir)).sort(), ['backup.key', 'codex.key', 'zhizhou.key']);
});

test('a failed rotation reports committed and pending names, cleans up and releases the lock', async t => {
  const layout = await temporaryLayout(t);
  await initKeys(layout);
  const old = await loadKeys(layout);
  const rename = fs.rename;
  let transient = true;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (transient || to === layout.keyPaths.codex) {
      transient = false;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return rename(from, to);
  });
  await assert.rejects(rotateKeys(layout), {
    code: 'ERR_KEY_ROTATION', rotated: ['zhizhou'], failed: ['codex', 'backup'],
  });
  t.mock.restoreAll();
  const next = await loadKeys(layout);
  assert.notDeepEqual(next.zhizhou, old.zhizhou);
  assert.deepEqual(next.codex, old.codex);
  assert.deepEqual(next.backup, old.backup);
  assert.deepEqual((await fs.readdir(layout.privateDir)).sort(), ['backup.key', 'codex.key', 'zhizhou.key']);
  const mailbox = await openMailboxForServer(layout);
  await mailbox.close();
});

test('rotation removes its own temporary file when rename fails with EEXIST', async t => {
  const layout = await temporaryLayout(t);
  await initKeys(layout);
  const original = await fs.readFile(layout.keyPaths.codex);
  const collision = Object.assign(new Error('already exists'), { code: 'EEXIST' });
  t.mock.method(fs, 'rename', async () => { throw collision; });
  await assert.rejects(rotateKeys({ homeDir: layout.homeDir, targets: ['codex'] }), {
    code: 'ERR_KEY_ROTATION', cause: collision, rotated: [], failed: ['codex'],
  });
  assert.deepEqual(await fs.readFile(layout.keyPaths.codex), original);
  assert.deepEqual((await fs.readdir(layout.privateDir)).sort(), ['backup.key', 'codex.key', 'zhizhou.key']);
});

test('health reports the protocol and only the appropriate active or degraded identity fields', () => {
  assert.equal(PROTOCOL_VERSION, 2);
  const opts = { instanceId: 'test', port: 4410 };
  const common = { service: 'DragonMailbox', protocol_version: 2, instance_id: 'test', port: 4410 };
  const active = { mode: 'active', epochGen: 2, activationId: 'activation' };
  assert.deepEqual(buildHealthPayload({ ...opts, mailbox: active }), {
    statusCode: 200,
    payload: { ...common, pid: process.pid, status: 'ok', writable: true, epoch_gen: 2, activation_id: 'activation' },
  });
  const degraded = { mode: 'degraded', dataDir: 'private', faultCode: 'ERR_DB_MISSING', faultMessage: '缺库' };
  assert.deepEqual(buildHealthPayload({ ...opts, pid: 42, mailbox: degraded }), {
    statusCode: 503,
    payload: {
      ...common, pid: 42, status: 'degraded', writable: false, epoch_gen: null, activation_id: null,
      fault_code: 'ERR_DB_MISSING', fault_message: '缺库',
    },
  });
});

const agent = '/api/agent';
const backup = '/api/admin/backup';
const bearer = (keys, role) => 'Bearer ' + keys[role].toString('hex');

async function send(port, keys, path, { role = 'zhizhou', method = 'GET', headers = {}, body } = {}) {
  const fields = role ? { authorization: bearer(keys, role) } : {};
  if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string') {
    fields['content-type'] = 'application/json';
    body = JSON.stringify(body);
  }
  if (body !== undefined && !headers['transfer-encoding']) fields['content-length'] = Buffer.byteLength(body);
  const req = http.request({
    host: '127.0.0.1', port, path, method, headers: { ...fields, ...headers }, agent: false,
  });
  const response = once(req, 'response');
  let continued = false;
  if (headers.expect) {
    req.once('continue', () => {
      continued = true;
      req.end(body);
    });
    req.flushHeaders();
  } else {
    req.end(body);
  }
  const [res] = await response;
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.ok(!Object.keys(res.headers).some(key => key.startsWith('access-control-')));
  return { status: res.statusCode, headers: res.headers, json: JSON.parse(Buffer.concat(chunks)), continued };
}

async function startApi(t, keys, { degraded = false, ...options } = {}) {
  const dataDir = await fs.mkdtemp(join(tmpdir(), 'dragon-api-'));
  let mailbox, server;
  t.after(async () => {
    await server?.[Symbol.asyncDispose]();
    await mailbox?.close();
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  if (!degraded) await initDatabase({ dataDir, epochGen: 2 });
  mailbox = await openMailboxForServer({ dataDir });
  assert.equal(mailbox.mode, degraded ? 'degraded' : 'active');
  const handler = createAgentApiHandler({ mailbox, keys, ...options });
  server = http.createServer(handler).on('checkContinue', handler).on('checkExpectation', handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return { mailbox, dataDir, port, request: send.bind(null, port, keys) };
}

function expectError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.json.error.code, code);
  assert.ok(response.json.error.message);
}

function operation(action, fields = {}) {
  return { op_id: issueOpId(2), epoch_gen: 2, action, ...fields };
}

async function createTask(mailbox) {
  const result = await mailbox.applyOperation({ actor: 'xiaolong', channel: 'web' }, operation('create_task', {
    title: '任务', requirement: '实现', acceptance_criteria: '通过测试', assignee: 'zhizhou',
  }));
  return result.result.task_id;
}

const operationPath = op => agent + '/operations/' + op.op_id;

test('machine HTTP', async suite => {
  const layout = await temporaryLayout(suite);
  await initKeys(layout);
  const keys = await loadKeys(layout);

  await suite.test('serves the shared briefing and isolates browser, agent and backup credentials', async t => {
    const { request, mailbox } = await startApi(t, keys);
    const path = agent + '/briefing';
    for (const role of ['zhizhou', 'codex']) {
      const { status, json } = await request(path, { role });
      assert.equal(status, 200);
      assert.equal(json.activation_id, mailbox.activationId);
      assert.equal(Object.keys(json.views).length, 5);
      expectError(await request(backup, { method: 'POST', role }), 403, 'FORBIDDEN');
    }
    expectError(await request(path, { role: 'backup' }), 403, 'FORBIDDEN');
    expectError(await request(path, { role: null }), 401, 'UNAUTHORIZED');
    for (const authorization of ['bad', [bearer(keys, 'codex'), bearer(keys, 'zhizhou')]]) {
      expectError(await request(path, { headers: { authorization } }), 401, 'UNAUTHORIZED');
    }
    for (const headers of [{ origin: '' }, { origin: 'null' }, { 'Sec-Fetch-Site': '' }, { 'Sec-Fetch-X': '1' }]) {
      expectError(await request(path, { headers }), 403, 'FORBIDDEN');
      expectError(await request(backup, { method: 'POST', role: 'backup', headers }), 403, 'FORBIDDEN');
    }
    expectError(await request(agent + '/reminders'), 404, 'NOT_FOUND');
    const wrong = await request(path, { method: 'POST' });
    expectError(wrong, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(wrong.headers.allow, 'GET');
    assert.equal((await request(backup)).headers.allow, 'POST');
    expectError(await request(path, { body: 'x' }), 400, 'UNEXPECTED_BODY');
    expectError(await request(path, { headers: { 'transfer-encoding': 'chunked' } }), 400, 'UNEXPECTED_BODY');
  });

  await suite.test('tasks and receipts paginate strictly, preserving actor and all four receipt states', async t => {
    const { request, mailbox } = await startApi(t, keys);
    const ids = [await createTask(mailbox), await createTask(mailbox)];
    const tasks = agent + '/tasks';
    const receipts = agent + '/receipts';
    const first = await request(tasks + '?limit=1');
    assert.equal(first.status, 200);
    assert.ok(first.json.next_after);
    const page = tasks + '?limit=1&after=' + first.json.next_after;
    const second = await request(page);
    assert.equal(second.json.next_after, null);
    const items = [...first.json.items, ...second.json.items];
    assert.deepEqual(items.map(item => item.task_id).sort(), ids.toSorted());
    assert.equal((await request(tasks + '/' + ids[0])).json.task.title, '任务');
    expectError(await request(tasks + '/missing'), 404, 'TASK_NOT_FOUND');
    expectError(await request(agent + '/evidence/missing'), 404, 'EVIDENCE_NOT_FOUND');

    const ctx = { actor: 'zhizhou', channel: 'machine' };
    const op = operation('comment', { task_id: ids[0], body: '一' });
    await mailbox.applyOperation(ctx, op);
    const recent = await mailbox.applyOperation(ctx, operation('comment', { task_id: ids[1], body: '二' }));
    expectError(await request(page), 409, 'CURSOR_STALE');
    const latest = await request(receipts + '?limit=1');
    assert.equal(latest.json.next_before, recent.commit_seq);
    const prior = await request(receipts + '?before=' + recent.commit_seq);
    assert.deepEqual(prior.json.items.map(item => item.op_id), [op.op_id]);
    assert.equal(prior.json.next_before, null);
    assert.deepEqual((await request(receipts, { role: 'codex' })).json.items, []);
    for (const [id, role, status, state] of [
      [op.op_id, 'zhizhou', 200, 'found'],
      [op.op_id, 'codex', 404, 'not_found'],
      [issueOpId(1), 'zhizhou', 409, 'unknown_cross_epoch'],
      [issueOpId(3), 'zhizhou', 400, 'invalid_epoch'],
    ]) {
      const response = await request(receipts + '/' + id, { role });
      assert.equal(response.status, status);
      assert.equal(response.json.status, state);
      if (state === 'found') assert.equal(response.json.receipt.actor, role);
      else assert.deepEqual(response.json, { status: state });
    }
    expectError(await request(receipts + '/broken'), 400, 'INVALID_OP_ID');
    for (const value of ['NaN', '', '0', '1.5', '1e1', '-1', '9007199254740992', '%201']) {
      expectError(await request(tasks + '?limit=' + value), 400, 'INVALID_LIMIT');
      expectError(await request(receipts + '?before=' + value), 400, 'INVALID_CURSOR');
    }
    expectError(await request(tasks + '?limit=51'), 400, 'INVALID_LIMIT');
    expectError(await request(tasks + '?after=bogus'), 400, 'INVALID_CURSOR');
    expectError(await request(tasks + '?limit=1&limit=2'), 400, 'INVALID_QUERY');
    expectError(await request(receipts + '?actor=codex'), 400, 'INVALID_QUERY');
  });

  await suite.test('a large task defaults to 50 recent events with an exclusive cursor and strict limits', async t => {
    const { request, mailbox } = await startApi(t, keys);
    const task_id = await createTask(mailbox);
    const ctx = { actor: 'zhizhou', channel: 'machine' };
    const path = agent + '/tasks/' + task_id;
    const body = '评'.repeat(4000);
    await Promise.all(Array.from({ length: 200 }, () => mailbox.applyOperation(ctx, operation('comment', { task_id, body }))));
    const full = mailbox.getTask(ctx, task_id);
    assert.ok(Buffer.byteLength(JSON.stringify(full)) > 2 * 1024 * 1024);
    const { status, json } = await request(path);
    assert.equal(status, 200);
    assert.equal(json.events.length, 50);
    assert.ok(Buffer.byteLength(JSON.stringify(json)) < 1024 * 1024);
    assert.deepEqual(json.events, full.events.slice(-50));
    assert.equal(json.events_has_more, true);
    assert.equal(json.next_events_before, `${json.events[0].commit_seq}:${json.events[0].event_index}`);
    const second = await request(path + '?events_limit=100&events_before=' + json.next_events_before);
    assert.equal(second.status, 200);
    assert.deepEqual(second.json.events, full.events.slice(-150, -50));
    const oldest = await request(path + '?events_before=' + full.events[1].commit_seq + '%3A0');
    assert.deepEqual(oldest.json, {
      ...full, events: full.events.slice(0, 1), events_has_more: false, next_events_before: null,
      asks_has_more: false, next_asks_before: null, evidence_has_more: false, next_evidence_before: null,
    });
    for (const name of ['events', 'asks', 'evidence']) {
      for (const value of ['0', '', '-1', '01', '1.5', '1e1', '%201', '9007199254740992']) {
        expectError(await request(path + '?' + name + '_limit=' + value), 400, 'INVALID_LIMIT');
        expectError(await request(path + '?' + name + '_before=' + value), 400, 'INVALID_CURSOR');
      }
      expectError(await request(path + '?' + name + '_limit=101'), 400, 'INVALID_LIMIT');
    }
    for (const value of ['1', '0:0', '1:-1', '1:0:1', '1:9007199254740992']) {
      expectError(await request(path + '?events_before=' + value), 400, 'INVALID_CURSOR');
    }
    for (const query of ['limit=1', 'events_limit=1&events_limit=2', 'events_before=1:0&events_before=2:0',
      'asks_before=2&asks_before=1', 'evidence_limit=1&evidence_limit=2']) {
      expectError(await request(path + '?' + query), 400, 'INVALID_QUERY');
    }
  });

  await suite.test('long questions and evidence page independently within the response budget', async t => {
    const { request, mailbox } = await startApi(t, keys);
    const task_id = await createTask(mailbox);
    const ctx = { actor: 'zhizhou', channel: 'machine' };
    const path = agent + '/tasks/' + task_id;
    await Promise.all(Array.from({ length: 52 }, () => mailbox.applyOperation(ctx, operation('add_evidence', {
      task_id, criteria_rev: 1, criteria_ref: '一', origin_path: 'log.txt', target_ref: 'v1', content: '核对',
    }))));
    await Promise.all(Array.from({ length: 175 }, () => mailbox.applyOperation(ctx, operation('ask_question', {
      task_id, assigned_to: 'codex', body: '问'.repeat(4000),
    }))));
    const full = mailbox.getTask(ctx, task_id);
    assert.ok(Buffer.byteLength(JSON.stringify(full.asks)) > 2 * 1024 * 1024);
    const readPage = async query => {
      const { status, json } = await request(path + query);
      assert.equal(status, 200);
      assert.ok(Buffer.byteLength(JSON.stringify(json)) < 1536 * 1024);
      return json;
    };
    const first = await readPage('');
    assert.deepEqual(first.events, full.events.slice(-50));
    assert.deepEqual(first.asks, full.asks.slice(-50));
    assert.deepEqual(first.evidence_items, full.evidence_items.slice(-50));
    assert.equal(first.evidence_has_more, true);
    const older = await readPage(`?events_limit=1&asks_limit=2&asks_before=${first.next_asks_before}`
      + `&evidence_limit=1&evidence_before=${first.next_evidence_before}`);
    assert.deepEqual(older.asks, full.asks.slice(-52, -50));
    assert.deepEqual(older.evidence_items, full.evidence_items.slice(1, 2));
    assert.equal(older.events.length, 1);

    // With both limits at 100 the same long body occurs twice. Follow the actual
    // cursor of each collection even when byte limits shorten a page.
    for (const limit of [50, 100]) {
      let page = limit === 50 ? first : await readPage('?events_limit=100&asks_limit=100');
      const asks = [], events = [];
      for (;;) {
        asks.unshift(...page.asks);
        events.unshift(...page.events);
        assert.ok(asks.length <= full.asks.length && events.length <= full.events.length);
        assert.equal(page.asks_has_more, asks.length < full.asks.length);
        assert.equal(page.events_has_more, events.length < full.events.length);
        if (!page.asks_has_more && !page.events_has_more) break;
        page = await readPage(`?events_limit=${limit}&asks_limit=${limit}`
          + `&events_before=${page.next_events_before ?? '1:0'}&asks_before=${page.next_asks_before ?? 1}`);
      }
      assert.deepEqual(asks, full.asks);
      assert.deepEqual(events, full.events);
    }
  });

  await suite.test('online backup accepts no input or an empty object and returns only public manifest fields', async t => {
    const { request, mailbox } = await startApi(t, keys);
    const post = { method: 'POST', role: 'backup' };
    for (const options of [{}, { body: {} }, { body: {}, headers: { expect: '100-continue' } }]) {
      const response = await request(backup, { ...post, ...options });
      assert.equal(response.status, 200);
      assert.equal(response.continued, Boolean(options.headers));
      assert.deepEqual(Object.keys(response.json).sort(),
        ['activation_id', 'backup_id', 'commit_seq', 'created_at', 'epoch_gen', 'sha256']);
      assert.equal(response.json.activation_id, mailbox.activationId);
      assert.equal(response.json.epoch_gen, 2);
      assert.match(response.json.sha256, /^[a-f0-9]{64}$/);
    }
    for (const body of [null, [], { backupPath: 'custom' }, { actor: 'backup' }]) {
      assert.equal((await request(backup, { ...post, body })).status, 400);
    }
    expectError(await request(backup + '?path=x', post), 400, 'INVALID_QUERY');
    const expect = { expect: '100-continue' };
    for (const options of [
      { body: '{}', headers: expect },
      { headers: { ...expect, 'transfer-encoding': 'chunked' } },
      { body: {}, headers: { ...expect, 'content-type': ['application/json', 'application/json'] } },
    ]) {
      const response = await request(backup, { ...post, ...options });
      expectError(response, 415, 'UNSUPPORTED_MEDIA_TYPE');
      assert.equal(response.continued, false);
    }
  });

  await suite.test('all 12 machine actions commit and all 11 human actions are forbidden', async t => {
    const { request, mailbox } = await startApi(t, keys);
    const task_id = await createTask(mailbox);
    const accepted = new Set();
    async function apply(action, fields, role = 'zhizhou') {
      const op = operation(action, { task_id, ...fields });
      const response = await request(operationPath(op), { method: 'POST', body: op, role });
      assert.equal(response.status, 200, action);
      assert.equal(response.json.receipt.actor, role);
      assert.equal(response.json.receipt.channel, 'machine');
      assert.equal(response.json.receipt.action, action);
      accepted.add(action);
      return response.json.result;
    }

    await apply('comment', { body: '收到' });
    await apply('report_progress', { body: '准备中' });
    const question = await apply('ask_question', { assigned_to: 'codex', body: '能复核吗？' });
    await apply('answer_ask', { ask_id: question.ask_id, body: '可以' }, 'codex');
    const ask = await apply('request_evidence', { assigned_to: 'codex', body: '提供日志' });
    await apply('withdraw_ask', { ask_id: ask.ask_id });
    const start = await apply('start_work', { work_rev: 1 });
    const block = await apply('block_work', { work_rev: start.work_rev, reason: '等待依赖' });
    const resume = await apply('start_work', { work_rev: block.work_rev });
    const content = '"'.repeat(32 * 1024);
    const evidence = { criteria_rev: 1, criteria_ref: '测试', origin_path: 'log', target_ref: 'v1', content };
    const size = Buffer.byteLength(JSON.stringify(evidence));
    assert.ok(size > 64 * 1024 && size <= HTTP_MAX_BODY_BYTES);
    const { evidence_id } = await apply('add_evidence', evidence);
    const detail = await request(agent + '/evidence/' + evidence_id, { role: 'codex' });
    assert.equal(detail.status, 200);
    assert.equal(detail.json.content, content);
    assert.equal(detail.json.untrusted, true);
    assert.ok(detail.json.warning);
    const delivery = await apply('deliver', {
      work_rev: resume.work_rev, criteria_rev: 1, evidence_ids: [evidence_id], body: '请验收',
    });
    await apply('reverify', {
      criteria_rev: 1, delivery_event_id: delivery.delivery_event_id, result: 'pass',
    }, 'codex');
    await apply('raise_objection', { body: '还需解释' }, 'codex');

    assert.equal(ACTIONS.length, 23);
    assert.equal(accepted.size, 12);
    assert.deepEqual(accepted, new Set(MACHINE_ACTIONS));
    for (const action of ACTIONS.filter(name => !accepted.has(name))) {
      const op = operation(action, { task_id });
      for (const role of ['zhizhou', 'codex']) {
        expectError(await request(operationPath(op), { method: 'POST', body: op, role }), 403, 'FORBIDDEN');
      }
    }
  });

  await suite.test('JSON rejects ambiguous names, invalid UTF-8, forged fields and conflicting retries', async t => {
    const { request, mailbox } = await startApi(t, keys);
    const task_id = await createTask(mailbox);
    const op = operation('comment', { task_id, body: 'ok' });
    const path = operationPath(op);
    const post = body => request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const json = JSON.stringify(op);
    const prefix = json.slice(0, -1);
    for (const body of [
      '', '{', '[]', 'null', 'true', '""',
      Buffer.concat([Buffer.from(json.slice(0, -2)), Buffer.from([0xff]), Buffer.from('"}')]),
      prefix + ',"__proto__":{"actor":"xiaolong"}}',
      prefix + ',"nested":{"constructor":{"prototype":{}}}}',
      prefix + ',"nested":[{"x":1,"x":2}]}',
      prefix + ',"body":"changed"}',
      prefix + ',"\\u0062ody":"changed"}',
    ]) {
      expectError(await post(body), 400, 'INVALID_JSON');
    }
    for (const fields of [
      { actor: 'codex' }, { channel: 'web' }, { request_hash: 'x' }, { extra: 'x' },
      { op_id: issueOpId(2) }, { action: 'unknown' },
    ]) {
      expectError(await post({ ...op, ...fields }), 400, 'INVALID_OPERATION');
    }
    const receipt = agent + '/receipts/' + op.op_id;
    assert.equal((await request(receipt)).json.status, 'not_found');
    const valid = { ...op, body: 'escaped "body":{ "x":1, "x":2 } \\ quote' };
    const first = await post(valid);
    assert.equal(first.status, 200);
    assert.equal(first.json.deduplicated, false);
    const retry = await post(valid);
    assert.equal(retry.json.deduplicated, true);
    assert.equal(retry.json.commit_seq, first.json.commit_seq);
    expectError(await post(op), 409, 'OP_CONFLICT');
    assert.equal((await request(receipt)).json.status, 'found');
  });

  await suite.test('Expect waits for authentication, routing, content type and declared length', async t => {
    const { request, mailbox } = await startApi(t, keys);
    const op = operation('comment', { task_id: await createTask(mailbox), body: 'done' });
    const path = operationPath(op);
    const expect = { expect: '100-continue' };
    const large = 'x'.repeat(512 * 1024 + 1);
    const type = 'application/json';
    const post = { method: 'POST', body: op, headers: expect };
    for (const [options, status] of [
      [{ role: null }, 401],
      [{ role: 'backup' }, 403],
      [{ headers: { ...expect, origin: '' } }, 403],
      [{ headers: { ...expect, 'sec-fetch-site': '' } }, 403],
      [{ headers: { ...expect, authorization: [bearer(keys, 'codex'), bearer(keys, 'codex')] } }, 401],
      [{ headers: { expect: 'unsupported' } }, 417],
      [{ body: JSON.stringify(op) }, 415],
      [{ headers: { ...expect, 'content-type': 'text/plain' } }, 415],
      [{ headers: { ...expect, 'content-type': 'application/json; charset=utf-16' } }, 415],
      [{ headers: { ...expect, 'content-type': [type, type] } }, 415],
      [{ headers: { ...expect, 'content-type': type }, body: large }, 413],
    ]) {
      const result = await request(path, { ...post, ...options });
      assert.equal(result.continued, false);
      assert.equal(result.status, status);
    }
    const chunked = await request(path, {
      method: 'POST', body: large, headers: { 'content-type': type, 'transfer-encoding': 'chunked' },
    });
    expectError(chunked, 413, 'PAYLOAD_TOO_LARGE');
    const bytes = JSON.stringify(op).padEnd(512 * 1024);
    const success = await request(path, {
      method: 'POST', body: bytes, headers: { ...expect, 'content-type': 'Application/JSON; Charset=UTF-8' },
    });
    assert.equal(success.continued, true);
    assert.equal(success.status, 200);
    assert.equal(success.json.deduplicated, false);
  });

  await suite.test('shutdown during a partial POST prevents both commits and backups', async t => {
    let closing = false;
    const { mailbox, port, dataDir } = await startApi(t, keys, { isClosing: () => closing });
    const op = operation('comment', { task_id: await createTask(mailbox), body: 'done' });
    const before = await fs.readdir(dataDir);
    for (const [path, role, body] of [[operationPath(op), 'zhizhou', JSON.stringify(op)], [backup, 'backup', '{}']]) {
      closing = false;
      const req = http.request({
        host: '127.0.0.1', port, path, method: 'POST', agent: false,
        headers: {
          authorization: bearer(keys, role), expect: '100-continue',
          'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        },
      });
      try {
        const response = once(req, 'response');
        const ready = once(req, 'continue');
        req.write(body.slice(0, 1));
        await ready;
        closing = true;
        req.end(body.slice(1));
        const [res] = await response;
        let json = '';
        for await (const chunk of res.setEncoding('utf8')) json += chunk;
        expectError({ status: res.statusCode, json: JSON.parse(json) }, 503, 'MAILBOX_CLOSING');
      } finally {
        req.destroy();
      }
    }
    assert.equal(mailbox.getReceipt({ actor: 'zhizhou', channel: 'machine' }, op.op_id).status, 'not_found');
    assert.deepEqual(await fs.readdir(dataDir), before);
  });

  await suite.test('degraded and closing mailboxes reject all eight routes before accepting a body', async t => {
    let closing = false;
    const { request, mailbox } = await startApi(t, keys, { degraded: true, isClosing: () => closing });
    const op = operation('comment');
    const post = { method: 'POST', headers: { expect: '100-continue' } };
    const requests = [
      [agent + '/briefing'], [agent + '/tasks'], [agent + '/tasks/task'], [agent + '/evidence/item'],
      [agent + '/receipts'], [agent + '/receipts/' + op.op_id],
      [operationPath(op), { ...post, body: op }], [backup, { ...post, role: 'backup', body: {} }],
    ];
    for (const args of requests) {
      const result = await request(...args);
      expectError(result, 503, 'MAILBOX_DEGRADED');
      assert.equal(result.json.error.fault_code, mailbox.faultCode);
      assert.equal(result.json.error.fault_message, mailbox.faultMessage);
      assert.equal(result.continued, false);
    }
    closing = true;
    for (const args of requests) {
      const result = await request(...args);
      expectError(result, 503, 'MAILBOX_CLOSING');
      assert.equal(result.continued, false);
    }
  });

  await suite.test('unexpected failures never return internal text or stack traces', async t => {
    const { request } = await startApi(t, keys, {
      isClosing() { throw new Error('sensitive-path'); },
    });
    const result = await request(agent + '/briefing');
    expectError(result, 500, 'INTERNAL_ERROR');
    assert.doesNotMatch(JSON.stringify(result.json), /sensitive-path|stack|\.mjs/);
  });
});
