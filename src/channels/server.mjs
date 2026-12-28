import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer, STATUS_CODES } from 'node:http';
import { join, resolve } from 'node:path';
import { openMailboxForServer } from '../core/mailbox-core.mjs';
import { resolveHomeLayout } from '../shared/home.mjs';
import { buildHealthPayload, createAgentApiHandler } from './agent-api.mjs';
import { acquireStartupLock, createControlChannel, directoryLockId, removeInstanceFile } from './control.mjs';
import {
  HTTP_MAX_BODY_BYTES, RequestError, hasHeader, rejectUnexpectedBody, singleHeader,
} from './http-utils.mjs';
import {
  KEY_NAMES, acquirePrivateDirLock, ensureSecureDataDirectory, ensureSecureHomeDirectories, loadKeys,
  writeSecureRuntimeFile,
} from './keys.mjs';
import { createWebHandler, sendError, sendNavigationError } from './web/routes.mjs';
import {
  SECURITY_HEADERS, applySecurityHeaders, createCsrf, hasValidHost, inspectNavigation, isLoopbackHost,
} from './web/security.mjs';

function serverLayout({ homeDir, dataDir, privateDir, runtimeDir }) {
  const base = resolveHomeLayout(homeDir);
  function directory(path, fallback) {
    if (path === undefined) return fallback;
    if (typeof path !== 'string' || !path.trim()) throw new RangeError('无效的信箱目录。');
    return resolve(path);
  }
  privateDir = directory(privateDir, base.privateDir);
  runtimeDir = directory(runtimeDir, base.runtimeDir);
  return {
    homeDir: base.homeDir, dataDir: directory(dataDir, base.dataDir), privateDir, runtimeDir,
    instancePath: join(runtimeDir, 'instance.json'),
    keyPaths: Object.fromEntries(KEY_NAMES.map(name => [name, join(privateDir, name + '.key')])),
  };
}

function rejectInvalidHttp(error, socket) {
  // A parser error can precede the first request or interrupt an existing response.
  if (!socket.writable || socket.bytesWritten) return socket.destroy();
  const status = error.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
  socket.end([
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}`,
    ...Object.entries(SECURITY_HEADERS).map(([name, value]) => `${name}: ${value}`),
    'Connection: close', 'Content-Length: 0', '', '',
  ].join('\r\n'));
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function healthProof(secret, payload, challenge) {
  const { instance_id, pid, port, status, epoch_gen, activation_id } = payload;
  return createHmac('sha256', secret).update(JSON.stringify([
    instance_id, String(pid), String(port), status, String(epoch_gen ?? ''), String(activation_id ?? ''), challenge,
  ])).digest('hex');
}

function routeBucket(path) {
  if (['/', '/tasks', '/reminders', '/receipts'].includes(path)) return path;
  for (const prefix of ['/tasks/', '/evidence/', '/reminders/', '/receipts/', '/compose/', '/operations/']) {
    if (path.startsWith(prefix)) return prefix + '*';
  }
  return '<unknown>';
}

function createListener({ logRejectedNav, onRejectedNav }) {
  // Keep missing Host in the same rejection path as duplicate and incorrect Host.
  const server = createHttpServer({ requireHostHeader: false });
  // Keep the parser's byte limit, but never silently discard duplicate headers by count.
  server.maxHeadersCount = 0;
  const requests = new Set();
  const current = { server, requests, closing: false };

  function recordRejectedNav(method, path, reason, meta) {
    const entry = {
      method: ['GET', 'POST', 'HEAD', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'].includes(method) ? method : '<other>',
      route: routeBucket(path), host_ok: reason !== 'invalid_host', reason, ...meta,
    };
    if (logRejectedNav) console.warn(`[DragonMailbox][nav-rejected] ${JSON.stringify(entry)}`);
    if (typeof onRejectedNav === 'function') {
      try { onRejectedNav(entry); } catch { /* Diagnostics cannot change a rejection. */ }
    }
  }

  async function handle(req, res) {
    applySecurityHeaders(res);
    const rawUrl = req.url;
    const path = rawUrl.split('?', 1)[0];
    const health = rawUrl === '/health';
    const api = path === '/api/admin/backup' || path.startsWith('/api/agent/');
    function reject(status, code, message) {
      if (!health && !api) return sendError(res, status);
      if (!req.complete) res.setHeader('Connection', 'close');
      sendJson(res, status, { error: { code, message } });
    }

    if (!hasValidHost(req, current.authority)) {
      recordRejectedNav(req.method, path, 'invalid_host');
      return reject(403, 'INVALID_HOST', '请求主机无效。');
    }
    if (hasHeader(req, 'expect') && singleHeader(req, 'expect')?.toLowerCase() !== '100-continue') {
      return reject(417, 'EXPECTATION_FAILED', '不支持该 Expect 请求头。');
    }
    let challenge;
    if (health) {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return reject(405, 'METHOD_NOT_ALLOWED', '请求方法不支持。');
      }
      try {
        rejectUnexpectedBody(req);
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        return reject(error.status, error.code, error.message);
      }
      const values = req.headersDistinct['x-dragonmailbox-challenge'];
      if (values) {
        if (values.length !== 1 || !/^[0-9a-f]{32,64}$/i.test(values[0])) {
          return reject(400, 'INVALID_CHALLENGE', '健康检查挑战值无效或重复。');
        }
        challenge = values[0];
      }
    }
    // The socket is bound before opening the mailbox. Only serve a published instance.
    if (current.closing || !current.handlers) {
      res.setHeader('Connection', 'close');
      if (current.closing) return reject(503, 'MAILBOX_CLOSING', '信箱正在关闭。');
      return reject(503, 'MAILBOX_STARTING', '信箱正在启动。');
    }
    const { health: snapshot, agentApi, webHandler } = current.handlers;
    if (health) {
      const { statusCode, payload } = snapshot;
      if (!challenge) return sendJson(res, statusCode, payload);
      const challenge_proof = healthProof(current.info.handshake_secret, payload, challenge);
      return sendJson(res, statusCode, { ...payload, challenge_proof });
    }
    if (api) return agentApi(req, res);
    if (req.method === 'GET') {
      const nav = inspectNavigation(req, rawUrl);
      if (!nav.allowed) {
        recordRejectedNav(req.method, path, nav.reason, nav.meta);
        return sendNavigationError(res, nav);
      }
    }
    return webHandler(req, res);
  }

  function dispatch(req, res) {
    const request = handle(req, res);
    requests.add(request);
    request.then(() => requests.delete(request), () => {
      requests.delete(request);
      res.destroy();
    });
  }
  server.on('request', dispatch);
  server.on('checkContinue', dispatch);
  server.on('checkExpectation', dispatch);
  server.on('clientError', rejectInvalidHttp);
  return current;
}

function closeListener(server) {
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

async function withStartupLock(layout, action) {
  let lock;
  try {
    lock = await acquireStartupLock(layout.runtimeDir, 20_000);
  } catch (error) {
    if (error.code === 'ENOENT') await ensureSecureDataDirectory(layout.dataDir);
    throw error;
  }
  if (!lock) throw Object.assign(new Error('等待信箱运行目录锁超时。'), { code: 'START_TIMEOUT' });
  try {
    return await action();
  } finally {
    await lock.release();
  }
}

async function removeDiscovery(current) {
  const cleanup = await Promise.allSettled([
    current.control?.remove(), removeInstanceFile(current.layout, current.info.instance_id),
  ]);
  const failure = cleanup.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
}

async function stop(current, graceMs, startupLocked = false) {
  current.closing = true;
  const { server, requests } = current;
  const closed = closeListener(server);
  server.closeIdleConnections();
  const timer = setTimeout(() => server.closeAllConnections(), graceMs);
  try {
    await Promise.allSettled(requests);
    // A finished handler can still have a pipelined 503 queued behind its response.
    // Let the listener finish flushing it until the grace timer expires.
    await closed;
  } finally {
    clearTimeout(timer);
    await current.control?.stopPolling();
    try {
      await current.mailbox?.close();
    } finally {
      await current.privateLock?.release();
    }
    // Disappearance of both files acknowledges that offline operations can begin.
    if (current.info) {
      // Failed startup already owns the publication lock. Normal shutdown
      // reacquires it only after dropping both directory locks.
      if (startupLocked) await removeDiscovery(current);
      else await withStartupLock(current.layout, () => removeDiscovery(current));
    }
  }
}

export function createServer(options = {}) {
  const {
    homeDir, dataDir, privateDir, runtimeDir, host = '127.0.0.1', port = 4410,
    maxBodyBytes = HTTP_MAX_BODY_BYTES, shutdownGraceMs = 1500, publishWaitMs = 200, keepBriefings = 3,
    logRejectedNav = process.env.DRAGONMAILBOX_LOG_REJECTED_NAV === '1', onRejectedNav, _afterCommitHook,
  } = options;
  let active;
  let lifecycle = Promise.resolve();

  async function start() {
    if (active) return { ...active.address };
    if (!isLoopbackHost(host)) throw new Error('DragonMailbox 仅允许绑定 127.0.0.1。');
    if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) {
      throw new RangeError('端口必须为 0 或 1024 到 65535 之间的整数。');
    }
    if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) throw new RangeError('无效请求大小限制。');
    if (!Number.isInteger(shutdownGraceMs) || shutdownGraceMs < 0 || shutdownGraceMs > 60_000) {
      throw new RangeError('无效停服宽限期。');
    }
    if (!Number.isFinite(publishWaitMs) || publishWaitMs < 0 || publishWaitMs > 2 ** 31 - 1) {
      throw new RangeError('Invalid publishWaitMs');
    }
    if (!Number.isSafeInteger(keepBriefings) || keepBriefings < 1) throw new RangeError('Invalid keepBriefings');
    const layout = serverLayout({ homeDir, dataDir, privateDir, runtimeDir });
    return withStartupLock(layout, () => publish(layout));
  }

  async function publish(layout) {
    const current = createListener({ logRejectedNav, onRejectedNav });
    const { server } = current;
    server.listen({ host, port, exclusive: true });
    await once(server, 'listening');
    try {
      const boundPort = server.address().port;
      current.authority = `${host}:${boundPort}`;
      await ensureSecureDataDirectory(layout.dataDir);
      const mailbox = await openMailboxForServer({ dataDir: layout.dataDir, publishWaitMs, keepBriefings });
      current.mailbox = mailbox;
      current.privateLock = await acquirePrivateDirLock(layout.privateDir);
      await ensureSecureHomeDirectories(layout, { create: false });
      const keys = await loadKeys(layout);
      const instanceId = randomUUID();
      const handshakeSecret = randomBytes(32).toString('hex');
      const health = buildHealthPayload({ instanceId, pid: process.pid, port: boundPort, mailbox });
      const { service, protocol_version, status, writable, epoch_gen, activation_id } = health.payload;
      const info = {
        service, protocol_version, instance_id: instanceId, pid: process.pid, port: boundPort,
        status, writable, epoch_gen, activation_id, started_at: new Date().toISOString(), handshake_secret: handshakeSecret,
      };
      await writeSecureRuntimeFile(layout, JSON.stringify(info));
      current.layout = layout;
      current.info = info;
      current.control = await createControlChannel({
        runtimeDir: layout.runtimeDir, instanceId, pid: info.pid,
        dataLockId: await directoryLockId(layout.dataDir),
        privateLockId: await directoryLockId(layout.privateDir),
        onStop: () => {
          if (active === current && !current.closing) return (options.onStop ?? api.close)();
        },
      });
      const common = { mailbox, maxBodyBytes, isClosing: () => current.closing };
      current.csrf = createCsrf();
      current.handlers = {
        health,
        agentApi: createAgentApiHandler({ ...common, keys }),
        webHandler: createWebHandler({
          ...common, authority: current.authority, csrf: current.csrf, _afterCommitHook,
        }),
      };
      current.address = {
        host, port: boundPort, url: 'http://' + current.authority, instanceId,
        epochGen: mailbox.epochGen, activationId: mailbox.activationId, dataDir: layout.dataDir,
      };
      active = current;
      return { ...active.address };
    } catch (error) {
      await stop(current, 0, true);
      throw error;
    }
  }

  function serialize(action) {
    const result = lifecycle.then(action);
    lifecycle = result.catch(() => {});
    return result;
  }

  const api = {
    start: () => serialize(start),
    close() {
      if (active) active.closing = true;
      return serialize(async () => {
        if (!active) return;
        const current = active;
        active = undefined;
        await stop(current, shutdownGraceMs);
      });
    },
    getAddress: () => active ? { ...active.address } : null,
    getInstanceInfo: () => active ? { ...active.info } : null,
    rotateCsrfSecret() { active?.csrf.rotate(); },
  };
  return api;
}
