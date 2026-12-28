import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Agent, request } from 'node:http';
import { readLatestBriefing } from '../shared/briefing.mjs';
import { resolveHomeLayout } from '../shared/home.mjs';
import { isEntityId, issueOpId, MACHINE_ACTIONS, parseOpId, TASK_STATUSES } from '../shared/protocol.mjs';
import { readKeyFile, readSecureRuntimeFile } from './keys.mjs';

export const MAILBOX_OFFLINE = 'MAILBOX_OFFLINE';
export const MAILBOX_DEGRADED = 'MAILBOX_DEGRADED';
export const HANDSHAKE_FAILED = 'HANDSHAKE_FAILED';
export const ERR_HANDSHAKE_SOCKET_CLOSED = 'ERR_HANDSHAKE_SOCKET_CLOSED';
export const SUBMISSION_UNKNOWN = 'SUBMISSION_UNKNOWN';
export const EPOCH_MISMATCH = 'EPOCH_MISMATCH';
export const ACTIVATION_MISMATCH = 'ACTIVATION_MISMATCH';

const HOST = '127.0.0.1';
const BRIEFING = '/api/agent/briefing';
const BACKUP = '/api/admin/backup';
const identityFields = [
  'service', 'protocol_version', 'instance_id', 'port', 'pid', 'status', 'writable', 'epoch_gen', 'activation_id',
];

export class MailboxClientError extends Error {
  constructor(code, message, { statusCode, opId, faultCode, faultMessage, details, cause } = {}) {
    super(message, { cause });
    this.name = 'MailboxClientError';
    Object.assign(this, { code, statusCode, opId, faultCode, faultMessage, details });
  }
}

// Only local discovery and a verified health response can authorize a snapshot fallback.
class Unavailable extends MailboxClientError {}

function offline(cause) {
  return new Unavailable(MAILBOX_OFFLINE, '当前服务离线。', { cause });
}

function failed(cause, statusCode) {
  return new MailboxClientError(HANDSHAKE_FAILED, '无法确认信箱服务身份或连接状态。', { cause, statusCode });
}

function checkMemberNames(json) {
  const objects = [];
  for (const [token] of json.matchAll(/[{}]|"(?:[^"\\]|\\.)*"\s*:?/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.endsWith(':')) {
      const name = JSON.parse(token.slice(0, -1));
      const names = objects.at(-1);
      if (names.has(name) || name === '__proto__' || name === 'prototype' || name === 'constructor') {
        throw new SyntaxError('Duplicate or forbidden JSON member');
      }
      names.add(name);
    }
  }
}

function parseJsonText(text) {
  if (typeof text !== 'string' || !text.isWellFormed()) throw new TypeError('Invalid Unicode JSON string');
  const value = JSON.parse(text);
  checkMemberNames(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected JSON object');
  return value;
}

function parseJson(bytes) {
  return parseJsonText(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
}

function canonicalEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) return a.length === b.length && a.every((item, i) => canonicalEqual(item, b[i]));
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(key => Object.hasOwn(b, key) && canonicalEqual(a[key], b[key]));
}

const positive = value => Number.isSafeInteger(value) && value > 0;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const hex64 = value => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);

async function readInstance(layout) {
  let info;
  try {
    const bytes = await readSecureRuntimeFile(layout);
    if (bytes !== null) info = parseJson(bytes);
  } catch (cause) {
    throw failed(cause);
  }
  if (!info) throw offline();
  const active = info.status === 'ok' && info.writable === true
    && positive(info.epoch_gen) && nonempty(info.activation_id);
  const degraded = info.status === 'degraded' && info.writable === false
    && info.epoch_gen === null && info.activation_id === null;
  if (info.service !== 'DragonMailbox' || info.protocol_version !== 2 || !isEntityId(info.instance_id)
      || !positive(info.pid) || !Number.isInteger(info.port) || info.port < 1024 || info.port > 65535
      || !hex64(info.handshake_secret) || !(active || degraded)) throw failed();
  return info;
}

class SingleConnectionAgent extends Agent {
  #attempted = false;

  constructor() {
    super({ keepAlive: true, maxSockets: 1 });
  }

  createConnection(options, callback) {
    if (this.#attempted) {
      const error = new MailboxClientError(ERR_HANDSHAKE_SOCKET_CLOSED, '已验证的信箱连接已关闭，禁止重新建连。');
      if (!callback) throw error;
      queueMicrotask(() => callback(error));
      return;
    }
    this.#attempted = true;
    return super.createConnection(options, callback);
  }
}

async function readResponse(res, maxBytes) {
  // Node detaches res.socket at the end of a keep-alive response.
  const sock = res.socket;
  const chunks = [];
  let size = 0;
  if (Number(res.headers['content-length']) > maxBytes) throw new RangeError('Response too large');
  for await (const chunk of res) {
    size += chunk.length;
    if (size > maxBytes) throw new RangeError('Response too large');
    chunks.push(chunk);
  }
  if (!res.complete || res.httpVersion !== '1.1') throw new Error('Invalid HTTP response');
  const close = res.headers.connection?.split(',').some(token => token.trim().toLowerCase() === 'close');
  return { sock, close, statusCode: res.statusCode, payload: parseJson(Buffer.concat(chunks, size)) };
}

async function exchange({ agent, port, timeoutMs, maxResponseBytes }, path, { hex, body, opId, challenge } = {}) {
  const method = body === undefined ? 'GET' : 'POST';
  const headers = { Host: HOST + ':' + port, Connection: hex ? 'close' : 'keep-alive' };
  if (challenge) headers['X-DragonMailbox-Challenge'] = challenge;
  if (hex) headers.Authorization = 'Bearer ' + hex;
  if (method === 'POST') headers['Content-Length'] = Buffer.byteLength(body);
  if (body) headers['Content-Type'] = 'application/json';
  let connected = false;
  let statusCode;
  try {
    return await new Promise((resolve, reject) => {
      const req = request({
        host: HOST, port, path, method, agent, headers,
        signal: AbortSignal.timeout(timeoutMs),
      }, res => {
        statusCode = res.statusCode;
        resolve(readResponse(res, maxResponseBytes));
      });
      req.maxHeadersCount = 0;
      req.once('socket', socket => {
        if (socket.connecting) socket.once('connect', () => { connected = true; });
        else connected = true;
      });
      req.once('error', reject);
      // An unsolicited 101 can close the request without emitting 'response' or 'error'.
      req.once('close', () => {
        if (statusCode === undefined) reject(new Error('Missing HTTP response'));
      });
      req.end(body);
    });
  } catch (cause) {
    if (cause.code === ERR_HANDSHAKE_SOCKET_CLOSED) throw cause;
    if (!hex) {
      if (!connected) throw offline(cause);
      throw failed(cause, statusCode);
    }
    if (method === 'POST' && connected) {
      if (statusCode >= 200 && statusCode < 300) throw incompleteSubmission(statusCode, opId, cause);
      throw new MailboxClientError(SUBMISSION_UNKNOWN, '提交结果未知，请先核对，切勿自动重试。', {
        statusCode, opId, cause,
      });
    }
    throw new MailboxClientError('REQUEST_FAILED', '信箱请求失败或响应无效。', { statusCode, cause });
  }
}

async function handshake(connection, info) {
  const challenge = randomBytes(16).toString('hex');
  const { sock, close, statusCode, payload } = await exchange(connection, '/health', { challenge });
  const { challenge_proof, ...health } = payload;
  const degraded = info.status === 'degraded';
  if (close || !sock || sock.destroyed || !sock.writable || statusCode !== (degraded ? 503 : 200)
      || 'handshake_secret' in health || !hex64(challenge_proof)
      || identityFields.some(field => health[field] !== info[field])
      || (degraded && (!nonempty(health.fault_code) || !nonempty(health.fault_message)))) {
    throw failed(undefined, statusCode);
  }
  const { instance_id, pid, port, status, epoch_gen, activation_id } = health;
  const expected = createHmac('sha256', info.handshake_secret).update(JSON.stringify([
    instance_id, String(pid), String(port), status, String(epoch_gen ?? ''), String(activation_id ?? ''), challenge,
  ])).digest();
  if (!timingSafeEqual(expected, Buffer.from(challenge_proof, 'hex'))) throw failed(undefined, statusCode);
  return health;
}

function incompleteSubmission(statusCode, opId, cause) {
  const message = opId ? '提交响应不完整，无法确认写入结果，请先核对原编号回执。' : '在线备份响应不完整，无法确认备份结果。';
  return new MailboxClientError(SUBMISSION_UNKNOWN, message, { statusCode, opId, cause });
}

function validTimestamp(value) {
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
  if (typeof value !== 'string' || !iso.test(value) || !Number.isFinite(Date.parse(value))) return false;
  const date = value.slice(0, 10);
  return new Date(date).toISOString().slice(0, 10) === date;
}

function matchesReceiptResult(receipt, topResult, expectedTaskId) {
  if (!topResult || typeof topResult !== 'object' || Array.isArray(topResult)) return false;
  if (typeof receipt?.result_json !== 'string' || !receipt.result_json.isWellFormed()) return false;
  if (!isEntityId(topResult.task_id) || (expectedTaskId !== undefined && topResult.task_id !== expectedTaskId)) {
    return false;
  }
  if (!isEntityId(topResult.event_id) || !TASK_STATUSES.includes(topResult.status)
      || !['zhizhou', 'codex'].includes(topResult.assignee)
      || !positive(topResult.criteria_rev) || !positive(topResult.work_rev) || !positive(topResult.review_rev)
      || (topResult.current_delivery_event_id !== null && !isEntityId(topResult.current_delivery_event_id))) {
    return false;
  }
  try {
    const stored = parseJsonText(receipt.result_json);
    return canonicalEqual(stored, topResult);
  } catch {
    return false;
  }
}

function validateSubmission({ statusCode, payload }, { opId, action, epoch, taskId }, actor, health) {
  if (statusCode < 200 || statusCode >= 300) return;
  if (statusCode !== 200 || payload.error || !positive(payload.commit_seq)) {
    throw incompleteSubmission(statusCode, opId);
  }
  const { receipt } = payload;
  const valid = opId
    ? receipt?.op_id === opId && receipt.actor === actor && receipt.channel === 'machine'
      && receipt.action === action && receipt.epoch_gen === epoch && receipt.commit_seq === payload.commit_seq
      && typeof payload.deduplicated === 'boolean' && matchesReceiptResult(receipt, payload.result, taskId)
    : isEntityId(payload.backup_id) && payload.epoch_gen === health.epoch_gen
      && payload.activation_id === health.activation_id
      && validTimestamp(payload.created_at) && hex64(payload.sha256);
  if (!valid) throw incompleteSubmission(statusCode, opId);
}

const receiptStatuses = { found: 200, not_found: 404, unknown_cross_epoch: 409, invalid_epoch: 400 };

function result({ statusCode, payload }, receipt) {
  const { error } = payload;
  if (nonempty(error?.code) && typeof error.message === 'string') {
    throw new MailboxClientError(error.code, error.message, {
      statusCode, faultCode: error.fault_code, faultMessage: error.fault_message, details: error.details,
    });
  }
  if (receipt && typeof payload.status === 'string' && receiptStatuses[payload.status] === statusCode) {
    return { ...payload, statusCode };
  }
  if (receipt || statusCode < 200 || statusCode >= 300) {
    throw new MailboxClientError('REQUEST_FAILED', '信箱请求失败。', { statusCode });
  }
  return payload;
}

function query(options) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) params.set(key, value);
  }
  return params.size ? '?' + params : '';
}

function entity(id) {
  if (!isEntityId(id)) throw new MailboxClientError('INVALID_ID', '资源编号格式无效。', { statusCode: 400 });
  return id;
}

function submission(operation, expectedActivationId) {
  if (!operation || typeof operation !== 'object' || Array.isArray(operation)
      || 'actor' in operation || 'channel' in operation || typeof operation.toJSON === 'function') {
    throw new MailboxClientError('INVALID_OPERATION', '操作必须是无身份字段的对象。', { statusCode: 400 });
  }
  // activation_id binds the preparation to this mailbox. It is not a core operation field.
  const { activation_id, ...input } = operation;
  const { op_id: opId, epoch_gen: epoch } = input;
  const parsed = parseOpId(opId);
  if (!parsed) throw new MailboxClientError('INVALID_OP_ID', '操作编号格式无效。', { statusCode: 400 });
  if (parsed.epochGen !== epoch) {
    throw new MailboxClientError(EPOCH_MISMATCH, '操作编号与代次不一致。', { statusCode: 400, opId });
  }
  if (!MACHINE_ACTIONS.includes(input.action)) {
    throw new MailboxClientError('FORBIDDEN', '机器通道无权执行此操作。', { statusCode: 403, opId });
  }
  return {
    opId, action: input.action, epoch, taskId: input.task_id, body: JSON.stringify(input),
    verify(health) {
      if (health.epoch_gen !== epoch) {
        throw new MailboxClientError(EPOCH_MISMATCH, '操作代次与当前代次不一致。', { statusCode: 409, opId });
      }
      if ([activation_id, expectedActivationId].some(id => id !== undefined && id !== health.activation_id)) {
        throw new MailboxClientError(ACTIVATION_MISMATCH, '操作与当前信箱激活身份不一致。', { statusCode: 409, opId });
      }
    },
  };
}

async function snapshot(dataDir, error) {
  const latest = await readLatestBriefing(dataDir);
  const degraded = error.code === MAILBOX_DEGRADED;
  return {
    source: degraded ? 'degraded_briefing' : 'offline_briefing',
    reason: error.code,
    ...(degraded && { fault_code: error.faultCode, fault_message: error.faultMessage }),
    notice: (latest.notice ?? latest.message) + error.message,
    ...(latest.status === 'ok' ? { briefing: latest.briefing } : { unavailable: latest }),
  };
}

function canRequest(actor, path) {
  if (!actor) return path === BRIEFING; // Only the unauthenticated fallback is available.
  if (path === BACKUP) return actor === 'backup';
  return actor === 'zhizhou' || actor === 'codex';
}

async function readCredential(path) {
  try {
    const { hex } = await readKeyFile(path);
    return hex;
  } catch (cause) {
    throw new MailboxClientError(cause.code ?? 'KEY_READ_FAILED', '无法读取信箱密钥。', { cause });
  }
}

export function createMailboxClient({
  homeDir, actor, keyPath, timeoutMs = 15_000, maxResponseBytes = 2 * 1024 * 1024,
} = {}) {
  const layout = resolveHomeLayout(homeDir);
  if (actor !== undefined && !['zhizhou', 'codex', 'backup'].includes(actor)) {
    throw new MailboxClientError('INVALID_ACTOR', '无效的机器身份。');
  }
  if (!positive(timeoutMs) || timeoutMs > 2 ** 31 - 1 || !positive(maxResponseBytes)) {
    throw new RangeError('无效的请求超时或响应大小限制。');
  }

  async function call(path, options = {}) {
    const { healthOnly, receipt, body, opId, verify } = options;
    if (path && !canRequest(actor, path)) {
      throw new MailboxClientError('FORBIDDEN', '当前身份无权访问该接口。', { statusCode: 403 });
    }
    const info = await readInstance(layout);
    const agent = new SingleConnectionAgent();
    try {
      const connection = { agent, port: info.port, timeoutMs, maxResponseBytes };
      const health = await handshake(connection, info);
      if (!healthOnly && health.status === 'degraded') {
        throw new Unavailable(MAILBOX_DEGRADED, '当前服务处于只读降级模式。', {
          statusCode: 503, faultCode: health.fault_code, faultMessage: health.fault_message,
        });
      }
      if (!path) return health;
      if (!actor) {
        throw new MailboxClientError('FORBIDDEN', '需要指定机器业务身份。', { statusCode: 403 });
      }
      verify?.(health);
      const hex = await readCredential(keyPath ?? layout.keyPaths[actor]);
      const response = await exchange(connection, path, { hex, body, opId });
      if (body !== undefined) validateSubmission(response, options, actor, health);
      return result(response, receipt);
    } finally {
      agent.destroy();
    }
  }

  return Object.freeze({
    async health() {
      const health = await call(undefined, { healthOnly: true });
      return { status: health.status, health };
    },
    async briefing({ fallbackOffline = true } = {}) {
      try {
        return { source: 'online', briefing: await call(BRIEFING) };
      } catch (error) {
        if (!fallbackOffline || !(error instanceof Unavailable)) throw error;
        return snapshot(layout.dataDir, error);
      }
    },
    listTasks({ after, limit } = {}) {
      return call('/api/agent/tasks' + query({ after, limit }));
    },
    async getTask(taskId, { eventsLimit, eventsBefore, asksLimit, asksBefore, evidenceLimit, evidenceBefore } = {}) {
      return call('/api/agent/tasks/' + entity(taskId) + query({
        events_limit: eventsLimit, events_before: eventsBefore,
        asks_limit: asksLimit, asks_before: asksBefore,
        evidence_limit: evidenceLimit, evidence_before: evidenceBefore,
      }));
    },
    async getEvidence(evidenceId) {
      return call('/api/agent/evidence/' + entity(evidenceId));
    },
    listReceipts({ before, limit } = {}) {
      return call('/api/agent/receipts' + query({ before, limit }));
    },
    async getReceipt(opId) {
      if (!parseOpId(opId)) {
        throw new MailboxClientError('INVALID_OP_ID', '操作编号格式无效。', { statusCode: 400 });
      }
      return call('/api/agent/receipts/' + opId, { receipt: true });
    },
    async prepareOp() {
      const { epoch_gen, activation_id } = await call();
      return { op_id: issueOpId(epoch_gen), epoch_gen, activation_id };
    },
    async applyOp(operation, { expectedActivationId } = {}) {
      const prepared = submission(operation, expectedActivationId);
      return call('/api/agent/operations/' + prepared.opId, prepared);
    },
    triggerOnlineBackup() {
      return call(BACKUP, { body: '' });
    },
  });
}
