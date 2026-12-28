import fs from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Hex } from './content.mjs';

export const BRIEFING_FORMAT_VERSION = 1;
export const BRIEFING_MAX_BYTES = 512 * 1024;
export const BRIEFING_FILENAME_RE = /^briefing\.([1-9]\d*)\.(\d+)\.json$/;

const viewNames = [
  'waiting_for_xiaolong', 'waiting_for_others', 'recent_completed', 'recent_receipts', 'reminders',
];
const decoder = new TextDecoder('utf-8', { fatal: true });

export function computeBriefingDigest(payloadWithoutDigest) {
  return sha256Hex(JSON.stringify(payloadWithoutDigest));
}

export function getBriefingsDir(dataDir) {
  return join(dataDir, 'briefings');
}

export function getBriefingFilePath(dataDir, epochGen, commitSeq) {
  if (!Number.isSafeInteger(epochGen) || epochGen < 1 || !Number.isSafeInteger(commitSeq) || commitSeq < 0) {
    throw new RangeError('Invalid briefing version');
  }
  return join(getBriefingsDir(dataDir), `briefing.${epochGen}.${commitSeq}.json`);
}

export function validateEpochMarker(marker) {
  if (!Number.isSafeInteger(marker?.epoch_gen) || marker.epoch_gen < 1
      || typeof marker.activation_id !== 'string' || !marker.activation_id.trim()
      || !['active', 'restoring'].includes(marker.state)) {
    throw Object.assign(new Error('Invalid epoch_gen.json'), { code: 'ERR_EPOCH_MARKER' });
  }
  if (marker.state === 'restoring' && (
    marker.previous_gen !== marker.epoch_gen - 1 || marker.previous_gen < 1
    || typeof marker.backup_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(marker.backup_id)
    || typeof marker.backup_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(marker.backup_sha256)
  )) throw Object.assign(new Error('Invalid restoring marker'), { code: 'ERR_EPOCH_MARKER' });
  return marker;
}

export async function readEpochMarker(dataDir) {
  const bytes = await fs.readFile(join(dataDir, 'epoch_gen.json'));
  return validateEpochMarker(JSON.parse(decoder.decode(bytes)));
}

export function isBriefingPayload(payload, marker) {
  return payload.format_version === BRIEFING_FORMAT_VERSION && payload.epoch_gen === marker.epoch_gen
    && payload.activation_id === marker.activation_id
    && typeof payload.generated_at === 'string' && Number.isFinite(Date.parse(payload.generated_at))
    && viewNames.every(name => Array.isArray(payload.views?.[name]));
}

// The publisher uses the same checks when counting retained copies.
export async function* validBriefings(dataDir, marker) {
  const dir = getBriefingsDir(dataDir);
  const candidates = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const match = entry.isFile() && BRIEFING_FILENAME_RE.exec(entry.name);
    if (!match || Number(match[1]) !== marker.epoch_gen) continue;
    const seq = Number(match[2]);
    if (Number.isSafeInteger(seq)) candidates.push({ seq, filePath: join(dir, entry.name) });
  }
  for (const { seq, filePath } of candidates.sort((a, b) => b.seq - a.seq)) {
    let briefing;
    try {
      const fh = await fs.open(filePath, 'r');
      try {
        const stat = await fh.stat();
        if (!stat.isFile() || stat.size > BRIEFING_MAX_BYTES) continue;
        const bytes = await fh.readFile();
        if (bytes.length > BRIEFING_MAX_BYTES) continue;
        briefing = JSON.parse(decoder.decode(bytes));
      } finally {
        await fh.close();
      }
      const { sha256, ...payload } = briefing;
      if (payload.commit_seq !== seq || !isBriefingPayload(payload, marker)
          || sha256 !== computeBriefingDigest(payload)) continue;
    } catch {
      // A torn, unreadable or concurrently pruned file cannot vouch for any newer state.
      continue;
    }
    yield { briefing, filePath };
  }
}

function unavailable(reason, message) {
  return { status: 'unavailable', reason, message };
}

export async function readLatestBriefing(dataDir) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let marker;
    try {
      marker = await readEpochMarker(dataDir);
    } catch (error) {
      return error.code === 'ENOENT'
        ? unavailable('missing_marker', '缺少恢复代次标记，离线摘要不可用。')
        : unavailable('invalid_marker', '无法验证恢复代次标记，离线摘要不可用。');
    }
    if (marker.state !== 'active') return unavailable('restoring', '数据库正在恢复，离线摘要不可用。');

    let latest;
    try {
      for await (const candidate of validBriefings(dataDir, marker)) {
        latest = candidate;
        break;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') return unavailable('read_failed', '无法读取离线摘要目录。');
    }
    const current = await readEpochMarker(dataDir).catch(() => null);
    if (current?.state !== marker.state || current.epoch_gen !== marker.epoch_gen
        || current.activation_id !== marker.activation_id) continue;
    if (!latest) return unavailable('no_valid_briefing', '当前恢复代次没有有效的离线摘要。');

    const { generated_at, epoch_gen, commit_seq } = latest.briefing;
    const notice = `截至 ${generated_at}，恢复代次 ${epoch_gen}，第 ${commit_seq} 次提交，此后变化未知。`;
    return { status: 'ok', ...latest, notice };
  }
  return unavailable('epoch_changed', '恢复代次持续切换，请稍后重试。');
}
