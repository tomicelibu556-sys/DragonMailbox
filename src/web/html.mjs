import { BODY_LIMIT, TITLE_LIMIT } from './security.mjs';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (char) => ENTITIES[char]);
}

function page(title, content, home = false) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} · DragonMailbox</title>
  <style>
    * { box-sizing: border-box }
    body { margin: auto; max-width: 48rem; padding: 1.5rem; color: #192c38; background: #f6f8fa;
      font: 1rem/1.65 system-ui, "Microsoft YaHei", sans-serif; overflow-wrap: anywhere }
    header, nav, li { display: flex; flex-wrap: wrap; align-items: baseline; gap: .5rem 1rem }
    header, li { justify-content: space-between }
    header { color: #435c6a; border-bottom: 1px solid #ced9df; padding-bottom: 1rem }
    h1 { font-size: 1.6rem }
    h2 { font-size: 1.1rem; margin: 0 0 .75rem }
    a { color: #075f82; text-underline-offset: .2em }
    nav a, button { display: inline-block; background: #075f82; color: white; font: inherit;
      border-radius: .4rem; border: 0; padding: .55rem 1rem; text-decoration: none; cursor: pointer }
    nav a:hover, button:hover { background: #034760 }
    :focus-visible { outline: 3px solid #d77714; outline-offset: 3px }
    section, form, article { margin: 1.2rem 0; padding: 1.2rem; background: white;
      border: 1px solid #dbe3e8; border-radius: .6rem }
    ul, dl { padding: 0; margin: 0 }
    li { padding: .55rem 0; border-top: 1px solid #ebeff1 }
    small, dt, time { color: #465e6a }
    dt { margin-top: .65rem; font-size: .9rem }
    dd { margin: 0; white-space: pre-wrap }
    code { font-size: .95rem }
    label { display: block; font-weight: 600 }
    input, textarea, select { width: 100%; font: inherit; padding: .5rem; margin: .35rem 0 1rem;
      border: 1px solid #879ba6; border-radius: .3rem }
    textarea { resize: vertical }
    aside { margin: 1rem 0; padding: .8rem 1rem; border-left: .25rem solid #bb780a; background: #fff3d9 }
  </style>
</head>
<body>
  <header><strong>DragonMailbox</strong>${home ? '' : '<a href="/">返回首页</a>'}</header>
  <main><h1>${escapeHtml(title)}</h1>${content}</main>
</body>
</html>`;
}

function kindLabel(kind) {
  return kind === 'task' ? '任务' : '提醒';
}

function receiptLink(opId, label) {
  return `<a href="/receipts/${escapeHtml(opId)}">${escapeHtml(label)}</a>`;
}

function operationNumber(opId) {
  return `<p>操作编号 <code data-testid="op-id-display">${escapeHtml(opId)}</code></p>`;
}

export function renderHome(items, receipts) {
  const entries = items.map((item) => `<li>
    ${receiptLink(item.op_id, item.title || '（无标题）')}
    <small>${kindLabel(item.kind)} · ${escapeHtml(item.item_id)}</small></li>`);
  const recent = receipts.map((receipt) => `<li>
    ${receiptLink(receipt.op_id, receipt.op_id)}
    <time>${escapeHtml(receipt.committed_at)}</time></li>`);
  return page('小龙信箱', `
    <nav aria-label="新建">
      <a href="/compose/new?kind=task" data-testid="nav-new-task">新建任务</a>
      <a href="/compose/new?kind=reminder" data-testid="nav-new-reminder">新建提醒</a>
    </nav>
    <section data-testid="items-section"><h2>任务与提醒</h2>
      ${entries.length ? `<ul>${entries.join('')}</ul>` : '<p>还没有任务或提醒。</p>'}
    </section>
    <section data-testid="receipts-section"><h2>最近写入回执</h2>
      ${recent.length ? `<ul>${recent.join('')}</ul>` : '<p>还没有提交回执。</p>'}
    </section>`, true);
}

export function renderCompose({
  opId, kind, epochGen, csrfToken, title = '', body = '', refill = false, hasReceipt = false,
}) {
  const notice = refill ? `<aside role="alert" data-testid="csrf-refill-notice">
    表单令牌已失效，服务可能已重启。本次请求未写入。
    已保留原操作编号，回填内容可能已截短或脱敏。
    ${hasReceipt ? `此编号已有回执，请先${receiptLink(opId, '核对原回执')}，避免重复提交。`
      : '请核对内容，再次点击提交确认。'}
  </aside>` : '';
  // HTML discards the first LF immediately following the textarea start tag.
  const draft = body.startsWith('\n') ? '\n' + body : body;
  const composeHref = `/compose/${escapeHtml(opId)}?kind=${escapeHtml(kind)}`;
  const footer = hasReceipt ? '' : refill
    ? `<p>提交超时后，请用原编号${receiptLink(opId, '查询回执')}，或打开<a href="${composeHref}">原建单页</a>核对（请勿直接刷新本提交地址）。</p>`
    : `<p>提交超时后，请用原编号${receiptLink(opId, '查询回执')}，或重新打开此页核对。</p>`;
  return page(`新建${kindLabel(kind)}`, `
    ${operationNumber(opId)}
    ${notice}
    <form method="POST" action="/operations/${escapeHtml(opId)}" data-testid="compose-form">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <input type="hidden" name="op_id" value="${escapeHtml(opId)}">
      <input type="hidden" name="epoch_gen" value="${escapeHtml(epochGen)}">
      <input type="hidden" name="kind" value="${escapeHtml(kind)}">
      <label for="title">标题 <small>选填，最多 ${TITLE_LIMIT} 字</small></label>
      <input type="text" id="title" name="title" maxlength="${TITLE_LIMIT}" value="${escapeHtml(title)}">
      <label for="body">正文 <small>必填，最多 ${BODY_LIMIT} 字</small></label>
      <textarea id="body" name="body" rows="9" maxlength="${BODY_LIMIT}" required>${escapeHtml(draft)}</textarea>
      <button type="submit" data-testid="submit-btn">提交${kindLabel(kind)}</button>
    </form>
    ${footer}`);
}

export function renderReceipt(receipt, { alreadySubmitted = false, dedup = false } = {}) {
  const opId = receipt.op_id;
  return page('提交回执', `
    <article data-testid="receipt-page">
      ${alreadySubmitted ? `<aside data-testid="compose-already-submitted">此操作已提交。
        ${receiptLink(opId, '打开永久回执')}</aside>` : ''}
      ${dedup ? '<aside data-testid="dedup-notice">重复提交，已返回原回执，未重复写入。</aside>' : ''}
      <h2>${kindLabel(receipt.kind)}已写入 · ${escapeHtml(receipt.item_id)}</h2>
      ${operationNumber(opId)}
      <dl>
        <dt>标题</dt><dd>${escapeHtml(receipt.title || '（无标题）')}</dd>
        <dt>正文</dt><dd>${escapeHtml(receipt.body)}</dd>
        <dt>提交时间（UTC）</dt><dd><time>${escapeHtml(receipt.committed_at)}</time></dd>
        <dt>提交人与通道</dt><dd>${escapeHtml(receipt.actor)} · ${escapeHtml(receipt.channel)}</dd>
        <dt>提交时的恢复代次</dt><dd>${escapeHtml(receipt.epoch_gen)}</dd>
        <dt>内容摘要（SHA-256）</dt><dd><code>${escapeHtml(receipt.payload_hash)}</code></dd>
      </dl>
    </article>`);
}

export function renderMissingReceipt(opId) {
  return page('尚未确认提交', `
    ${operationNumber(opId)}
    <aside data-testid="receipt-not-found">尚未确认提交，未查到持久化回执，不代表一定失败。</aside>
    <p>请稍后${receiptLink(opId, '重新查询此编号')}，确认结果前请勿另建操作。</p>`);
}

export function renderConflict(opId) {
  return page('提交内容冲突', `
    <aside data-testid="op-conflict">同一操作编号已提交其他内容，本次请求未写入。</aside>
    ${operationNumber(opId)}${receiptLink(opId, '核对原回执')}`);
}

export function renderEpochMismatch() {
  return page('表单已跨代', `<aside data-testid="epoch-mismatch">信箱恢复代次已改变。
    本次请求未写入，也未回填。请返回首页核对最近的回执。</aside>`);
}

export function renderSecretRejected() {
  return page('请移除敏感内容', `<aside data-testid="secret-rejected">
    检测到疑似私钥或认证凭据。本次请求未写入，请移除敏感内容后再提交。</aside>`);
}

const ERRORS = {
  400: '请求格式有误，请检查操作编号、类型、正文和长度限制。',
  403: '请求来源不符合要求，请从本机信箱页面访问。',
  404: '未找到此页面。',
  405: '此页面不支持该请求方法。',
  408: '读取请求超时，请先核对提交回执。',
  413: '提交内容超过请求大小限制。',
  415: '请使用信箱提供的原生表单提交。',
  417: '不支持此请求条件。',
  500: '服务处理请求时出错。若刚才正在提交，请使用原操作编号核对回执。',
  503: '信箱暂未就绪，请稍后再试。',
};

export function renderError(status) {
  return page(`请求未完成（${status}）`, `<p>${ERRORS[status] ?? ERRORS[500]}</p>`);
}
