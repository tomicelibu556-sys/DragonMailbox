import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BODY_LIMIT, TITLE_LIMIT, RequestError, checkPostHeaders, detectHighConfidenceSecret,
  isSameOriginPost, isValidCsrfTokenFormat, isValidForm, isValidKind, isValidOpId,
  readUrlEncodedBody, redactForRefill,
} from './security.mjs';
import {
  renderCompose, renderConflict, renderEpochMismatch, renderError, renderHome,
  renderMissingReceipt, renderReceipt, renderSecretRejected,
} from './html.mjs';

function newOpId() {
  const stamp = new Date().toISOString().slice(0, 19).replace(/\D/g, '');
  return `OP-${stamp}-${randomBytes(4).toString('hex')}`;
}

function html(res, status, content) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(content);
}

export function sendError(res, status) {
  // Do not wait for a rejected or overlong upload on a keep-alive connection.
  if (!res.req.complete) res.setHeader('Connection', 'close');
  html(res, status, renderError(status));
}

function redirect(res, location) {
  res.writeHead(303, { Location: location });
  res.end();
}

function methodNotAllowed(res, method) {
  res.setHeader('Allow', method);
  sendError(res, 405);
}

export function createRequestHandler({
  authority, instanceInfo, store, csrf, maxBodyBytes, simulateDelayMs,
}) {
  const epochGen = instanceInfo.epoch_gen;

  function compose(res, opId, query) {
    if (opId !== 'new') {
      if (!isValidOpId(opId)) return sendError(res, 400);
      const receipt = store.getReceipt(opId);
      if (receipt) return html(res, 200, renderReceipt(receipt, { alreadySubmitted: true }));
    }
    const kinds = query.getAll('kind');
    const kind = kinds[0] ?? (opId === 'new' ? undefined : 'task');
    if (kinds.length > 1 || !isValidKind(kind)) return sendError(res, 400);
    if (opId === 'new') return redirect(res, `/compose/${newOpId()}?kind=${kind}`);
    html(res, 200, renderCompose({ opId, kind, epochGen, csrfToken: csrf.issue(opId, epochGen) }));
  }

  async function submit(req, res, opId) {
    if (!isSameOriginPost(req, authority)) return sendError(res, 403);
    checkPostHeaders(req, maxBodyBytes);
    if (req.headers.expect) res.writeContinue();
    const fields = await readUrlEncodedBody(req, maxBodyBytes);
    if (!isValidOpId(opId) || fields.get('op_id') !== opId) return sendError(res, 400);
    if (fields.get('epoch_gen') !== String(epochGen)) {
      return html(res, 409, renderEpochMismatch());
    }

    const kind = fields.get('kind');
    const title = fields.get('title') ?? '';
    // Native textarea submission turns a single newline into CRLF.
    const body = (fields.get('body') ?? '').replace(/\r\n?/g, '\n');
    const token = fields.get('csrf_token');
    if (!csrf.verify(opId, epochGen, token)) {
      // Only allow refill for structurally valid expired tokens and valid kind;
      // missing or malformed tokens/kinds are rejected directly without refill.
      if (!isValidCsrfTokenFormat(token)) return sendError(res, 403);
      if (!isValidKind(kind)) return sendError(res, 400);
      return html(res, 403, renderCompose({
        opId, kind, epochGen, csrfToken: csrf.issue(opId, epochGen),
        refill: true, hasReceipt: !!store.getReceipt(opId),
        title: redactForRefill(title, TITLE_LIMIT), body: redactForRefill(body, BODY_LIMIT),
      }));
    }

    if (!isValidForm(kind, title, body)) return sendError(res, 400);
    if (detectHighConfidenceSecret(title) || detectHighConfidenceSecret(body)) {
      return html(res, 400, renderSecretRejected());
    }

    const { outcome } = await store.commitOperation({ opId, kind, title, body, epochGen });
    if (outcome === 'conflict') return html(res, 409, renderConflict(opId));
    if (outcome === 'dedup') return redirect(res, `/receipts/${opId}?dedup=1`);
    // The receipt is already visible to GETs and retries during this delay.
    // Cancel the synthetic delay immediately if the client disconnects.
    if (simulateDelayMs > 0 && !res.destroyed && !res.writableEnded) {
      const controller = new AbortController();
      const cancelDelay = () => controller.abort();
      res.once('close', cancelDelay);
      try {
        await delay(simulateDelayMs, undefined, { signal: controller.signal });
      } catch (error) {
        if (error?.name !== 'AbortError') throw error;
      } finally {
        res.off('close', cancelDelay);
      }
      if (res.destroyed || res.writableEnded) return;
    }
    redirect(res, `/receipts/${opId}`);
  }

  return async function handleRequest(req, res) {
    try {
      const path = req.url.split('?', 1)[0];
      const query = new URLSearchParams(req.url.slice(path.length + 1));
      const route = /^\/(compose|operations|receipts)\/([^/]+)$/.exec(path);
      if (route?.[1] === 'operations') {
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
        return await submit(req, res, route[2]);
      }
      if (!route && path !== '/' && path !== '/health') return sendError(res, 404);
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
      if (path === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(instanceInfo));
      }
      if (path === '/') return html(res, 200, renderHome(store.listItems(), store.listReceipts(10)));
      const [, resource, opId] = route;
      if (resource === 'compose') return compose(res, opId, query);
      if (!isValidOpId(opId)) return sendError(res, 400);
      const receipt = store.getReceipt(opId);
      if (!receipt) return html(res, 404, renderMissingReceipt(opId));
      html(res, 200, renderReceipt(receipt, { dedup: query.get('dedup') === '1' }));
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      sendError(res, error instanceof RequestError ? error.status : 500);
    }
  };
}
