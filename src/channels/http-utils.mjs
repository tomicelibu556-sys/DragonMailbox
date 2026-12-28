export const HTTP_MAX_BODY_BYTES = 512 * 1024;
export const HTTP_READ_TIMEOUT_MS = 15_000;

export class RequestError extends Error {
  constructor(status, code = 'BAD_REQUEST', message = `HTTP ${status}`) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function singleHeader(req, name) {
  const values = req.headersDistinct?.[name];
  return values?.length === 1 ? values[0] : undefined;
}

export function hasHeader(req, name) {
  return (req.headersDistinct?.[name]?.length ?? 0) > 0;
}

export function hasDuplicateHeader(req, name) {
  return (req.headersDistinct?.[name]?.length ?? 0) > 1;
}

export function parseContentLength(req) {
  const values = req.headersDistinct?.['content-length'];
  if (!values || values.length === 0) return null;
  if (values.length > 1) throw new RequestError(400, 'INVALID_CONTENT_LENGTH', '重复的 Content-Length 请求头。');
  const raw = values[0].trim();
  if (!/^\d+$/.test(raw)) throw new RequestError(400, 'INVALID_CONTENT_LENGTH', '无效的 Content-Length 请求头。');
  const length = Number(raw);
  if (!Number.isSafeInteger(length)) throw new RequestError(413, 'PAYLOAD_TOO_LARGE', '请求体超过大小限制。');
  return length;
}

export function checkContentLength(req, maxBytes = HTTP_MAX_BODY_BYTES) {
  const length = parseContentLength(req);
  if (length !== null && length > maxBytes) {
    throw new RequestError(413, 'PAYLOAD_TOO_LARGE', '请求体超过大小限制。');
  }
  return length;
}

export function rejectUnexpectedBody(req) {
  if (hasHeader(req, 'transfer-encoding')) {
    throw new RequestError(400, 'UNEXPECTED_BODY', '该请求不允许携带请求体。');
  }
  const length = parseContentLength(req);
  if (length !== null && length > 0) {
    throw new RequestError(400, 'UNEXPECTED_BODY', '该请求不允许携带请求体。');
  }
}

export async function readBoundedBody(req, maxBytes = HTTP_MAX_BODY_BYTES, timeoutMs = HTTP_READ_TIMEOUT_MS) {
  checkContentLength(req, maxBytes);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => fail(408, 'REQUEST_TIMEOUT', '读取请求超时。'), timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onError);
    }
    function fail(status, code, message) {
      cleanup();
      reject(new RequestError(status, code, message));
    }
    function onError() {
      fail(400, 'REQUEST_ABORTED', '请求读取中断。');
    }
    function onData(chunk) {
      size += chunk.length;
      if (size > maxBytes) return fail(413, 'PAYLOAD_TOO_LARGE', '请求体超过大小限制。');
      chunks.push(chunk);
    }
    function onEnd() {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    }
    req.once('error', onError);
    req.once('aborted', onError);
    req.once('end', onEnd);
    req.on('data', onData);
  });
}
