import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  HTTP_MAX_BODY_BYTES, HTTP_READ_TIMEOUT_MS, RequestError, checkContentLength, readBoundedBody, singleHeader,
} from '../http-utils.mjs';

export {
  HTTP_MAX_BODY_BYTES, HTTP_READ_TIMEOUT_MS, RequestError, checkContentLength, readBoundedBody, singleHeader,
};
export { BODY_LIMIT, TITLE_LIMIT, detectHighConfidenceSecret, redactForRefill } from '../../shared/content.mjs';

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

export function hasValidHost(req, authority) {
  return singleHeader(req, 'host') === authority;
}

function headerEnum(req, name) {
  const values = req.headersDistinct[name];
  if (!values) return { present: false, duplicate: false, value: undefined };
  if (values.length > 1) return { present: true, duplicate: true, value: undefined };
  return { present: true, duplicate: false, value: values[0].trim().toLowerCase() };
}

const SAFE_FETCH_SITES = new Set(['same-origin', 'same-site', 'cross-site', 'none']);
const SAFE_FETCH_MODES = new Set(['navigate', 'same-origin', 'cors', 'no-cors', 'websocket']);
const SAFE_FETCH_DESTS = new Set(['document', 'empty', 'image', 'style', 'script', 'font', 'iframe', 'object', 'embed']);

function sanitizeEnum(field, allowlist) {
  if (field.duplicate) return 'duplicate';
  if (!field.present) return 'missing';
  return allowlist.has(field.value) ? field.value : '<other>';
}

function isValidSameOriginCombo(mode, dest) {
  if (!mode || !dest) return false;
  if (mode === 'navigate') return dest === 'document';
  if (mode === 'same-origin') return dest === 'empty' || dest === 'document';
  if (mode === 'no-cors') return ['style', 'image', 'font', 'script', 'empty'].includes(dest);
  if (mode === 'cors') return ['empty', 'script', 'style', 'font'].includes(dest);
  return false;
}

export function inspectNavigation(req, target = req?.url ?? '') {
  const site = headerEnum(req, 'sec-fetch-site');
  const mode = headerEnum(req, 'sec-fetch-mode');
  const dest = headerEnum(req, 'sec-fetch-dest');
  const meta = {
    site: sanitizeEnum(site, SAFE_FETCH_SITES),
    mode: sanitizeEnum(mode, SAFE_FETCH_MODES),
    dest: sanitizeEnum(dest, SAFE_FETCH_DESTS),
  };

  if (site.duplicate || mode.duplicate || dest.duplicate) {
    return { allowed: false, reason: 'duplicate_fetch_metadata', meta };
  }
  if (!site.present && !mode.present && !dest.present) {
    return target === '/health'
      ? { allowed: true, reason: 'health_no_fetch_metadata', meta }
      : { allowed: false, reason: 'missing_fetch_metadata', meta };
  }
  if (!site.present || !mode.present || !dest.present) {
    return { allowed: false, reason: 'incomplete_fetch_metadata', meta };
  }
  if (site.value === 'same-origin') {
    return isValidSameOriginCombo(mode.value, dest.value)
      ? { allowed: true, reason: 'same_origin', meta }
      : { allowed: false, reason: 'inconsistent_same_origin_metadata', meta };
  }
  const isTopDocumentNav = mode.value === 'navigate' && dest.value === 'document';
  if (site.value === 'none') {
    return isTopDocumentNav
      ? { allowed: true, reason: 'none_top_navigation', meta }
      : { allowed: false, reason: 'none_non_navigate', meta };
  }
  if (site.value === 'cross-site' || site.value === 'same-site') {
    // Only exact "/" (no query string) is open to cross-site top-level document navigation.
    if (req.method === 'GET' && target === '/' && isTopDocumentNav) {
      return { allowed: true, reason: 'cross_site_home_navigation', meta };
    }
    return { allowed: false, reason: 'cross_site_blocked', meta };
  }
  return { allowed: false, reason: 'unknown_fetch_site', meta };
}

export function isAllowedNavigation(req, target = req?.url ?? '') {
  return inspectNavigation(req, target).allowed;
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
  function issue(opId, epochGen, activationId) {
    return createHmac('sha256', secret)
      .update(JSON.stringify([opId, String(epochGen), activationId]))
      .digest('hex');
  }

  return {
    issue,
    verify(opId, epochGen, activationId, token) {
      if (!isValidCsrfTokenFormat(token)) return false;
      return timingSafeEqual(Buffer.from(token), Buffer.from(issue(opId, epochGen, activationId)));
    },
    rotate() {
      secret = randomBytes(32);
    },
  };
}

export function isValidCsrfTokenFormat(token) {
  return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token);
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

export function checkPostHeaders(req, maxBodyBytes = HTTP_MAX_BODY_BYTES) {
  if (!isUrlEncoded(req)) throw new RequestError(415);
  checkContentLength(req, maxBodyBytes);
}

export async function readUrlEncodedBody(req, maxBodyBytes = HTTP_MAX_BODY_BYTES) {
  checkPostHeaders(req, maxBodyBytes);
  const bytes = await readBoundedBody(req, maxBodyBytes, HTTP_READ_TIMEOUT_MS);
  try {
    return parseForm(bytes);
  } catch (error) {
    if (error instanceof URIError || error instanceof TypeError) throw new RequestError(400);
    throw error;
  }
}
