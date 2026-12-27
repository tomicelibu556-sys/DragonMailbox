import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TITLE_LIMIT = 120;
export const BODY_LIMIT = 4000;
const READ_TIMEOUT_MS = 15_000;

export const SECURITY_HEADERS = Object.freeze({
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
});

export function applySecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
}

export function isLoopbackHost(host) {
  return host === '127.0.0.1';
}

// headersDistinct keeps duplicates that Node would otherwise discard or join.
function singleHeader(req, name) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

export function hasValidHost(req, authority) {
  return singleHeader(req, 'host') === authority;
}

export function isAllowedNavigation(req) {
  const sites = req.headersDistinct['sec-fetch-site'];
  // Non-browser local tools (curl / Node tests) omit Fetch Metadata headers.
  if (!sites) return true;
  if (sites.length !== 1) return false;
  const site = sites[0].toLowerCase();
  if (site === 'same-origin') return true;
  if (site === 'none') {
    const mode = singleHeader(req, 'sec-fetch-mode')?.toLowerCase();
    const dest = singleHeader(req, 'sec-fetch-dest')?.toLowerCase();
    return mode === 'navigate' && (!dest || dest === 'document');
  }
  return false;
}

export function isSameOriginPost(req, authority) {
  return singleHeader(req, 'origin') === `http://${authority}`
    && singleHeader(req, 'sec-fetch-site') === 'same-origin';
}

export function isUrlEncoded(req) {
  const type = singleHeader(req, 'content-type');
  return !!type && /^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(type);
}

export function createCsrf() {
  let secret = randomBytes(32);
  function issue(opId, epochGen) {
    return createHmac('sha256', secret)
      .update(JSON.stringify([opId, String(epochGen)]))
      .digest('hex');
  }

  return {
    issue,
    verify(opId, epochGen, token) {
      if (typeof token !== 'string' || token.length !== 64) return false;
      const actual = Buffer.from(token);
      const expected = Buffer.from(issue(opId, epochGen));
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    },
    rotate() {
      secret = randomBytes(32);
    },
  };
}

export function isValidCsrfTokenFormat(token) {
  return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token);
}

export function isValidOpId(opId) {
  return typeof opId === 'string' && /^OP-[A-Za-z0-9_-]{8,64}$/.test(opId);
}

export function isValidKind(kind) {
  return kind === 'task' || kind === 'reminder';
}

export function isValidForm(kind, title, body) {
  return isValidKind(kind) && typeof title === 'string' && title.length <= TITLE_LIMIT
    && typeof body === 'string' && body.length <= BODY_LIMIT && body.trim().length > 0;
}

// A truncated PEM block is still sensitive. Never classify an unlabelled hash or UUID.
const REDACTED = '[已脱敏]';
const REDACTED_LINE = '[该行含敏感内容已脱敏]';
const PRIVATE_KEY = /-----BEGIN[ \t]+(?:[\w.-]+[ \t]+)*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END[ \t]+(?:[\w.-]+[ \t]+)*PRIVATE KEY(?: BLOCK)?-----|$)/gi;
const PREFIXED_KEY = /\b(sk-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9_]{16,}|AKIA[A-Z0-9]{16,})\b/g;
const KV_ASSIGNMENT = /\b(?:password|api[_-]?key|secret|access[_-]?token|private[_-]?key)["']?[ \t]*=[ \t]*(?:"([^"\r\n]+)(?:"|$)|'([^'\r\n]+)(?:'|$)|([^\s"'=,;&<>`][^\s"'<>,;&`]*))/gi;
const JSON_SECRET = /"(?:password|api[_-]?key|secret|access[_-]?token|private[_-]?key)"[ \t]*:[ \t]*"([^"\r\n]+)"/gi;
const HEADER_SECRET = /\b(?:X-API-Key[ \t]*:[ \t]*([^\s\r\n]+)|Authorization[ \t]*:[ \t]*Basic[ \t]+([A-Za-z0-9+/=]{8,}))/gi;
const BEARER = /\b(Authorization[ \t]*:[ \t]*)?Bearer[ \t]+([a-z\d._~+/-]+=*)/gi;

const PLACEHOLDER_VALUE = /^(?:[*xX•_-]{3,}|redacted|example|placeholder|changeme|dummy|sample|test|none|null|undefined|empty|masked|your[_-]?[a-z0-9_-]*|<[^>\s]+>|\[已脱敏\]|\[该行含敏感内容已脱敏\])$/i;
const BENIGN_BEARER_WORD = /^(?:tokens?|auth(?:entication|orization)?|headers?|credentials?|challenges?|schemes?|implementations?|flows?|formats?|strings?|values?|examples?)$/i;

function isPlaceholder(raw) {
  const cleaned = raw.trim().replace(/[.,;:!?)]+$/, '');
  if (!cleaned) return true;
  if (PLACEHOLDER_VALUE.test(cleaned)) return true;
  // Prefixed examples like sk-example or sk-test-placeholder are documentation, not real secrets.
  if (/^(?:sk|ghp)[-_](?:example|placeholder|dummy|sample|test|redacted|xxx+)(?:[-_][a-z0-9_-]*)?$/i.test(cleaned)) {
    return true;
  }
  return false;
}

function hasSecretValue(raw) {
  const cleaned = raw.trim();
  return cleaned.length >= 4 && !isPlaceholder(cleaned);
}

function maskPrefixedKey(match, key) {
  return isPlaceholder(key) ? match : REDACTED;
}

function maskAssignment(match, doubleQuoted, singleQuoted, bare) {
  const value = doubleQuoted ?? singleQuoted ?? bare ?? '';
  if (!hasSecretValue(value)) return match;
  if (/^fields?$/i.test(value.trim())) return match;
  return REDACTED;
}

function maskJsonSecret(match, value) {
  return hasSecretValue(value) ? REDACTED : match;
}

function maskHeaderSecret(match, apiKey, basicCred) {
  const value = apiKey ?? basicCred ?? '';
  return hasSecretValue(value) ? REDACTED : match;
}

function maskBearer(match, header, value) {
  // Sentence punctuation is common in discussions of "Bearer tokens."
  const token = value.endsWith('.') ? value.slice(0, -1) : value;
  if (!token || BENIGN_BEARER_WORD.test(token) || isPlaceholder(token)) {
    return match;
  }
  if (header) return token.length >= 6 ? REDACTED : match;
  // Without an explicit Authorization header, require token-like entropy (digits/symbols/mixed case)
  // so ordinary English phrases like "Bearer implementation" are not rejected.
  const hasDigit = /\d/.test(token);
  const hasSymbol = /[^a-zA-Z0-9]/.test(token);
  const hasMixedCase = /[a-z]/.test(token) && /[A-Z]/.test(token);
  const looksLikeCredential = (token.length >= 16 && (hasDigit || hasSymbol || hasMixedCase))
    || (token.length >= 10 && hasDigit && /[a-zA-Z]/.test(token));
  return looksLikeCredential ? REDACTED : match;
}

function maskSecrets(text) {
  return text.replace(PRIVATE_KEY, REDACTED)
    .replace(HEADER_SECRET, maskHeaderSecret)
    .replace(BEARER, maskBearer)
    .replace(PREFIXED_KEY, maskPrefixedKey)
    .replace(JSON_SECRET, maskJsonSecret)
    .replace(KV_ASSIGNMENT, maskAssignment);
}

export function detectHighConfidenceSecret(text) {
  return maskSecrets(text) !== text;
}

export function redactForRefill(text, maxLength = BODY_LIMIT) {
  // Redact whole PEM blocks first, then mask any entire line containing a detected credential
  // so trailing fragments (e.g. `password=foo&bar`) cannot survive partial regex matching.
  const withoutPem = text.replace(PRIVATE_KEY, REDACTED_LINE);
  const safeLines = withoutPem.split('\n').map((line) => (
    detectHighConfidenceSecret(line) ? REDACTED_LINE : line
  ));
  return safeLines.join('\n').slice(0, maxLength).toWellFormed();
}

export class RequestError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

function parseForm(bytes) {
  const fields = new Map();
  // URLSearchParams alone accepts broken percent escapes and replaces bad UTF-8.
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const decode = (part) => decodeURIComponent(part.replace(/\+/g, ' '));
  for (const pair of source.split('&')) {
    if (!pair) continue;
    const equals = pair.indexOf('=');
    const key = decode(equals < 0 ? pair : pair.slice(0, equals));
    const value = equals < 0 ? '' : decode(pair.slice(equals + 1));
    if (fields.has(key)) throw new RequestError(400);
    fields.set(key, value);
  }
  return fields;
}

export function checkPostHeaders(req, maxBodyBytes = 65_536) {
  if (!isUrlEncoded(req)) throw new RequestError(415);
  const length = req.headers['content-length'];
  if (length !== undefined && Number(length) > maxBodyBytes) throw new RequestError(413);
}

export async function readUrlEncodedBody(req, maxBodyBytes = 65_536) {
  checkPostHeaders(req, maxBodyBytes);

  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => fail(408), READ_TIMEOUT_MS);
    function cleanup() {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onError);
    }
    function fail(status) {
      cleanup();
      reject(new RequestError(status));
    }
    function onError() {
      fail(400);
    }
    function onData(chunk) {
      size += chunk.length;
      if (size > maxBodyBytes) return fail(413);
      chunks.push(chunk);
    }
    function onEnd() {
      cleanup();
      try {
        resolve(parseForm(Buffer.concat(chunks, size)));
      } catch {
        reject(new RequestError(400));
      }
    }
    req.once('error', onError);
    req.once('aborted', onError);
    req.once('end', onEnd);
    req.on('data', onData);
  });
}
