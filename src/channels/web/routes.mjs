import { readLatestBriefing } from '../../shared/briefing.mjs';
import { MailboxError, isEntityId, issueOpId } from '../../shared/protocol.mjs';
import { rejectUnexpectedBody } from '../http-utils.mjs';
import {
  HTTP_MAX_BODY_BYTES, RequestError, applySecurityHeaders, checkPostHeaders, hasValidHost, inspectNavigation,
  isSameOriginPost, isValidCsrfTokenFormat, readUrlEncodedBody, singleHeader,
} from './security.mjs';
import {
  XIAOLONG, buildOperation, checkOperationId, composeLocation, composeModel, readSubmission, refillModel,
} from './forms.mjs';
import {
  renderCompose, renderConflict, renderCrossEpochUnknown, renderDegradedHome, renderEpochMismatch, renderError,
  renderAdvanced, renderEvidencePreview, renderHome, renderInboxMore,
  renderInvalidEpoch, renderMissingReceipt, renderReceipt, renderReceiptsPage, renderReminderDetail, renderRemindersPage,
  renderSecretRejected, renderTaskDetail, renderTasksPage,
} from './html.mjs';

function html(res, status, content) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(content);
}

export function sendError(res, status, hint) {
  if (res.destroyed || res.writableEnded) return;
  if (!res.req.complete) res.setHeader('Connection', 'close');
  html(res, status, renderError(status, hint));
}

export function sendNavigationError(res, nav) {
  if (nav.reason === 'cross_site_blocked' && nav.meta.mode === 'navigate' && nav.meta.dest === 'document') {
    return sendError(res, 403, 'cross_site_blocked');
  }
  return sendError(res, 403);
}

function redirect(res, location) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(303, { Location: location });
  res.end();
}

function showReceipt(res, opId, lookup, flags) {
  switch (lookup.status) {
    case 'found': return html(res, 200, renderReceipt(lookup.receipt, lookup.result, flags));
    case 'not_found': return html(res, 404, renderMissingReceipt(opId));
    case 'unknown_cross_epoch': return html(res, 409, renderCrossEpochUnknown(opId));
    case 'invalid_epoch': return html(res, 400, renderInvalidEpoch(opId));
    default: return sendError(res, 500);
  }
}

function listPage(res, query, read, render, cursor = 'after') {
  const options = {};
  for (const [name, value] of query) {
    if ((name !== 'limit' && name !== cursor) || Object.hasOwn(options, name)) throw new RequestError(400);
    if (name !== 'after' && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      throw new RequestError(400);
    }
    options[name] = name === 'after' ? value : Number(value);
  }
  try {
    const result = read(XIAOLONG, options);
    html(res, 200, render({ ...result, limit: options.limit }));
  } catch (error) {
    if (!(error instanceof MailboxError) || error.code !== 'CURSOR_STALE') throw error;
    html(res, 409, render({ stale: true }));
  }
}

function eventOptions(query) {
  const options = {};
  for (const [key, value] of query) {
    if (key === 'events_before' && options.eventsBefore === undefined) options.eventsBefore = value;
    else if (key === 'events_limit' && options.eventsLimit === undefined && /^[1-9]\d*$/.test(value)) {
      options.eventsLimit = Number(value);
    } else throw new RequestError(400);
  }
  // The core validates the cursor pair and the 1–100 page size before reading.
  return options;
}

export function createWebHandler({
  authority, mailbox, csrf, maxBodyBytes = HTTP_MAX_BODY_BYTES, isClosing = () => false, _afterCommitHook,
}) {
  const { epochGen, activationId } = mailbox;

  async function afterCommit(res, opId, commitSeq) {
    const controller = new AbortController();
    const stopped = Promise.withResolvers();
    const stop = () => {
      controller.abort();
      stopped.resolve();
    };
    res.once('close', stop);
    // The server exposes shutdown through a predicate. Poll only during an injected hook.
    const timer = setInterval(() => { if (isClosing()) stop(); }, 25).unref();
    try {
      if (res.destroyed || isClosing()) stop();
      await Promise.race([
        _afterCommitHook({ opId, commitSeq, signal: controller.signal }), stopped.promise,
      ]);
    } catch {
      // This test hook runs after commit. It cannot change the durable outcome.
    } finally {
      clearInterval(timer);
      res.off('close', stop);
    }
  }

  function compose(res, opId, query) {
    const fresh = opId === 'new';
    if (!fresh) {
      const found = mailbox.getReceipt(XIAOLONG, opId);
      if (found.status !== 'not_found') return showReceipt(res, opId, found, { alreadySubmitted: true });
    }
    const model = composeModel(mailbox, query, fresh);
    if (model.stale) return html(res, 409, renderCompose({ ...model, opId, epochGen }));
    if (fresh) return redirect(res, composeLocation(issueOpId(epochGen), model));
    html(res, 200, renderCompose({ ...model, opId, epochGen, csrfToken: csrf.issue(opId, epochGen, activationId) }));
  }

  async function submit(req, res, opId) {
    if (!isSameOriginPost(req, authority)) return sendError(res, 403);
    checkPostHeaders(req, maxBodyBytes);
    if (singleHeader(req, 'expect')?.toLowerCase() === '100-continue') res.writeContinue();
    const fields = await readUrlEncodedBody(req, maxBodyBytes);
    const gen = checkOperationId(fields, opId);
    if (gen !== epochGen || fields.get('epoch_gen') !== String(epochGen) || fields.get('activation_id') !== activationId) {
      return html(res, 409, renderEpochMismatch(opId));
    }
    const token = fields.get('csrf_token');
    if (!csrf.verify(opId, epochGen, activationId, token)) {
      const found = mailbox.getReceipt(XIAOLONG, opId);
      if (found.status === 'found') {
        return html(res, 403, renderReceipt(found.receipt, found.result, { alreadySubmitted: true }));
      }
      if (found.status !== 'not_found') return showReceipt(res, opId, found);
      if (!isValidCsrfTokenFormat(token)) return sendError(res, 403);
      return html(res, 403, renderCompose({
        ...refillModel(fields), opId, epochGen, csrfToken: csrf.issue(opId, epochGen, activationId),
      }));
    }
    // Let the transaction check for an existing receipt before it checks versions.
    const op = buildOperation({ ...readSubmission(fields), opId, epochGen });
    if (isClosing()) return sendError(res, 503);
    let result;
    try {
      result = await mailbox.applyOperation(XIAOLONG, op);
    } catch (error) {
      if (!(error instanceof MailboxError)) throw error;
      if (error.code === 'SECRET_REJECTED') return html(res, 400, renderSecretRejected());
      if (error.code === 'EPOCH_MISMATCH') return html(res, 409, renderEpochMismatch(opId));
      if (error.statusCode === 409) return html(res, 409, renderConflict(op, error.code));
      throw error;
    }
    if (!result.deduplicated && _afterCommitHook) await afterCommit(res, opId, result.commit_seq);
    const flags = new URLSearchParams();
    if (result.deduplicated) flags.set('dedup', '1');
    if (result.briefing_lagging) flags.set('lagging', '1');
    redirect(res, '/receipts/' + opId + (flags.size ? '?' + flags : ''));
  }

  return async function handleWebRequest(req, res) {
    try {
      applySecurityHeaders(res);
      if (isClosing()) return sendError(res, 503);
      if (!hasValidHost(req, authority)) return sendError(res, 403);
      if (mailbox.mode === 'degraded' && (req.method !== 'GET' || req.url !== '/')) return sendError(res, 503);
      const path = req.url.split('?', 1)[0];
      const query = new URLSearchParams(req.url.slice(path.length + 1));
      const route = /^\/(compose|operations|receipts|tasks|reminders|evidence)\/([^/]+)$/.exec(path);
      if (route?.[1] === 'operations') {
        if (req.method !== 'POST') return sendError(res, 405);
        return await submit(req, res, route[2]);
      }
      if (req.method !== 'GET') return sendError(res, 405);
      const nav = inspectNavigation(req);
      if (!nav.allowed) return sendNavigationError(res, nav);
      rejectUnexpectedBody(req);
      if (mailbox.mode === 'degraded') {
        const offlineBriefing = await readLatestBriefing(mailbox.dataDir);
        return html(res, 503, renderDegradedHome({
          faultCode: mailbox.faultCode, faultMessage: mailbox.faultMessage, offlineBriefing,
        }));
      }
      if (path === '/') return html(res, 200, renderHome(mailbox.getInbox(XIAOLONG, { limit: 5 }), activationId));
      if (path === '/advanced') return html(res, 200, renderAdvanced(mailbox.getBriefing(XIAOLONG)));
      if (path === '/inbox/decisions' || path === '/inbox/reviews') {
        return html(res, 200, renderInboxMore(mailbox.getInbox(XIAOLONG, { limit: 20 }), path, activationId));
      }
      if (path === '/tasks') return listPage(res, query, mailbox.listTasks, renderTasksPage);
      if (path === '/reminders') return listPage(res, query, mailbox.listReminders, renderRemindersPage);
      if (path === '/receipts') return listPage(res, query, mailbox.listReceipts, renderReceiptsPage, 'before');
      if (!route) return sendError(res, 404);
      const [, resource, id] = route;
      if (resource === 'compose') return compose(res, id, query);
      if (!isEntityId(id)) return sendError(res, 400);
      if (resource === 'evidence') {
        const item = mailbox.getEvidence(XIAOLONG, id);
        return item ? html(res, 200, renderEvidencePreview(item)) : sendError(res, 404);
      }
      if (resource === 'reminders') {
        const item = mailbox.getReminder(XIAOLONG, id);
        return item ? html(res, 200, renderReminderDetail(item, activationId)) : sendError(res, 404);
      }
      if (resource === 'tasks') {
        const options = eventOptions(query);
        const detail = mailbox.getWebTaskDetail(XIAOLONG, id, options);
        return detail ? html(res, 200, renderTaskDetail(detail, activationId, options)) : sendError(res, 404);
      }
      return showReceipt(res, id, mailbox.getReceipt(XIAOLONG, id), {
        dedup: query.get('dedup') === '1', lagging: query.get('lagging') === '1',
      });
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (error instanceof RequestError) return sendError(res, error.status);
      if (error instanceof MailboxError) return sendError(res, error.statusCode);
      sendError(res, 500);
    }
  };
}
