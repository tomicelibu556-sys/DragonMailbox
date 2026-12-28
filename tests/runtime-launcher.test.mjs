import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer as createListener, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { requestGracefulStop } from '../src/channels/control.mjs';
import { acquirePrivateDirLock, initKeys, readSecureRuntimeFile, writeSecureRuntimeFile } from '../src/channels/keys.mjs';
import { createServer } from '../src/channels/server.mjs';
import { acquireDirectoryLock, getGenerationDbPath } from '../src/core/database.mjs';
import { initDatabase } from '../src/core/mailbox-core.mjs';
import { resolveHomeLayout } from '../src/shared/home.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const entry = join(root, 'bin', 'dragonmailbox.mjs');
const windowsSession = '000000000000abcd:01dcbca777707000';
const guard = '--import=data:text/javascript;base64,' + Buffer.from(`
  import { registerHooks, syncBuiltinESMExports } from 'node:module';
  import childProcess from 'node:child_process';
  import { basename } from 'node:path';
  import { EventEmitter } from 'node:events';
  // Exercise the CLI independently of whether a launcher has been built here.
  const execFileSync = childProcess.execFileSync;
  childProcess.execFileSync = (exe, args, options) => {
    if (basename(exe) !== 'DragonMailbox-Launcher.exe') return execFileSync(exe, args, options);
    if (!options.windowsHide || args.length !== 1 || args[0] !== '--print-login-session') process.exit(88);
    return '${windowsSession}\\r\\n';
  };
  // Never launch a real browser. Simulate unavailable Edge and record the fallback target.
  const spawn = childProcess.spawn;
  childProcess.spawn = (exe, args, options) => {
    const name = basename(exe).toLowerCase();
    if (name === 'msedge.exe') throw new Error('Edge unavailable');
    if (name !== 'explorer.exe') return spawn(exe, args, options);
    if (options.shell || args.length !== 1 || args[0] !== process.env.EXPECT_OPEN_URL) process.exit(87);
    const child = new EventEmitter();
    child.unref = () => {};
    process.nextTick(() => child.emit('spawn'));
    process.stderr.write('explorer ' + args[0]);
    return child;
  };
  syncBuiltinESMExports();
  registerHooks({ load(url, context, next) {
    if (url === 'node:sqlite' || url.toLowerCase().includes('/src/core/')) process.exit(86);
    return next(url, context);
  }});
  process.on('exit', () => {
    if (process.moduleLoadList.includes('NativeModule sqlite')) process.exitCode = 86;
  });
`).toString('base64');

async function cli(layout, ...args) {
  const { stdout } = await run(process.execPath, [guard, entry, ...args, '--home-dir', layout.homeDir],
    { windowsHide: true });
  return JSON.parse(stdout);
}

async function fails(layout, code, ...args) {
  await assert.rejects(cli(layout, ...args), error => {
    assert.equal(error.code, 1, error.stderr);
    const diagnostic = JSON.parse(error.stderr).error;
    assert.equal(diagnostic.code, code);
    assert.match(diagnostic.message, /[\u4e00-\u9fff]/);
    return true;
  });
}

async function fixture(t) {
  const homeDir = await fs.mkdtemp(join(tmpdir(), 'dragon launcher-'));
  const layout = resolveHomeLayout(homeDir);
  const cleanup = new AsyncDisposableStack();
  cleanup.defer(() => fs.rm(homeDir, { recursive: true, force: true, maxRetries: 5 }));
  t.after(() => cleanup.disposeAsync());
  await initKeys(layout);
  const { epochGen } = await initDatabase({ dataDir: layout.dataDir });
  const file = name => ({ runtimeDir: layout.runtimeDir, instancePath: join(layout.runtimeDir, name) });
  return { ...layout, defaultPort: 0, cleanup, epochGen, control: file('control.json'), request: file('stop-request.json') };
}

async function stopIfRunning(layout) {
  if (await fs.stat(layout.instancePath).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })) await requestGracefulStop(layout);
}

async function waitRemoved(path) {
  const deadline = performance.now() + 10_000;
  while (await fs.lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })) {
    assert.ok(performance.now() < deadline, '文件未清理 ' + path);
    await delay(50);
  }
}

async function listen(port) {
  const listener = createListener(socket => socket.destroy());
  listener.listen(port, '127.0.0.1');
  await once(listener, 'listening');
  return listener;
}

async function assertReleased(layout, port) {
  for (const path of [layout.instancePath, layout.control.instancePath, layout.request.instancePath]) {
    await assert.rejects(fs.lstat(path), { code: 'ENOENT' });
  }
  await (await listen(port))[Symbol.asyncDispose]();
  await (await acquireDirectoryLock(layout.dataDir)).release();
  await (await acquirePrivateDirLock(layout.privateDir)).release();
}

test('动态端口前台冷启动在建库前阻塞停服，发布后才向已验证的实例停服', async t => {
  const layout = await fixture(t);
  const server = createServer({ homeDir: layout.homeDir, port: 0 });
  layout.cleanup.defer(() => server.close());
  const lstat = fs.lstat;
  let stopping;
  t.mock.method(fs, 'lstat', async (path, ...args) => {
    if (path === layout.dataDir && !stopping) {
      await assert.rejects(requestGracefulStop({ ...layout, timeoutMs: 200 }), { code: 'STOP_TIMEOUT' });
      await assert.rejects(fs.stat(layout.request.instancePath), { code: 'ENOENT' });
      stopping = requestGracefulStop({ ...layout, timeoutMs: 20_000 });
    }
    return lstat(path, ...args);
  });
  const address = await server.start();
  const result = await stopping;
  assert.equal(result.status, 'stopped');
  assert.equal(result.instance_id, address.instanceId);
  await assertReleased(layout, address.port);
});

test('默认端口被占用或动态端口实例丢失发现文件时，停服不能报告已停止', async t => {
  const layout = await fixture(t);
  const foreign = await listen(0);
  try {
    await assert.rejects(requestGracefulStop({ ...layout, defaultPort: foreign.address().port }),
      { code: 'HANDSHAKE_FAILED' });
  } finally {
    await foreign[Symbol.asyncDispose]();
  }
  const server = createServer({ homeDir: layout.homeDir, port: 0 });
  layout.cleanup.defer(() => server.close());
  const { instanceId } = await server.start();
  await fs.unlink(layout.control.instancePath);
  await assert.rejects(requestGracefulStop(layout), { code: 'HANDSHAKE_FAILED' });
  await fs.unlink(layout.instancePath);
  await assert.rejects(requestGracefulStop(layout), { code: 'HANDSHAKE_FAILED' });
  assert.equal(server.getAddress().instanceId, instanceId);
  await assert.rejects(fs.stat(layout.request.instancePath), { code: 'ENOENT' });
});

test('停服在数据锁和私有目录锁释放前保留发现和控制文件', async t => {
  const layout = await fixture(t);
  const locks = [await acquireDirectoryLock(layout.dataDir), await acquirePrivateDirLock(layout.privateDir)];
  for (const lock of locks) await lock.release();
  const server = createServer({ homeDir: layout.homeDir, port: 0 });
  layout.cleanup.defer(() => server.close());
  const { port } = await server.start();
  const dispose = Server.prototype[Symbol.asyncDispose];
  const releasing = new Map();
  // Node 24's mock.method does not restore symbol-keyed methods correctly.
  Server.prototype[Symbol.asyncDispose] = async function () {
    const pipe = this.address();
    if (!releasing.has(pipe) && locks.some(lock => lock.pipeName === pipe)) {
      await delay(200);
      releasing.set(pipe, await fs.readdir(layout.runtimeDir));
    }
    return dispose.call(this);
  };
  try {
    assert.equal((await requestGracefulStop(layout)).status, 'stopped');
  } finally {
    Server.prototype[Symbol.asyncDispose] = dispose;
  }
  assert.equal(releasing.size, 2);
  for (const files of releasing.values()) {
    assert.ok(files.includes('instance.json') && files.includes('control.json'));
  }
  await assertReleased(layout, port);
});

test('发现文件提前消失时先等私有锁，数据锁仍占用则超时且不更改诊断文件', async t => {
  const layout = await fixture(t);
  const privateLock = await acquirePrivateDirLock(layout.privateDir);
  await privateLock.release();
  const server = createServer({ homeDir: layout.homeDir, port: 0 });
  layout.cleanup.defer(() => server.close());
  const { port } = await server.start();
  let dataLock, diagnostic;
  const dispose = Server.prototype[Symbol.asyncDispose];
  Server.prototype[Symbol.asyncDispose] = async function () {
    if (!dataLock && this.address() === privateLock.pipeName) {
      // The real listener and database have closed. Leave only the private
      // lock, then only an independent data lock, through multiple polls.
      await fs.unlink(layout.instancePath);
      await fs.unlink(layout.control.instancePath);
      await delay(500);
      dataLock = await acquireDirectoryLock(layout.dataDir);
      diagnostic = await fs.readFile(dataLock.lockFilePath, 'utf8');
    }
    return dispose.call(this);
  };
  try {
    await assert.rejects(requestGracefulStop({ ...layout, timeoutMs: 4000 }), { code: 'STOP_TIMEOUT' });
    await server.close();
    assert.ok(dataLock);
    await assert.rejects(requestGracefulStop(layout), { code: 'HANDSHAKE_FAILED' });
    assert.equal(await fs.readFile(dataLock.lockFilePath, 'utf8'), diagnostic);
  } finally {
    Server.prototype[Symbol.asyncDispose] = dispose;
    await dataLock?.release();
  }
  await assertReleased(layout, port);
});

test('旧实例释放目录锁后延迟清理，新实例发布的两个文件仍保留，最终删除也持启动锁', async t => {
  const layout = await fixture(t);
  const old = createServer({ homeDir: layout.homeDir, port: 0 });
  const next = createServer({ homeDir: layout.homeDir, port: 0 });
  layout.cleanup.defer(() => old.close());
  layout.cleanup.defer(() => next.close());
  await old.start();
  const realpath = fs.realpath;
  // Stall cleanup just before it acquires the runtime pipe.
  const hook = t.mock.method(fs, 'realpath', async (path, ...args) => {
    if (path === layout.runtimeDir) {
      hook.mock.restore();
      await next.start();
    }
    return realpath(path, ...args);
  });
  await old.close();
  const { instanceId } = next.getAddress();
  for (const file of [layout, layout.control]) {
    assert.equal(JSON.parse(await readSecureRuntimeFile(file)).instance_id, instanceId);
  }
  const unlink = fs.unlink;
  let checked = 0;
  t.mock.method(fs, 'unlink', async path => {
    if ([layout.instancePath, layout.control.instancePath].includes(path)) {
      await assert.rejects(acquirePrivateDirLock(layout.runtimeDir), { code: 'EDATADIRLOCKED' });
      checked++;
    }
    return unlink(path);
  });
  await next.close();
  assert.equal(checked, 2);
});

test('目录覆盖时停服确认探测实例实际目录锁，不依赖默认数据目录', async t => {
  const homeDir = await fs.mkdtemp(join(tmpdir(), 'dragon override-home-'));
  const overrideRoot = await fs.mkdtemp(join(tmpdir(), 'dragon override-data-'));
  const custom = resolveHomeLayout(overrideRoot);
  const cleanup = new AsyncDisposableStack();
  cleanup.defer(() => fs.rm(homeDir, { recursive: true, force: true, maxRetries: 5 }));
  cleanup.defer(() => fs.rm(overrideRoot, { recursive: true, force: true, maxRetries: 5 }));
  t.after(() => cleanup.disposeAsync());
  const home = resolveHomeLayout(homeDir);
  await initKeys({ ...custom, runtimeDir: home.runtimeDir });
  await initDatabase({ dataDir: custom.dataDir });

  // Normal stop must succeed even though default homeDir/data does not exist.
  const normal = createServer({ homeDir, dataDir: custom.dataDir, privateDir: custom.privateDir, port: 0 });
  cleanup.defer(() => normal.close());
  const { port: normalPort } = await normal.start();
  const control = { runtimeDir: home.runtimeDir, instancePath: join(home.runtimeDir, 'control.json') };
  const request = { runtimeDir: home.runtimeDir, instancePath: join(home.runtimeDir, 'stop-request.json') };
  const record = JSON.parse(await readSecureRuntimeFile(control));
  assert.deepEqual(Object.keys(record).sort(),
    ['control_token', 'data_lock_id', 'instance_id', 'pid', 'private_lock_id']);
  assert.match(record.data_lock_id, /^[0-9a-f]{32}$/);
  assert.match(record.private_lock_id, /^[0-9a-f]{32}$/);
  assert.equal((await requestGracefulStop({ homeDir, defaultPort: 0 })).status, 'stopped');
  await assertReleased({ ...home, dataDir: custom.dataDir, privateDir: custom.privateDir, control, request }, normalPort);

  // If discovery files disappear early while the overridden data lock is still held,
  // stop must time out instead of falsely reporting stopped against missing default dirs.
  const privateLock = await acquirePrivateDirLock(custom.privateDir);
  await privateLock.release();
  const held = createServer({ homeDir, dataDir: custom.dataDir, privateDir: custom.privateDir, port: 0 });
  cleanup.defer(() => held.close());
  const { port: heldPort } = await held.start();
  let dataLock;
  const dispose = Server.prototype[Symbol.asyncDispose];
  Server.prototype[Symbol.asyncDispose] = async function () {
    if (!dataLock && this.address() === privateLock.pipeName) {
      await fs.unlink(home.instancePath);
      await fs.unlink(control.instancePath);
      dataLock = await acquireDirectoryLock(custom.dataDir);
    }
    return dispose.call(this);
  };
  try {
    await assert.rejects(requestGracefulStop({ homeDir, defaultPort: 0, timeoutMs: 4000 }), { code: 'STOP_TIMEOUT' });
    assert.ok(dataLock);
  } finally {
    Server.prototype[Symbol.asyncDispose] = dispose;
    await dataLock?.release();
  }
  await held.close();
  await assertReleased({ ...home, dataDir: custom.dataDir, privateDir: custom.privateDir, control, request }, heldPort);
});

test('受保护的控制文件隔离令牌，拒绝错误身份、过期、伪造和未受保护的停服请求', async t => {
  const layout = await fixture(t);
  const { control, request } = layout;
  const server = createServer({ homeDir: layout.homeDir, port: 0 });
  layout.cleanup.defer(() => server.close());
  await writeSecureRuntimeFile(request, JSON.stringify({ instance_id: randomUUID() }));
  const { instanceId, port } = await server.start();
  await assert.rejects(fs.lstat(request.instancePath), { code: 'ENOENT' });
  const record = JSON.parse(await readSecureRuntimeFile(control));
  assert.equal(record.instance_id, instanceId);
  assert.equal(record.pid, process.pid);
  assert.match(record.control_token, /^[a-f0-9]{64}$/);
  const discovery = await fs.readFile(layout.instancePath, 'utf8');
  assert.ok(!discovery.includes(record.control_token) && !discovery.includes('control_token'));
  const valid = () => ({ ...record, requested_at: new Date().toISOString() });
  for (const changes of [
    { instance_id: randomUUID() }, { pid: record.pid + 1 },
    { requested_at: '2000-01-01T00:00:00.000Z' }, { control_token: '0'.repeat(64) },
  ]) {
    await writeSecureRuntimeFile(request, JSON.stringify({ ...valid(), ...changes }));
    await waitRemoved(request.instancePath);
    assert.equal(server.getAddress()?.instanceId, instanceId);
  }
  // A plain Windows file inherits the directory ACL and lacks a protected DACL.
  await fs.writeFile(request.instancePath, JSON.stringify(valid()), { mode: 0o644 });
  await waitRemoved(request.instancePath);
  assert.equal(server.getAddress()?.instanceId, instanceId);
  await writeSecureRuntimeFile(control, JSON.stringify({ ...record, pid: record.pid + 1 }));
  await assert.rejects(requestGracefulStop(layout), { code: 'HANDSHAKE_FAILED' });
  await assert.rejects(fs.lstat(request.instancePath), { code: 'ENOENT' });
  await writeSecureRuntimeFile(control, JSON.stringify({ ...record, control_token: 'f'.repeat(64) }));
  await fails(layout, 'STOP_TIMEOUT', 'stop', '--timeout-ms', '1000');
  await waitRemoved(request.instancePath);
  assert.equal(server.getAddress()?.instanceId, instanceId);
  await fs.unlink(control.instancePath);
  await fs.writeFile(control.instancePath, JSON.stringify(record), { mode: 0o644 });
  await assert.rejects(requestGracefulStop(layout), { code: 'ERR_UNSAFE_ACL' });
  await writeSecureRuntimeFile(control, JSON.stringify(record));
  assert.equal((await requestGracefulStop(layout)).status, 'stopped');
  await assertReleased(layout, port);
});

test('并发冷启动只产生一个进程，热启动及降级实例复用，正常停服释放端口与锁', async t => {
  const layout = await fixture(t);
  const log = join(layout.runtimeDir, 'server.log');
  await fs.writeFile(log, Buffer.alloc(2 * 1024 * 1024 + 1));
  layout.cleanup.defer(() => stopIfRunning(layout));
  const start = () => cli(layout, 'start-bg', '--port', '0');
  const [first, second] = await Promise.all([start(), start()]);
  assert.deepEqual([first.status, second.status].sort(), ['already_running', 'started']);
  assert.equal(first.pid, second.pid);
  assert.equal(first.instance_id, second.instance_id);
  assert.equal(first.mode, 'ok');
  assert.equal((await fs.stat(log + '.1')).size, 2 * 1024 * 1024 + 1);
  assert.deepEqual(await start(), { ...first, status: 'already_running' });
  if (process.platform === 'win32') {
    const url = 'http://127.0.0.1:' + first.port + '/';
    const { stdout, stderr } = await run(process.execPath, [guard, entry, 'open', '--home-dir', layout.homeDir],
      { windowsHide: true, env: { ...process.env, EXPECT_OPEN_URL: url } });
    assert.deepEqual(JSON.parse(stdout), { ...first, status: 'already_running', url });
    assert.equal(stderr, 'explorer ' + url);
  }
  const output = await fs.readFile(log, 'utf8');
  assert.equal(output.match(/instance_id=/g)?.length, 1);
  assert.doesNotMatch(output, /[a-f0-9]{64}/i);
  assert.equal((await cli(layout, 'briefing', '--actor', 'codex')).source, 'online');
  const stopped = await cli(layout, 'stop');
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.pid, first.pid);
  await assertReleased(layout, first.port);
  if (process.platform === 'win32') {
    assert.deepEqual(await cli(layout, 'start-bg', '--autostart', '--port', '0'),
      { status: 'skipped_stopped_this_login' });
  }
  assert.deepEqual(await requestGracefulStop(layout), { status: 'already_stopped' });
  await fs.unlink(getGenerationDbPath(layout.dataDir, layout.epochGen));
  const degraded = await start();
  assert.equal(degraded.status, 'started');
  assert.equal(degraded.mode, 'degraded');
  assert.deepEqual(await start(), { ...degraded, status: 'already_running' });
  assert.equal((await cli(layout, 'stop')).status, 'stopped');
  await assertReleased(layout, degraded.port);
});

test('不同登录互不覆盖，手动打开只恢复当前登录，复用 LUID 的新登录可自动启动', async t => {
  const layout = await fixture(t);
  const marker = { runtimeDir: layout.runtimeDir, instancePath: join(layout.runtimeDir, 'login-stopped.json') };
  const session = windowsSession;
  const next = '000000000000abce';
  const reboot = '000000000000abcd:01dcbca777707001';
  const auto = id => cli(layout, 'start-bg', '--port', '0', '--autostart', '--login-session', id);
  const stop = id => cli(layout, 'stop', '--login-session', id);
  layout.cleanup.defer(() => stopIfRunning(layout));
  if (process.platform !== 'win32') await fails(layout, 'INVALID_ARGUMENT', 'start-bg', '--autostart');
  await fails(layout, 'INVALID_ARGUMENT', 'stop', '--login-session', 'not-hex');
  await fails(layout, 'INVALID_ARGUMENT', 'stop', '--login-session', 'abcd:');
  assert.equal((await auto(session)).status, 'started');
  assert.equal((await stop(session)).status, 'stopped');
  assert.equal((await requestGracefulStop({ ...layout, loginSession: next })).status, 'already_stopped');
  const saved = JSON.parse(await readSecureRuntimeFile(marker));
  assert.equal(saved.schema_version, 1);
  assert.deepEqual(Object.keys(saved.sessions), [session, next]);
  assert.deepEqual(await auto(session.toUpperCase()), { status: 'skipped_stopped_this_login' });
  assert.deepEqual(await auto(next), { status: 'skipped_stopped_this_login' });
  await assert.rejects(fs.stat(layout.instancePath), { code: 'ENOENT' });
  const fresh = await auto(reboot);
  assert.equal(fresh.status, 'started');
  if (process.platform === 'win32') {
    const url = 'http://127.0.0.1:' + fresh.port + '/';
    const { stderr } = await run(process.execPath, [
      guard, entry, 'open', '--home-dir', layout.homeDir,
    ], { windowsHide: true, env: { ...process.env, EXPECT_OPEN_URL: url } });
    assert.equal(stderr, 'explorer ' + url);
  } else {
    await cli(layout, 'start-bg', '--port', '0', '--login-session', session);
  }
  assert.deepEqual(JSON.parse(await readSecureRuntimeFile(marker)).sessions, { [next]: saved.sessions[next] });
  assert.equal((await auto(session)).status, 'already_running');
  assert.equal((await auto(next)).status, 'skipped_stopped_this_login');
  await cli(layout, 'start-bg', '--login-session', next);
  await assert.rejects(fs.stat(marker.instancePath), { code: 'ENOENT' });
});

test('停服标记兼容旧记录，保留最近 32 次不同登录，拒绝畸形集合', async t => {
  const layout = await fixture(t);
  const marker = { runtimeDir: layout.runtimeDir, instancePath: join(layout.runtimeDir, 'login-stopped.json') };
  const id = i => i.toString(16).padStart(16, '0');
  const stop = loginSession => requestGracefulStop({ ...layout, loginSession });
  await writeSecureRuntimeFile(marker, JSON.stringify({ login_session: id(0) }));
  await stop(id(1));
  assert.deepEqual(Object.keys(JSON.parse(await readSecureRuntimeFile(marker)).sessions), [id(0), id(1)]);
  const entries = Array.from({ length: 32 }, (_, i) => [id(i), new Date(i).toISOString()]);
  await writeSecureRuntimeFile(marker, JSON.stringify({ schema_version: 1, sessions: Object.fromEntries(entries) }));
  await stop(id(0));
  await stop(id(32));
  const saved = JSON.parse(await readSecureRuntimeFile(marker));
  assert.deepEqual(Object.keys(saved.sessions), [...entries.slice(2).map(([key]) => key), id(0), id(32)]);
  await writeSecureRuntimeFile(marker, JSON.stringify({ schema_version: 1, sessions: [] }));
  await assert.rejects(stop(id(33)), { code: 'INVALID_LOGIN_MARKER' });
});

test('陌生端口、数据目录锁、错误的挑战响应均拒绝启动或打开浏览器', async t => {
  const layout = await fixture(t);
  const foreign = await listen(0);
  layout.cleanup.defer(() => foreign[Symbol.asyncDispose]());
  const port = String(foreign.address().port);
  await fails(layout, 'EADDRINUSE', 'start-bg', '--port', port);
  await fails(layout, 'EADDRINUSE', 'open', '--port', port);
  const lock = await acquireDirectoryLock(layout.dataDir);
  try {
    await fails(layout, 'EDATADIRLOCKED', 'start-bg', '--port', '0');
  } finally {
    await lock.release();
  }
  await writeSecureRuntimeFile(layout, JSON.stringify({
    service: 'DragonMailbox', protocol_version: 2, instance_id: randomUUID(), pid: process.pid,
    port: Number(port), status: 'ok', writable: true, epoch_gen: 1, activation_id: randomUUID(),
    handshake_secret: '1'.repeat(64),
  }));
  for (const command of ['start-bg', 'open', 'stop']) await fails(layout, 'HANDSHAKE_FAILED', command);
  await assert.rejects(fs.lstat(layout.request.instancePath), { code: 'ENOENT' });
});

test('help 列出管理命令，Agent 参数检查不加载数据库', async () => {
  const { stdout } = await run(process.execPath, [guard, entry, 'help'], { windowsHide: true });
  for (const name of ['start-bg', 'open', 'stop', '--timeout-ms']) assert.ok(stdout.includes(name));
  await fails({ homeDir: root }, 'INVALID_ACTOR', 'briefing', '--actor', 'backup');
});

test('Windows PowerShell 能解析全部启动脚本，无需注册任务或创建快捷方式',
  { skip: process.platform !== 'win32' }, async () => {
    const script = `
      $ErrorActionPreference = 'Stop'
      foreach ($name in 'build-launcher','autostart','create-shortcut') {
        $path = Join-Path $PWD ("scripts/" + $name + ".ps1")
        $tokens = $errors = $null
        $null = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
        if ($errors.Count) { throw ($errors | Out-String) }
      }
    `;
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { cwd: root, windowsHide: true });
  });
