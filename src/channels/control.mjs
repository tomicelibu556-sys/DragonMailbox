import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveHomeLayout } from '../shared/home.mjs';
import {
  createMailboxClient, HANDSHAKE_FAILED, MAILBOX_DEGRADED, MAILBOX_OFFLINE, MailboxClientError,
} from './client.mjs';
import { acquirePrivateDirLock, readSecureRuntimeFile, writeSecureRuntimeFile } from './keys.mjs';

const file = (runtimeDir, name) => ({ runtimeDir, instancePath: join(runtimeDir, name) });
const isToken = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isLockId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const mismatch = () => new MailboxClientError(HANDSHAKE_FAILED, '无法核实本机信箱实例身份，已取消操作。');

export async function directoryLockId(dirPath) {
  const path = await fs.realpath(dirPath);
  const canonical = process.platform === 'win32' ? path.toLowerCase() : path;
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

async function inspect(path) {
  try {
    return await fs.lstat(path, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function sameFile(before, after) {
  return after && before.dev === after.dev && before.ino === after.ino;
}

async function removeIfUnchanged(path, before) {
  if (!sameFile(before, await inspect(path))) return false;
  try {
    await fs.unlink(path);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

async function waitForLock(acquire, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  do {
    try {
      return await acquire();
    } catch (error) {
      if (error.code !== 'EDATADIRLOCKED') throw error;
      await delay(Math.min(100, deadline - performance.now()));
    }
  } while (performance.now() < deadline);
  return null;
}

// Management commands serialize across spawn and shutdown. Only take the
// runtime lock inside this lock, and drop it before waiting for serve.
export function acquireCommandLock(homeDir, timeoutMs) {
  return waitForLock(() => acquirePrivateDirLock(homeDir), timeoutMs);
}

export function acquireStartupLock(runtimeDir, timeoutMs) {
  return waitForLock(() => acquirePrivateDirLock(runtimeDir), timeoutMs);
}

const validSession = id => typeof id === 'string' && /^[0-9a-f]{16}(?::[0-9a-f]{16})?$/.test(id);

async function readSessions(marker) {
  const bytes = await readSecureRuntimeFile(marker);
  if (!bytes) return new Map();
  try {
    const value = JSON.parse(bytes);
    if (validSession(value?.login_session) && Object.keys(value).length === 1) {
      return new Map([[value.login_session, new Date(0).toISOString()]]);
    }
    const sessions = value?.sessions;
    if (value?.schema_version === 1 && sessions && typeof sessions === 'object' && !Array.isArray(sessions)) {
      const entries = Object.entries(sessions);
      if (entries.length <= 32 && entries.every(([id, time]) =>
        validSession(id) && typeof time === 'string' && new Date(time).toISOString() === time)) {
        return new Map(entries);
      }
    }
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
  }
  throw new MailboxClientError('INVALID_LOGIN_MARKER', '登录停服标记格式无效。');
}

async function writeSessions(marker, sessions) {
  await writeSecureRuntimeFile(marker, JSON.stringify({
    schema_version: 1, sessions: Object.fromEntries(sessions),
  }));
}

async function recordLoginStop(runtimeDir, loginSession) {
  const marker = file(runtimeDir, 'login-stopped.json');
  const sessions = await readSessions(marker);
  sessions.delete(loginSession);
  sessions.set(loginSession, new Date().toISOString());
  if (sessions.size > 32) sessions.delete(sessions.keys().next().value);
  await writeSessions(marker, sessions);
}

// Call only under the command lock, including when reusing a running service.
export async function checkLoginStop(runtimeDir, loginSession, autostart) {
  if (!loginSession) return false;
  const marker = file(runtimeDir, 'login-stopped.json');
  const before = await inspect(marker.instancePath);
  if (!before) return false;
  const sessions = await readSessions(marker);
  if (autostart) return sessions.has(loginSession);
  if (sessions.delete(loginSession)) {
    if (sessions.size) await writeSessions(marker, sessions);
    else await removeIfUnchanged(marker.instancePath, before);
  }
  return false;
}

export async function removeInstanceFile(layout, instanceId) {
  const before = await inspect(layout.instancePath);
  if (!before) return;
  const bytes = await readSecureRuntimeFile(layout);
  if (bytes && JSON.parse(bytes)?.instance_id === instanceId) {
    await removeIfUnchanged(layout.instancePath, before);
  }
}

export async function createControlChannel({ runtimeDir, instanceId, pid, dataLockId, privateLockId, onStop }) {
  if (!isLockId(dataLockId) || !isLockId(privateLockId)) {
    throw new MailboxClientError('INVALID_ARGUMENT', '目录锁标识无效。');
  }
  const control = file(runtimeDir, 'control.json');
  const request = file(runtimeDir, 'stop-request.json');
  const directory = await inspect(runtimeDir);
  const token = randomBytes(32);
  const started = Date.now();
  let closed = false, checking;

  async function consume() {
    // The idle path must never invoke the Windows ACL helper.
    const before = await inspect(request.instancePath);
    if (!before || before.isDirectory()) return false;
    let value;
    try {
      const bytes = await readSecureRuntimeFile(request);
      if (bytes) value = JSON.parse(bytes);
    } catch (error) {
      // Discard malformed or unprotected requests without following links.
      if (!(error instanceof SyntaxError) && error.code !== 'ERR_UNSAFE_ACL') throw error;
    }
    if (!sameFile(directory, await inspect(runtimeDir)) ||
        !await removeIfUnchanged(request.instancePath, before)) return false;
    const time = typeof value?.requested_at === 'string' ? Date.parse(value.requested_at) : NaN;
    const now = Date.now();
    return value?.instance_id === instanceId && value.pid === pid &&
      time >= started && time <= now && now - time <= 30_000 &&
      isToken(value.control_token) && timingSafeEqual(token, Buffer.from(value.control_token, 'hex'));
  }

  // No request can know this instance's fresh token before publication.
  await consume();
  await writeSecureRuntimeFile(control, JSON.stringify({
    instance_id: instanceId, pid, control_token: token.toString('hex'),
    data_lock_id: dataLockId, private_lock_id: privateLockId,
  }));
  const timer = setInterval(() => {
    if (checking || closed) return;
    checking = consume().then(valid => {
      if (valid && !closed) {
        clearInterval(timer);
        // Do not wait for close() from inside the check that close() drains.
        Promise.resolve(onStop()).catch(() => console.error('信箱正常停服失败。'));
      }
    }).catch(() => {
      // A transient sharing violation must neither stop the service nor lose the next request.
    }).finally(() => { checking = undefined; });
  }, 250).unref();

  return {
    async stopPolling() {
      closed = true;
      clearInterval(timer);
      await checking;
    },
    remove: () => removeInstanceFile(control, instanceId),
  };
}

// Only the client's challenge-verified health result can supply a management identity.
export async function runningInstance(homeDir, timeoutMs) {
  let health;
  try {
    ({ health } = await createMailboxClient({ homeDir, timeoutMs }).health());
  } catch (error) {
    if (error.code === MAILBOX_OFFLINE && (!error.cause || error.cause.code === 'ECONNREFUSED')) return null;
    if (error.code !== MAILBOX_DEGRADED) throw error;
    health = error.details?.health ?? error.health;
    if (health?.status !== 'degraded') throw mismatch();
  }
  if (!['ok', 'degraded'].includes(health?.status) || !health.instance_id ||
      !Number.isSafeInteger(health.pid) || health.pid <= 0 ||
      !Number.isInteger(health.port) || health.port < 1024 || health.port > 65535) throw mismatch();
  const { instance_id, pid, port, status } = health;
  return { instance_id, pid, port, mode: status };
}

async function bindPipe(address) {
  const probe = createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(address, resolve);
    });
    return probe;
  } catch (error) {
    if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    return null;
  }
}

async function canBind(address) {
  const probe = await bindPipe(address);
  if (!probe) return false;
  await probe[Symbol.asyncDispose]();
  return true;
}

// Mirror database.mjs/keys.mjs pipe names without importing SQLite or touching
// the owner's .dragonmailbox.lock diagnostic. Hold the private lock during the probe.
async function released(layout, control, port, lockIds = null) {
  if (await inspect(layout.instancePath) || await inspect(control.instancePath) ||
      !await canBind({ host: '127.0.0.1', port, exclusive: true })) return false;
  if (lockIds) {
    const privatePipe = await bindPipe(String.raw`\\.\pipe\DragonMailbox-keys-${lockIds.private}`);
    if (!privatePipe) return false;
    try {
      return await canBind(String.raw`\\.\pipe\DragonMailbox-lock-${lockIds.data}`);
    } finally {
      await privatePipe[Symbol.asyncDispose]();
    }
  }
  let lock;
  try {
    lock = await acquirePrivateDirLock(layout.privateDir);
    const hash = await directoryLockId(layout.dataDir);
    return await canBind(String.raw`\\.\pipe\DragonMailbox-lock-${hash}`);
  } catch (error) {
    if (['EDATADIRLOCKED', 'ENOENT'].includes(error.code)) return false;
    throw error;
  } finally {
    await lock?.release();
  }
}

export async function requestGracefulStop({ homeDir, timeoutMs = 10_000, loginSession, defaultPort = 4410 }) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1) {
    throw new MailboxClientError('INVALID_ARGUMENT', '停服超时必须是有效的正整数毫秒数。');
  }
  const layout = resolveHomeLayout(homeDir);
  if (loginSession !== undefined && !validSession(loginSession)) {
    throw new MailboxClientError('INVALID_ARGUMENT', '登录会话标识无效。');
  }
  const command = await acquireCommandLock(layout.homeDir, timeoutMs);
  if (!command) throw new MailboxClientError('STOP_TIMEOUT', '等待其他管理命令超时，未确认停服。');
  try {
    return await stopInstance(layout, timeoutMs, defaultPort, loginSession);
  } finally {
    await command.release();
  }
}

async function stopInstance(layout, timeoutMs, defaultPort, loginSession) {
  const control = file(layout.runtimeDir, 'control.json');
  // Complete the marker update before another foreground server can publish.
  async function confirmStop(port, lockIds = null) {
    if (!await released(layout, control, port, lockIds)) return false;
    if (loginSession) await recordLoginStop(layout.runtimeDir, loginSession);
    return true;
  }

  const lock = await acquireStartupLock(layout.runtimeDir, timeoutMs);
  if (!lock) throw new MailboxClientError('STOP_TIMEOUT', '等待信箱启动完成超时，未确认停服。');
  let instance;
  try {
    instance = await sendStopRequest(layout, control);
    if (!instance) {
      if (!await confirmStop(defaultPort)) throw mismatch();
      return { status: 'already_stopped' };
    }
  } finally {
    // The server needs this same lock for its final identity check and unlink.
    await lock.release();
  }
  const { instance_id, pid, port, lockIds } = instance;
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (!await inspect(layout.instancePath) && !await inspect(control.instancePath)) {
      const finalLock = await acquireStartupLock(layout.runtimeDir, deadline - performance.now());
      if (!finalLock) break;
      try {
        if (await confirmStop(port, lockIds)) return { status: 'stopped', instance_id, pid, port };
      } finally {
        await finalLock.release();
      }
    }
    await delay(Math.min(100, deadline - performance.now()));
  }
  throw new MailboxClientError('STOP_TIMEOUT', '等待信箱清理发现文件、释放端口和目录锁超时。');
}

async function sendStopRequest(layout, control) {
  const bytes = await readSecureRuntimeFile(control);
  // A short shutdown wait must not turn a live instance into a failed handshake.
  const instance = await runningInstance(layout.homeDir, 3000);
  if (!instance) return null;
  let record;
  try {
    record = bytes && JSON.parse(bytes);
  } catch {
    throw mismatch();
  }
  const { instance_id, pid } = instance;
  if (record?.instance_id !== instance_id || record.pid !== pid || !isToken(record.control_token) ||
      !isLockId(record.data_lock_id) || !isLockId(record.private_lock_id)) throw mismatch();
  await writeSecureRuntimeFile(file(layout.runtimeDir, 'stop-request.json'), JSON.stringify({
    instance_id, pid, control_token: record.control_token, requested_at: new Date().toISOString(),
  }));
  return { ...instance, lockIds: { data: record.data_lock_id, private: record.private_lock_id } };
}
