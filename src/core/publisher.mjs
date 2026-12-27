import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BRIEFING_FORMAT_VERSION, BRIEFING_MAX_BYTES, computeBriefingDigest,
  getBriefingFilePath, getBriefingsDir, isBriefingPayload, validBriefings,
} from '../shared/briefing.mjs';

export async function renameWithRetry(from, to, maxRetries = 4) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(from, to);
    } catch (error) {
      if (attempt >= maxRetries || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
      await delay(10 * 2 ** attempt);
    }
  }
}

// Shared by the briefing, backup manifest and epoch marker. Never unlink the live file.
export async function writeAtomic(filePath, contents, maxRetries) {
  const tempPath = filePath + '.' + randomUUID() + '.tmp';
  const fh = await fs.open(tempPath, 'wx', 0o600);
  try {
    try {
      await fh.writeFile(contents);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await renameWithRetry(tempPath, filePath, maxRetries);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

function covers(version, target) {
  return version !== null && (version.epoch_gen > target.epoch_gen
    || (version.epoch_gen === target.epoch_gen && version.commit_seq >= target.commit_seq));
}

export function createBriefingPublisher({
  dataDir, epochGen, activationId, capture, keepCount = 3, maxRenameRetries = 4, onBeforePublish,
}) {
  if (!Number.isSafeInteger(keepCount) || keepCount < 1) throw new RangeError('Invalid keepCount');
  if (!Number.isSafeInteger(maxRenameRetries) || maxRenameRetries < 0) throw new RangeError('Invalid maxRenameRetries');
  const marker = { epoch_gen: epochGen, activation_id: activationId };
  const waiters = new Set();
  let lastPublished = null;
  let requested = null;
  let running = null;
  let force = false;
  let closed = false;
  let failure = null;

  const isLagging = () => failure !== null || (requested !== null && !covers(lastPublished, requested));

  async function prune() {
    let kept = 0;
    for await (const { filePath } of validBriefings(dataDir, marker)) {
      if (++kept > keepCount) await fs.unlink(filePath).catch(() => {});
    }
  }

  async function publish() {
    const payload = { format_version: BRIEFING_FORMAT_VERSION, ...(await capture()) };
    const { epoch_gen, commit_seq } = payload;
    if (!isBriefingPayload(payload, marker) || 'sha256' in payload) throw new Error('Invalid briefing snapshot');
    const filePath = getBriefingFilePath(dataDir, epoch_gen, commit_seq);
    const version = Object.freeze({ epoch_gen, commit_seq });
    if (lastPublished && !covers(version, lastPublished)) throw new Error('Briefing version regressed');

    await fs.mkdir(getBriefingsDir(dataDir), { recursive: true, mode: 0o700 });
    if (!lastPublished || covers(lastPublished, version)) {
      // Check existing valid briefings for this exact activation. If disk is ahead of
      // the live database (e.g. lost uncheckpointed WAL), hard-fail instead of overwriting.
      for await (const { briefing } of validBriefings(dataDir, marker)) {
        if (briefing.commit_seq > commit_seq) {
          const err = new Error(
            `Database commit_seq (${commit_seq}) regressed behind valid briefing (${briefing.commit_seq})`,
          );
          err.code = 'ERR_DB_BEHIND_BRIEFING';
          throw err;
        }
        if (briefing.commit_seq === commit_seq) return version;
        break;
      }
    }
    const contents = JSON.stringify({ ...payload, sha256: computeBriefingDigest(payload) });
    if (Buffer.byteLength(contents) > BRIEFING_MAX_BYTES) throw new Error('Briefing exceeds size limit');
    await onBeforePublish?.(payload);
    await writeAtomic(filePath, contents, maxRenameRetries);
    return version;
  }

  async function drain() {
    do {
      const goal = requested;
      force = false;
      try {
        lastPublished = await publish();
        failure = null;
        for (const check of waiters) check();
        await prune().catch(() => {});
      } catch (cause) {
        failure = cause;
      }
      // Retry only on fresh demand. A failed disk must not cause a busy loop.
      if (!force && (goal === requested || !isLagging())) break;
    } while (true);
    running = null;
    if (failure) {
      for (const check of waiters) check(true);
    }
    return failure;
  }

  function start() {
    return running ??= Promise.resolve().then(drain);
  }

  function request({ epoch_gen, commit_seq }) {
    if (closed || covers(lastPublished, { epoch_gen, commit_seq })) return;
    if (!covers(requested, { epoch_gen, commit_seq })) requested = { epoch_gen, commit_seq };
    start();
  }

  function waitUntil(target, timeoutMs) {
    return new Promise(resolve => {
      let timer;
      function check(expired = false) {
        const synced = covers(lastPublished, target);
        if (!synced && !expired) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve({ synced, lagging: !synced, lastPublished });
      }
      if (covers(lastPublished, target) || timeoutMs <= 0 || (!running && (closed || failure))) {
        return check(true);
      }
      timer = setTimeout(check, timeoutMs, true);
      waiters.add(check);
    });
  }

  async function publishNow() {
    if (closed) throw new Error('Briefing publisher closed');
    force = true;
    const error = await start();
    if (error) throw error;
    return lastPublished;
  }

  async function close() {
    closed = true;
    await running;
    for (const check of waiters) check(true);
  }

  return { request, waitUntil, publishNow, isLagging, getLastPublished: () => lastPublished, close };
}
