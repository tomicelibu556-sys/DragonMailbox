import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, STATUS_CODES } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createSmokeStore } from './smoke-store.mjs';
import { createRequestHandler, sendError } from './web/routes.mjs';
import {
  SECURITY_HEADERS, applySecurityHeaders, createCsrf, hasValidHost,
  inspectNavigation, isLoopbackHost,
} from './web/security.mjs';

// Node can reject malformed HTTP before it creates a ServerResponse.
function rejectInvalidHttp(error, socket) {
  if (!socket.writable || socket.bytesWritten) return socket.destroy();
  const status = error.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
  const headers = Object.entries(SECURITY_HEADERS).map(([key, value]) => `${key}: ${value}`);
  socket.end([
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}`, ...headers,
    'Connection: close', 'Content-Length: 0', '', '',
  ].join('\r\n'));
}

function closeListener(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

export function getDefaultDataDir(env = process.env) {
  const local = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(local, 'DragonMailbox', 'step1-smoke');
}

export function createSmokeServer(options = {}) {
  const {
    host = '127.0.0.1', port = 4410, epochGen: override, simulateDelayMs = 0,
    maxBodyBytes = 65_536, shutdownGraceMs = 1500,
    dataDir = getDefaultDataDir(),
    logRejectedNav = process.env.DRAGONMAILBOX_LOG_REJECTED_NAV === '1',
    onRejectedNav,
  } = options;
  let active;
  let lifecycle = Promise.resolve();

  function getAddress() {
    return active ? { ...active.address } : null;
  }

  function getInstanceInfo() {
    return active ? { ...active.info } : null;
  }

  async function start() {
    if (active) return getAddress();
    if (!isLoopbackHost(host)) throw new Error('DragonMailbox 仅允许绑定 127.0.0.1。');
    if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) {
      throw new RangeError('端口必须为 0（临时测试端口）或 1024 到 65535 之间的整数。');
    }
    if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) throw new RangeError('无效请求大小限制。');
    if (!Number.isInteger(simulateDelayMs) || simulateDelayMs < 0 || simulateDelayMs > 2_147_483_647) {
      throw new RangeError('无效模拟延迟。');
    }
    if (!Number.isInteger(shutdownGraceMs) || shutdownGraceMs < 0 || shutdownGraceMs > 60_000) {
      throw new RangeError('无效停服宽限期。');
    }

    const directory = resolve(dataDir);
    const requests = new Set();
    let handle;
    let authority = '';
    function classifyRoute(pathname) {
      if (pathname === '/' || pathname === '/health') return pathname;
      if (pathname.startsWith('/compose/')) return '/compose/*';
      if (pathname.startsWith('/operations/')) return '/operations/*';
      if (pathname.startsWith('/receipts/')) return '/receipts/*';
      return '<unknown>';
    }

    function recordRejectedNav(method, pathname, hostOk, reason, meta) {
      const safeMethod = ['GET', 'POST', 'HEAD', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'].includes(method)
        ? method : '<other>';
      const entry = { method: safeMethod, route: classifyRoute(pathname), host_ok: hostOk, reason, ...meta };
      if (typeof onRejectedNav === 'function') onRejectedNav(entry);
      if (logRejectedNav) {
        console.warn(`[DragonMailbox][nav-rejected] ${JSON.stringify(entry)}`);
      }
    }

    // Let the application reject a missing Host with the same 403 as a wrong Host.
    const server = createServer({ requireHostHeader: false });
    function dispatch(req, res) {
      applySecurityHeaders(res);
      const rawUrl = req.url || '';
      const pathname = rawUrl.split('?', 1)[0];
      const expectedHost = authority || new URL(`http://${host}:${req.socket.localPort}`).host;
      const hostOk = hasValidHost(req, expectedHost);
      if (!hostOk) {
        recordRejectedNav(req.method, pathname, false, 'invalid_host', inspectNavigation(req, rawUrl).meta);
        return sendError(res, 403);
      }
      if (req.method === 'GET') {
        const nav = inspectNavigation(req, rawUrl);
        if (!nav.allowed) {
          recordRejectedNav(req.method, pathname, true, nav.reason, nav.meta);
          return sendError(res, 403);
        }
      }
      if (req.headers.expect && req.headers.expect.toLowerCase() !== '100-continue') {
        return sendError(res, 417);
      }
      if (!handle) return sendError(res, 503);
      const request = handle(req, res);
      requests.add(request);
      request.then(() => requests.delete(request), () => {
        requests.delete(request);
        res.destroy();
      });
    }
    server.on('request', dispatch);
    server.on('checkExpectation', dispatch);
    server.on('checkContinue', dispatch);
    server.on('clientError', rejectInvalidHttp);

    // Claim the requested port before touching either the store or the epoch.
    // once() rejects with the original listen error, including EADDRINUSE.
    server.listen({ host, port, exclusive: true });
    await once(server, 'listening');
    const store = createSmokeStore({ dataDir: directory, epochGen: override });
    try {
      const boundPort = server.address().port;
      const canonical = new URL(`http://${host}:${boundPort}`);
      authority = canonical.host;
      const epochGen = await store.init();
      const csrf = createCsrf();
      const instanceId = randomUUID();
      const info = {
        service: 'DragonMailbox', phase: 'step1-edge-smoke', protocol_version: 1,
        instance_id: instanceId, epoch_gen: epochGen, status: 'ok',
      };
      const address = {
        host, port: boundPort, url: canonical.origin, instanceId, epochGen, dataDir: directory,
      };
      handle = createRequestHandler({
        authority, instanceInfo: info, store, csrf, maxBodyBytes, simulateDelayMs,
      });
      active = { server, store, requests, csrf, address, info };
      return getAddress();
    } catch (error) {
      await store.close().catch(() => {});
      server.closeAllConnections();
      await closeListener(server).catch(() => {});
      throw error;
    }
  }

  async function close() {
    if (!active) return;
    const current = active;
    active = undefined;
    const closing = closeListener(current.server);
    current.server.closeIdleConnections();
    // Wait for in-flight writes/handlers first, then force-close pre-connected or stalled
    // sockets after a bounded grace window so Ctrl+C never hangs on browser pre-connections.
    const grace = new AbortController();
    const forceClose = (async () => {
      try {
        await delay(shutdownGraceMs, undefined, { signal: grace.signal });
        current.server.closeAllConnections();
      } catch (error) {
        if (error?.name !== 'AbortError') throw error;
      }
    })();
    try {
      await Promise.allSettled(current.requests);
      // Once all active HTTP handlers finished, remaining open sockets are idle/pre-connected.
      current.server.closeIdleConnections();
      await closing;
    } finally {
      grace.abort();
      await forceClose;
      await current.store.close();
    }
  }

  function serialize(action) {
    const result = lifecycle.then(action);
    lifecycle = result.catch(() => {});
    return result;
  }

  return {
    start: () => serialize(start),
    close: () => serialize(close),
    getAddress,
    getInstanceInfo,
    rotateCsrfSecret() { active?.csrf.rotate(); },
  };
}
