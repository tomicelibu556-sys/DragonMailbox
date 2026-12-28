import { ACTIONS, MACHINE_ACTIONS, MailboxError } from '../shared/protocol.mjs';
import {
  checkContentLength, hasDuplicateHeader, hasHeader, HTTP_MAX_BODY_BYTES, readBoundedBody,
  rejectUnexpectedBody, RequestError, singleHeader,
} from './http-utils.mjs';

export const PROTOCOL_VERSION = 2;

function faultInfo(mailbox) {
  return { fault_code: mailbox.faultCode, fault_message: mailbox.faultMessage };
}

export function buildHealthPayload({ instanceId, pid = process.pid, port, mailbox }) {
  const identity = { service: 'DragonMailbox', protocol_version: PROTOCOL_VERSION, instance_id: instanceId, pid, port };
  if (mailbox.mode === 'active') {
    return {
      statusCode: 200,
      payload: {
        ...identity, status: 'ok', writable: true, epoch_gen: mailbox.epochGen, activation_id: mailbox.activationId,
      },
    };
  }
  return {
    statusCode: 503,
    payload: {
      ...identity, status: 'degraded', writable: false, epoch_gen: null, activation_id: null, ...faultInfo(mailbox),
    },
  };
}

const routes = [
  ['briefing', 'GET', /^\/api\/agent\/briefing$/],
  ['tasks', 'GET', /^\/api\/agent\/tasks$/],
  ['task', 'GET', /^\/api\/agent\/tasks\/([A-Za-z0-9_-]+)$/],
  ['evidence', 'GET', /^\/api\/agent\/evidence\/([A-Za-z0-9_-]+)$/],
  ['receipts', 'GET', /^\/api\/agent\/receipts$/],
  ['receipt', 'GET', /^\/api\/agent\/receipts\/([A-Za-z0-9_-]+)$/],
  ['operation', 'POST', /^\/api\/agent\/operations\/([A-Za-z0-9_-]+)$/],
  ['backup', 'POST', /^\/api\/admin\/backup$/],
];

function matchRoute(req, res) {
  // Match the wire path without URL normalization or resolving dot segments.
  const split = req.url.indexOf('?');
  const path = split < 0 ? req.url : req.url.slice(0, split);
  for (const [name, method, pattern] of routes) {
    const match = pattern.exec(path);
    if (!match) continue;
    if (req.method !== method) {
      res.setHeader('Allow', method);
      throw new RequestError(405, 'METHOD_NOT_ALLOWED', '请求方法不支持。');
    }
    return { name, id: match[1], search: split < 0 ? '' : req.url.slice(split + 1) };
  }
  throw new RequestError(404, 'NOT_FOUND', '接口不存在。');
}

function requireRole(req, keys, route) {
  const auth = hasDuplicateHeader(req, 'authorization') ? null : keys.authenticate(singleHeader(req, 'authorization'));
  if (!auth) throw new RequestError(401, 'UNAUTHORIZED', '缺少或无效的访问凭据。');
  const { role } = auth;
  if (route === 'backup' ? role !== 'backup' : role !== 'zhizhou' && role !== 'codex') {
    throw new RequestError(403, 'FORBIDDEN', '当前凭据无权访问该接口。');
  }
  return role;
}

const queryKeys = {
  tasks: ['after', 'limit'], receipts: ['before', 'limit'],
  task: ['events_limit', 'events_before', 'asks_limit', 'asks_before', 'evidence_limit', 'evidence_before'],
};

function queryOptions({ name, search }) {
  const allowed = queryKeys[name] ?? [];
  const options = {};
  for (const [key, value] of new URLSearchParams(search)) {
    if (!allowed.includes(key) || Object.hasOwn(options, key)) {
      throw new RequestError(400, 'INVALID_QUERY', '查询参数无效或重复。');
    }
    if (key === 'after' || key === 'events_before') {
      options[key] = value; // The core validates structured cursors.
      continue;
    }
    const number = Number(value);
    const max = key.endsWith('_limit') ? 100 : key === 'limit' ? 50 : undefined;
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(number) || (max && number > max)) {
      if (max) throw new RequestError(400, 'INVALID_LIMIT', `每页条数必须为 1 至 ${max} 的整数。`);
      throw new RequestError(400, 'INVALID_CURSOR', '分页游标无效。');
    }
    options[key] = number;
  }
  if (name === 'task') return {
    eventsLimit: options.events_limit ?? 50, eventsBefore: options.events_before,
    asksLimit: options.asks_limit ?? 50, asksBefore: options.asks_before,
    evidenceLimit: options.evidence_limit ?? 50, evidenceBefore: options.evidence_before,
  };
  return options;
}

const receiptStatus = { found: 200, not_found: 404, unknown_cross_epoch: 409, invalid_epoch: 400 };

function readResource(res, mailbox, ctx, route, options) {
  switch (route.name) {
    case 'briefing': return reply(res, 200, mailbox.getBriefing(ctx));
    case 'tasks': return reply(res, 200, mailbox.listTasks(ctx, options));
    case 'receipts': return reply(res, 200, mailbox.listReceipts(ctx, options));
    case 'task': {
      const detail = mailbox.getTask(ctx, route.id, options);
      if (detail === null) throw new RequestError(404, 'TASK_NOT_FOUND', '任务不存在。');
      return reply(res, 200, detail);
    }
    case 'evidence': {
      const evidence = mailbox.getEvidence(ctx, route.id);
      if (evidence === null) throw new RequestError(404, 'EVIDENCE_NOT_FOUND', '证据不存在。');
      return reply(res, 200, evidence);
    }
    case 'receipt': {
      const receipt = mailbox.getReceipt(ctx, route.id);
      return reply(res, receiptStatus[receipt.status], receipt);
    }
  }
}

const jsonType = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*utf-8)?$/i;

// JSON.parse checks the grammar but keeps only the last value for each name.
// Scan complete strings in the valid source so punctuation inside values is inert.
function checkMemberNames(json) {
  const objects = [];
  for (const [token] of json.matchAll(/[{}]|"(?:[^"\\]|\\.)*"\s*:?/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.endsWith(':')) {
      const name = JSON.parse(token.slice(0, -1));
      const names = objects.at(-1);
      if (names.has(name) || name === '__proto__' || name === 'prototype' || name === 'constructor') {
        throw new SyntaxError('Invalid JSON member');
      }
      names.add(name);
    }
  }
}

async function readPost(req, res, backup, maxBytes) {
  const length = checkContentLength(req, maxBytes);
  const requiresJson = !backup || length > 0 || hasHeader(req, 'transfer-encoding');
  if (hasDuplicateHeader(req, 'content-type') || (requiresJson && !jsonType.test(singleHeader(req, 'content-type')))) {
    throw new RequestError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求体必须是 UTF-8 编码的 application/json。');
  }
  if (hasHeader(req, 'expect')) {
    if (singleHeader(req, 'expect')?.toLowerCase() !== '100-continue') {
      throw new RequestError(417, 'EXPECTATION_FAILED', '不支持该 Expect 请求头。');
    }
    res.writeContinue();
  }
  const bytes = await readBoundedBody(req, maxBytes);
  if (backup && bytes.length === 0) return {};
  let body;
  try {
    const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    body = JSON.parse(json);
    checkMemberNames(json);
  } catch {
    throw new RequestError(400, 'INVALID_JSON', '请求体不是有效的 UTF-8 JSON。');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'INVALID_JSON', '请求体必须是 JSON 对象。');
  }
  return body;
}

async function onlineBackup(mailbox, body) {
  if (Object.keys(body).length) throw new RequestError(400, 'INVALID_BACKUP_REQUEST', '在线备份不接受参数。');
  const { manifest } = await mailbox.backup();
  const { backup_id, epoch_gen, activation_id, commit_seq, created_at, sha256 } = manifest;
  return { backup_id, epoch_gen, activation_id, commit_seq, created_at, sha256 };
}

function reply(res, status, payload) {
  const data = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

export function createAgentApiHandler({ mailbox, keys, isClosing = () => false, maxBodyBytes = HTTP_MAX_BODY_BYTES }) {
  return async function handleAgentApi(req, res) {
    try {
      if (Object.keys(req.headersDistinct).some(name => name === 'origin' || name.startsWith('sec-fetch-'))) {
        throw new RequestError(403, 'FORBIDDEN', '机器接口不接受浏览器请求。');
      }
      const route = matchRoute(req, res);
      const role = requireRole(req, keys, route.name);
      if (isClosing()) throw new RequestError(503, 'MAILBOX_CLOSING', '信箱正在关闭。');
      if (mailbox.mode === 'degraded') {
        return reply(res, 503, {
          error: { code: 'MAILBOX_DEGRADED', message: '信箱处于只读降级模式。', ...faultInfo(mailbox) },
        });
      }

      const ctx = { actor: role, channel: 'machine' };
      if (req.method === 'GET') {
        rejectUnexpectedBody(req);
        return readResource(res, mailbox, ctx, route, queryOptions(route));
      }
      queryOptions(route);
      const backup = route.name === 'backup';
      const body = await readPost(req, res, backup, maxBodyBytes);
      if (isClosing()) throw new RequestError(503, 'MAILBOX_CLOSING', '信箱正在关闭。');
      if (backup) return reply(res, 200, await onlineBackup(mailbox, body));
      if (body.op_id !== route.id || 'actor' in body || 'channel' in body || !ACTIONS.includes(body.action)) {
        throw new RequestError(400, 'INVALID_OPERATION', '操作编号、身份字段或动作无效。');
      }
      if (!MACHINE_ACTIONS.includes(body.action)) {
        throw new RequestError(403, 'FORBIDDEN', '机器通道无权执行此操作。');
      }
      // Core validates the full input (including unknown fields) and computes the request hash.
      const result = await mailbox.applyOperation(ctx, body);
      return reply(res, result.statusCode, result);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (!req.complete) res.shouldKeepAlive = false;
      if (error instanceof MailboxError || error instanceof RequestError) {
        return reply(res, error.statusCode ?? error.status, { error: { code: error.code, message: error.message } });
      }
      return reply(res, 500, { error: { code: 'INTERNAL_ERROR', message: '信箱请求处理失败。' } });
    }
  };
}
