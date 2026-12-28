#!/usr/bin/env node

import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createMailboxClient, MailboxClientError } from '../src/channels/client.mjs';
import { resolveHomeLayout } from '../src/shared/home.mjs';
import { isEntityId, parseOpId } from '../src/shared/protocol.mjs';

const help = `用法  dragonmailbox <命令> [--home-dir <dir>] [选项]
目录优先级  --home-dir > DRAGONMAILBOX_HOME > 系统默认信箱目录

本机管理
  init
  serve [--host 127.0.0.1] [--port 4410]    端口可选 0 或 1024..65535
  start-bg [--port 4410]                   静默启动或复用当前信箱
  open [--port 4410]                       启动或复用信箱并打开本机网页
  stop [--timeout-ms 10000]                请求当前信箱正常停服
  start-bg --autostart                     本次登录主动停服后跳过自动启动
  start-bg、open、stop 默认通过 Windows 启动器读取登录会话
  可传 --login-session <hex[:hex]> 指定登录身份及登录时间
  backup [--offline]                       默认在线，离线备份需先停服
  restore --backup-id <id>                 需先停服
  rotate-keys [--target all|zhizhou|codex|backup]  可重复或用逗号分隔，默认 all
  health                                   无需身份

业务命令需指定 --actor zhizhou|codex 或设置 DRAGONMAILBOX_ACTOR
  briefing [--no-offline-fallback]
  tasks [--after <cursor>] [--limit <n>]
  task <task_id> [--events-limit <n>] [--events-before <seq:idx>]
                 [--asks-limit <n>] [--asks-before <cursor>]
                 [--evidence-limit <n>] [--evidence-before <cursor>]
      事件、提问、证据分别分页，每页 1 至 100 条，默认各 50 条。
      将 next_events_before、next_asks_before、next_evidence_before 原样传给对应的 --*-before 选项。
  evidence <evidence_id>
  receipts [--before <seq>] [--limit <n>]
  receipt <op_id>
  op --prepare
  op --op-id <op_id> (--file <path> | --stdin) [--activation-id <id>]

请先用 op --prepare 获取编号和激活身份，再提交 UTF-8 JSON 对象（上限 512 KiB）。
提交结果未知时，请先用 receipt 查询原编号，切勿自动重试。
  help | --help | -h`;

const string = { type: 'string' };
const flag = { type: 'boolean' };
const commands = {
  init: {},
  serve: { host: string, port: string },
  'start-bg': { port: string, autostart: flag, 'login-session': string },
  open: { port: string, 'login-session': string },
  stop: { 'timeout-ms': string, 'login-session': string },
  backup: { offline: flag },
  restore: { 'backup-id': string },
  'rotate-keys': { target: { type: 'string', multiple: true } },
  health: { actor: string },
  briefing: { actor: string, 'no-offline-fallback': flag },
  tasks: { actor: string, after: string, limit: string },
  task: {
    actor: string, 'events-limit': string, 'events-before': string,
    'asks-limit': string, 'asks-before': string, 'evidence-limit': string, 'evidence-before': string,
  },
  evidence: { actor: string },
  receipts: { actor: string, before: string, limit: string },
  receipt: { actor: string },
  op: { actor: string, prepare: flag, 'op-id': string, file: string, stdin: flag, 'activation-id': string },
};

function reject(message, code = 'INVALID_ARGUMENT') {
  throw new MailboxClientError(code, message);
}

function parse(command, args) {
  if (args.some(arg => /^--human-override(?:=|$)/.test(arg))) {
    reject('机器通道禁止 --human-override。', 'FORBIDDEN');
  }
  if (!Object.hasOwn(commands, command)) reject('未知命令，请运行 dragonmailbox help。');
  const options = { 'home-dir': string, help: { type: 'boolean', short: 'h' }, ...commands[command] };
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, tokens: true });
  } catch {
    reject('选项无效或缺少参数，请运行 dragonmailbox help。');
  }
  const seen = new Set();
  for (const { kind, name, value } of parsed.tokens) {
    if (kind !== 'option') continue;
    if (name === 'actor' && !['zhizhou', 'codex'].includes(value)) {
      reject('机器身份只允许 zhizhou 或 codex。', 'INVALID_ACTOR');
    }
    if (seen.has(name) && !options[name].multiple) reject('选项不能重复 --' + name);
    if (typeof value === 'string' && !value.trim()) reject('选项不能为空 --' + name);
    seen.add(name);
  }
  const needsId = ['task', 'evidence', 'receipt'].includes(command);
  if (!parsed.values.help && parsed.positionals.length !== (needsId ? 1 : 0)) {
    reject(needsId ? '请指定一个资源编号。' : '命令不接受额外参数。');
  }
  const session = parsed.values['login-session'];
  if (session !== undefined) {
    if (!/^[0-9a-f]{1,16}(?::[0-9a-f]{1,16})?$/i.test(session)) reject('--login-session 必须是十六进制登录身份，可附加 :登录时间。');
    parsed.values['login-session'] = session.toLowerCase().split(':').map(part => part.padStart(16, '0')).join(':');
  }
  return { ...parsed.values, id: parsed.positionals[0] };
}

async function currentLoginSession() {
  if (process.platform !== 'win32') return;
  const launcher = join(import.meta.dirname, '..', 'DragonMailbox-Launcher.exe');
  const { execFileSync } = await import('node:child_process');
  try {
    const session = execFileSync(launcher, ['--print-login-session'], {
      windowsHide: true, encoding: 'ascii', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 256,
    }).trim();
    if (/^[0-9a-f]{16}:[0-9a-f]{16}$/.test(session)) return session;
  } catch (error) {
    if (error.code === 'ENOENT') return;
  }
  reject('无法读取 Windows 登录会话，请检查启动器版本。', 'LOGIN_SESSION_FAILED');
}

// JSON.parse discards earlier duplicate names, which could hide a conflicting
// op_id or epoch_gen. Count top-level members in the already validated source.
function memberCount(text) {
  let depth = 0, count = 0;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}:]/g)) {
    if (token === '{') depth++;
    if (token === '}') depth--;
    if (token === ':' && depth === 1) count++;
  }
  return count;
}

async function readOperation(path) {
  const chunks = [];
  let size = 0;
  for await (const chunk of path ? createReadStream(path) : process.stdin) {
    size += chunk.length;
    if (size > 512 * 1024) reject('操作 JSON 超过 512 KiB。', 'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  let text, body;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    body = JSON.parse(text);
  } catch {
    reject('操作必须是有效的 UTF-8 JSON。', 'INVALID_JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    reject('操作必须是 JSON 对象。', 'INVALID_JSON');
  }
  if (memberCount(text) !== Object.keys(body).length) reject('操作字段不能重复。', 'INVALID_JSON');
  return body;
}

async function operation(client, options) {
  const { prepare, 'op-id': opId, 'activation-id': activationId, file, stdin } = options;
  if (prepare) {
    if (opId || activationId || file || stdin) reject('--prepare 不能与提交选项并用。');
    return client.prepareOp();
  }
  if (!opId) reject('请先用 op --prepare 获取编号，提交时必须明确指定 --op-id。');
  const parsed = parseOpId(opId);
  if (!parsed) reject('操作编号格式无效。', 'INVALID_OP_ID');
  if (Boolean(file) === Boolean(stdin)) reject('--file 和 --stdin 必须且只能指定一个。');
  const body = await readOperation(file);
  if ('actor' in body || 'channel' in body) reject('操作正文禁止包含 actor 或 channel。', 'INVALID_OPERATION');
  if ('op_id' in body && body.op_id !== opId) reject('正文 op_id 与 --op-id 冲突。', 'OP_ID_MISMATCH');
  if ('epoch_gen' in body && body.epoch_gen !== parsed.epochGen) {
    reject('正文 epoch_gen 与操作编号代次冲突。', 'EPOCH_MISMATCH');
  }
  if (activationId && 'activation_id' in body && body.activation_id !== activationId) {
    reject('正文 activation_id 与 --activation-id 冲突。', 'ACTIVATION_MISMATCH');
  }
  return client.applyOp({ ...body, op_id: opId, epoch_gen: parsed.epochGen }, { expectedActivationId: activationId });
}

function databaseInfo({ epochGen, activationId, commitSeq, briefingSynced, briefingLagging, backupId }) {
  return {
    epoch_gen: epochGen, activation_id: activationId, commit_seq: commitSeq,
    briefing_synced: briefingSynced, briefing_lagging: briefingLagging, backup_id: backupId,
  };
}

function backupInfo({ backup_id, epoch_gen, activation_id, commit_seq, created_at, sha256 }) {
  return { backup_id, epoch_gen, activation_id, commit_seq, created_at, sha256 };
}

function parsePort(port = '4410') {
  const number = Number(port);
  if (!/^\d+$/.test(port) || (number !== 0 && (number < 1024 || number > 65535))) {
    reject('端口必须为 0 或 1024 到 65535 之间的整数。');
  }
  return number;
}

async function serve(homeDir, { host = '127.0.0.1', port }) {
  if (host !== '127.0.0.1') reject('服务仅允许绑定 127.0.0.1。');
  const number = parsePort(port);
  const { createServer } = await import('../src/channels/server.mjs');
  const { promise: stopped, resolve: stop } = Promise.withResolvers();
  const server = createServer({ homeDir, host, port: number, onStop: stop });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const { url, instanceId, epochGen, dataDir } = await server.start();
    const mode = epochGen === null ? 'degraded' : 'active';
    console.log(`DragonMailbox ${url}  instance_id=${instanceId}  mode=${mode}  epoch_gen=${epochGen}  data_dir=${dataDir}`);
    await stopped;
  } finally {
    // The server owns the shutdown grace period and releases the directory lock.
    await server.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function openServerLog(runtimeDir) {
  const fs = await import('node:fs/promises');
  const path = join(runtimeDir, 'server.log');
  const info = await statIfPresent(path, fs.lstat);
  if (info && (!info.isFile() || info.nlink !== 1)) reject(diagnostics.ERR_UNSAFE_ACL, 'ERR_UNSAFE_ACL');
  const rotate = info?.size > 2 * 1024 * 1024;
  if (rotate) await fs.rename(path, path + '.1');
  const log = await fs.open(path, info && !rotate ? 'a+' : 'ax+', 0o600);
  const opened = await log.stat();
  if (!opened.isFile() || opened.nlink !== 1 || (info && !rotate &&
      (opened.dev !== info.dev || opened.ino !== info.ino))) {
    await log.close();
    reject(diagnostics.ERR_UNSAFE_ACL, 'ERR_UNSAFE_ACL');
  }
  return { log, offset: opened.size };
}

async function startupFailure(log, offset) {
  // Only forward known diagnostic codes from this spawn, never raw log contents.
  const { size } = await log.stat();
  const buffer = Buffer.alloc(Math.min(4096, Math.max(0, size - offset)));
  await log.read(buffer, 0, buffer.length, size - buffer.length);
  let code;
  try {
    code = JSON.parse(buffer.toString().trim().split('\n').at(-1)).error.code;
  } catch { /* The child may have exited before writing a CLI diagnostic. */ }
  if (Object.hasOwn(diagnostics, code)) reject(diagnostics[code], code);
  reject('信箱进程在就绪前退出，请检查 runtime/server.log。', 'START_FAILED');
}

async function startBackground({ homeDir, runtimeDir }, { port: portOption, autostart, 'login-session': session }) {
  const port = parsePort(portOption);
  const { acquireCommandLock, acquireStartupLock, checkLoginStop, runningInstance } = await import('../src/channels/control.mjs');
  const { setTimeout: delay } = await import('node:timers/promises');
  let lock, startup;
  try {
    lock = await acquireCommandLock(homeDir, 20_000);
    if (lock) startup = await acquireStartupLock(runtimeDir, 20_000);
  } catch (error) {
    await lock?.release();
    if (error.code === 'ENOENT') reject(diagnostics.DATA_DIR_MISSING, 'DATA_DIR_MISSING');
    throw error;
  }
  try {
    if (!startup) reject('等待其他启动命令超时。', 'START_TIMEOUT');
    try {
      if (await checkLoginStop(runtimeDir, session, autostart)) {
        return { status: 'skipped_stopped_this_login' };
      }
      const active = await runningInstance(homeDir, 3000);
      if (active) return { status: 'already_running', ...active };
    } finally {
      // The child acquires this lock before binding and publishing.
      await startup.release();
    }

    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const { fileURLToPath } = await import('node:url');
    const { lstat } = await import('node:fs/promises');
    const controlPath = join(runtimeDir, 'control.json');
    const previous = await statIfPresent(controlPath, lstat);
    const { log, offset } = await openServerLog(runtimeDir);
    try {
      const child = spawn(process.execPath, [
        fileURLToPath(import.meta.url), 'serve', '--home-dir', homeDir, '--port', String(port),
      ], { detached: true, stdio: ['ignore', log.fd, log.fd], windowsHide: true });
      await once(child, 'spawn');
      child.unref();
      const deadline = performance.now() + 15_000;
      while (performance.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null) await startupFailure(log, offset);
        // Do not probe stale discovery data while serve is still binding or opening the database.
        const published = await statIfPresent(controlPath, lstat);
        if (published && (published.ino !== previous?.ino || published.birthtimeMs !== previous?.birthtimeMs)) {
          const health = await runningInstance(homeDir, Math.max(1, Math.ceil(deadline - performance.now())));
          if (health && performance.now() <= deadline) {
            if (health.pid !== child.pid || (port && health.port !== port)) {
              reject('新启动的信箱实例身份不符。', 'HANDSHAKE_FAILED');
            }
            return { status: 'started', ...health };
          }
        }
        await delay(150);
      }
      reject('等待信箱启动超时，请检查 runtime/server.log。', 'START_TIMEOUT');
    } finally {
      await log.close();
    }
  } finally {
    await lock?.release();
  }
}

async function openBrowser(port) {
  if (process.platform !== 'win32') reject('此命令需要 Windows 桌面。', 'OPEN_FAILED');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const url = 'http://127.0.0.1:' + port + '/';
  const candidates = new Set();
  for (const base of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
    if (base) candidates.add(join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  }
  candidates.add(join(process.env.SystemRoot, 'explorer.exe'));
  for (const exe of candidates) {
    try {
      const browser = spawn(exe, [url], { detached: true, stdio: 'ignore' });
      await once(browser, 'spawn');
      browser.unref();
      return url;
    } catch { /* Try the next absolute installation path. */ }
  }
  reject('无法启动浏览器，请检查 Edge 或系统默认浏览器。', 'OPEN_FAILED');
}

async function statIfPresent(path, inspect = stat) {
  try {
    return await inspect(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function isGitMarker(markerPath) {
  const info = await statIfPresent(markerPath);
  if (!info) return false;
  if (info.isFile()) {
    try {
      return /^gitdir:\s*\S+/i.test(await readFile(markerPath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }
  if (info.isDirectory()) {
    // Match Git repository layout so an empty stray .git folder does not block valid paths.
    const head = await statIfPresent(join(markerPath, 'HEAD'));
    const objects = await statIfPresent(join(markerPath, 'objects'));
    return Boolean(head?.isFile() && objects?.isDirectory());
  }
  return false;
}

async function rejectGitWorkdir(homeDir) {
  for (let dir = homeDir; ; dir = dirname(dir)) {
    if (await isGitMarker(join(dir, '.git'))) reject(diagnostics.ERR_GIT_WORKDIR, 'ERR_GIT_WORKDIR');
    if (dir === dirname(dir)) return;
  }
}

async function main([command, ...args]) {
  if (!args.length && ['help', '-h', '--help'].includes(command)) return console.log(help);
  const options = parse(command, args);
  if (options.help) return console.log(help);
  if (['start-bg', 'open', 'stop'].includes(command)) {
    options['login-session'] ??= await currentLoginSession();
    if (options.autostart && !options['login-session']) reject('自动启动需要 --login-session 或 Windows 启动器。');
  }
  const layout = resolveHomeLayout(options['home-dir']);
  const { homeDir, dataDir } = layout;
  switch (command) {
    case 'init': {
      await rejectGitWorkdir(homeDir);
      const { initKeys } = await import('../src/channels/keys.mjs');
      const { created, existing } = await initKeys(layout);
      const { initDatabase } = await import('../src/core/mailbox-core.mjs');
      return { ...databaseInfo(await initDatabase({ dataDir })), keys: { created, existing } };
    }
    case 'serve': return serve(homeDir, options);
    case 'start-bg': return startBackground(layout, options);
    case 'open': {
      const instance = await startBackground(layout, options);
      return { ...instance, url: await openBrowser(instance.port) };
    }
    case 'stop': {
      const timeout = options['timeout-ms'] ?? '10000';
      if (!/^\d+$/.test(timeout)) reject('停服超时必须是正整数毫秒数。');
      const { requestGracefulStop } = await import('../src/channels/control.mjs');
      return requestGracefulStop({ homeDir, timeoutMs: Number(timeout), loginSession: options['login-session'] });
    }
    case 'backup': {
      if (options.offline) {
        const { ensureSecureDataDirectory } = await import('../src/channels/keys.mjs');
        await ensureSecureDataDirectory(dataDir);
        const { backupOffline } = await import('../src/core/mailbox-core.mjs');
        const { manifest } = await backupOffline({ dataDir });
        return backupInfo(manifest);
      }
      const client = createMailboxClient({ homeDir, actor: 'backup' });
      return backupInfo(await client.triggerOnlineBackup());
    }
    case 'restore': {
      const backupId = options['backup-id'];
      if (!isEntityId(backupId)) reject('请用 --backup-id 指定有效的备份编号。');
      const { ensureSecureDataDirectory } = await import('../src/channels/keys.mjs');
      await ensureSecureDataDirectory(dataDir);
      const { restoreDatabase } = await import('../src/core/mailbox-core.mjs');
      return databaseInfo(await restoreDatabase({ dataDir, backupId }));
    }
    case 'rotate-keys': {
      const targets = options.target?.flatMap(item => item.split(',').map(name => name.trim()));
      const { rotateKeys } = await import('../src/channels/keys.mjs');
      const { rotated, failed } = await rotateKeys({ homeDir, targets });
      if (failed.length) process.exitCode = 1;
      return { rotated, failed };
    }
  }

  const actor = options.actor ?? (command === 'health' ? undefined : process.env.DRAGONMAILBOX_ACTOR);
  if (command !== 'health' && !['zhizhou', 'codex'].includes(actor)) {
    reject('请用 --actor 或 DRAGONMAILBOX_ACTOR 指定机器身份 zhizhou 或 codex。', 'INVALID_ACTOR');
  }
  const client = createMailboxClient({ homeDir, actor });
  switch (command) {
    case 'health': {
      const result = await client.health();
      if (result.status !== 'ok') process.exitCode = 1;
      return result;
    }
    case 'briefing': return client.briefing({ fallbackOffline: !options['no-offline-fallback'] });
    case 'tasks': return client.listTasks({ after: options.after, limit: options.limit });
    case 'task': return client.getTask(options.id, {
      eventsLimit: options['events-limit'], eventsBefore: options['events-before'],
      asksLimit: options['asks-limit'], asksBefore: options['asks-before'],
      evidenceLimit: options['evidence-limit'], evidenceBefore: options['evidence-before'],
    });
    case 'evidence': return client.getEvidence(options.id);
    case 'receipts': return client.listReceipts({ before: options.before, limit: options.limit });
    case 'receipt': return client.getReceipt(options.id);
    case 'op': return operation(client, options);
  }
}

const diagnostics = {
  EADDRINUSE: '端口已被占用，请检查运行中的服务或显式指定其他端口。',
  EDATADIRLOCKED: '信箱数据目录已被占用，请先停服或等待管理命令完成。',
  DATA_DIR_MISSING: '信箱数据目录不存在，请检查 --home-dir 或先运行 init。',
  ERR_UNSAFE_ACL: '信箱目录或密钥的访问权限不安全，请检查路径、所有者和 ACL。',
  ERR_GIT_WORKDIR: '禁止在 Git 仓库目录内初始化信箱，请使用仓库外的 --home-dir 或默认系统目录。',
  ERR_INVALID_TARGET: '轮换目标无效或重复，all 必须单独使用。',
  ERR_KEY_ROTATION: '密钥轮换中止，请核对已完成和未完成的目标。',
  ERR_RESTORE_IN_PROGRESS: '恢复尚未完成，无法离线备份。',
};

try {
  const output = await main(process.argv.slice(2));
  if (output !== undefined) console.log(JSON.stringify(output));
} catch (error) {
  process.exitCode = 1;
  const code = error.code ?? 'CLI_ERROR';
  const message = diagnostics[code] ?? (error instanceof MailboxClientError ? error.message : '信箱命令执行失败。');
  console.error(JSON.stringify({ error: {
    code, message, statusCode: error.statusCode, op_id: error.opId,
    fault_code: error.faultCode, fault_message: error.faultMessage,
    rotated: error.rotated, failed: error.failed,
  } }));
}
