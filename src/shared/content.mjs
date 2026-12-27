import { createHash } from 'node:crypto';

export const TITLE_LIMIT = 120;
export const BODY_LIMIT = 4000;
export const EVIDENCE_MAX_BYTES = 32768;

// Shared by input checks and the protocol without loading the database layer.
export class MailboxError extends Error {
  constructor(statusCode, code, message = code, details = null) {
    super(message);
    this.name = 'MailboxError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function normalizeLineEndings(text) {
  return text.replace(/\r\n?/g, '\n');
}

export function utf8ByteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

// A truncated PEM block is still sensitive. Never classify an unlabelled hash or UUID.
const REDACTED = '[已脱敏]';
const REDACTED_LINE = '[该行含敏感内容已脱敏]';
const PRIVATE_KEY = /-----BEGIN[ \t]+(?:[\w.-]+[ \t]+)*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END[ \t]+(?:[\w.-]+[ \t]+)*PRIVATE KEY(?: BLOCK)?-----|$)/gi;
const PREFIXED_KEY = /\b(sk-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9_]{16,}|AKIA[A-Z0-9]{16,})\b/g;
const KV_ASSIGNMENT = /\b(?:password|api[_-]?key|secret|access[_-]?token|private[_-]?key)["']?[ \t]*=[ \t]*(?:"([^"\r\n]+)(?:"|$)|'([^'\r\n]+)(?:'|$)|([^\s"'=,;&<>`][^\s"'<>,;&`]*))/gi;
const JSON_SECRET = /"(?:password|api[_-]?key|x-api-key|secret|access[_-]?token|private[_-]?key)"[ \t]*:[ \t]*"([^"\r\n]+)"/gi;
const JSON_AUTH_HEADER = /"authorization"[ \t]*:[ \t]*"(?:(Bearer|Basic)[ \t]+)?([^"\r\n]+)"/gi;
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

function maskJsonAuth(match, scheme, value) {
  const cleaned = value.trim();
  if (!cleaned || isPlaceholder(cleaned)) return match;
  if (/^bearer$/i.test(scheme ?? '')) {
    return maskBearer(match, 'Authorization:', cleaned) === REDACTED ? REDACTED : match;
  }
  if (/^basic$/i.test(scheme ?? '')) {
    return cleaned.length >= 8 && hasSecretValue(cleaned) ? REDACTED : match;
  }
  return hasSecretValue(cleaned) && !BENIGN_BEARER_WORD.test(cleaned) ? REDACTED : match;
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
    .replace(JSON_AUTH_HEADER, maskJsonAuth)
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

export function assertNoHighConfidenceSecret(fields) {
  if (typeof fields === 'string') {
    if (detectHighConfidenceSecret(fields)) {
      throw new MailboxError(400, 'SECRET_REJECTED', '内容中含有高可信敏感信息，请脱敏后再提交。');
    }
  } else if (fields && typeof fields === 'object') {
    for (const value of Object.values(fields)) assertNoHighConfidenceSecret(value);
  }
}
