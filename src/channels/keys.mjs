import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { resolveHomeLayout } from '../shared/home.mjs';

export const KEY_NAMES = Object.freeze(['zhizhou', 'codex', 'backup']);
export const KEY_BYTES = 32;

function keyError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

export function validateKeyHex(raw) {
  if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
  const hex = typeof raw === 'string' ? raw.trimEnd() : '';
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw keyError('ERR_INVALID_KEY', '密钥必须是 64 位十六进制字符串。');
  }
  return Buffer.from(hex, 'hex');
}

const windows = process.platform === 'win32';
const run = promisify(execFile);
const unsafe = cause => keyError('ERR_UNSAFE_ACL', '信箱路径或访问权限不安全。', cause);

async function currentSid(system32) {
  const { stdout } = await run(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true });
  const match = /,"(S-1-\d+(?:-\d+)+)"\s*$/.exec(stdout);
  if (!match) throw unsafe();
  return match[1];
}

// Pass only paths and flags as data. No key material or user input goes into the script.
const windowsAclScript = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.SecurityIdentifier]::new($env:DRAGON_ACL_SID)
$full = [System.Security.AccessControl.FileSystemRights]::FullControl
$flags = [System.Security.AccessControl.ControlFlags]
foreach ($item in (ConvertFrom-Json -InputObject $env:DRAGON_ACL_ITEMS)) {
  $path = $item.path
  $attributes = [IO.File]::GetAttributes($path)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or
      [bool]($attributes -band [IO.FileAttributes]::Directory) -ne $item.directory) { throw 'Invalid path' }
  if ($item.pathOnly) { continue }

  $inherit = [System.Security.AccessControl.InheritanceFlags]::None
  $aceFlags = [System.Security.AccessControl.AceFlags]::None
  if ($item.directory) {
    $inherit = [System.Security.AccessControl.InheritanceFlags]'ObjectInherit, ContainerInherit'
    $aceFlags = [System.Security.AccessControl.AceFlags]'ObjectInherit, ContainerInherit'
  }
  if ($item.created) {
    # Start with an empty descriptor so that no explicit or inherited grants survive.
    $acl = if ($item.directory) { [System.Security.AccessControl.DirectorySecurity]::new() }
           else { [System.Security.AccessControl.FileSecurity]::new() }
    $owner = (Get-Acl -LiteralPath $path).GetOwner([System.Security.Principal.SecurityIdentifier])
    if (!$sid.Equals($owner)) { $acl.SetOwner($sid) }
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
      $sid, $full, $inherit, [System.Security.AccessControl.PropagationFlags]::None, 'Allow'))
    if ($item.directory) { [IO.Directory]::SetAccessControl($path, $acl) }
    else { [IO.File]::SetAccessControl($path, $acl) }
  }

  $acl = if ($item.directory) { [IO.Directory]::GetAccessControl($path) }
         else { [IO.File]::GetAccessControl($path) }
  $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  $dacl = $raw.DiscretionaryAcl
  if (!$sid.Equals($raw.Owner) -or !($raw.ControlFlags -band $flags::DiscretionaryAclPresent) -or
      !($raw.ControlFlags -band $flags::DiscretionaryAclProtected) -or $null -eq $dacl -or
      $dacl.Count -ne 1) { throw 'Invalid owner or DACL' }
  $ace = $dacl[0]
  if ($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback -or
      $ace.AceType -ne [System.Security.AccessControl.AceType]::AccessAllowed -or
      !$sid.Equals($ace.SecurityIdentifier) -or $ace.AccessMask -ne [int]$full -or
      $ace.AceFlags -ne $aceFlags) { throw 'Invalid ACE' }
}
`;

// lstat only reports a link at the final component. Check ancestors too, without
// applying the mailbox ACL policy to the user's home or other parent directories.
function withParents(items) {
  const paths = new Map();
  for (const item of items) {
    for (let path = dirname(item.path); !paths.has(path); path = dirname(path)) {
      paths.set(path, { path, directory: true, pathOnly: true });
    }
    paths.set(item.path, item);
  }
  return [...paths.values()];
}

async function checkPaths(items, { allowMissing = false } = {}) {
  const stats = new Map();
  const checked = [];
  for (const item of withParents(items)) {
    const { path, directory, pathOnly } = item;
    let stat;
    try {
      stat = await fs.lstat(path, { bigint: true });
    } catch (error) {
      if (allowMissing && error.code === 'ENOENT') continue;
      if (['EPERM', 'EACCES', 'ELOOP', 'ENOTDIR'].includes(error.code)) throw unsafe(error);
      throw error;
    }
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) {
      throw unsafe();
    }
    if (!windows && !pathOnly && (Number(stat.uid) !== process.getuid() || (stat.mode & 0o077n))) throw unsafe();
    stats.set(path, stat);
    checked.push(item);
  }
  if (!windows) return stats;
  try {
    const system32 = join(process.env.SystemRoot, 'System32');
    const sid = await currentSid(system32);
    await run(join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', windowsAclScript], {
        windowsHide: true,
        env: { ...process.env, DRAGON_ACL_SID: sid, DRAGON_ACL_ITEMS: JSON.stringify(checked) },
      });
  } catch (error) {
    throw unsafe(error);
  }
  return stats;
}

export async function ensureSecureHomeDirectories(layout, { create = false } = {}) {
  const { homeDir, privateDir, runtimeDir, dataDir } = layout;
  const directories = [privateDir, runtimeDir, dataDir].map(path => ({ path, directory: true }));
  const existing = await checkPaths([
    { path: homeDir, directory: true, pathOnly: true }, ...directories,
  ], { allowMissing: create });
  if (!create) return;
  if (!existing.has(homeDir)) await fs.mkdir(homeDir, { recursive: true, mode: 0o700 });
  const missing = directories.filter(({ path }) => !existing.has(path));
  for (const item of missing) {
    try {
      await fs.mkdir(item.path, { mode: 0o700 });
      item.created = true;
    } catch (error) {
      // A concurrent creator's directory must already be secure.
      if (error.code !== 'EEXIST') throw error;
    }
  }
  if (missing.length) await checkPaths(missing);
}

export async function ensureSecureDataDirectory(dataDir) {
  const stats = await checkPaths([{ path: dataDir, directory: true }], { allowMissing: true });
  if (!stats.has(dataDir)) throw keyError('DATA_DIR_MISSING', '信箱数据目录不存在。');
}

export async function acquirePrivateDirLock(privateDir) {
  const path = await fs.realpath(privateDir);
  const canonicalDir = windows ? path.toLowerCase() : path;
  const hash = createHash('sha256').update(canonicalDir).digest('hex').slice(0, 32);
  const pipeName = String.raw`\\.\pipe\DragonMailbox-keys-${hash}`;
  const server = createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(pipeName, resolve);
    });
  } catch (cause) {
    if (!['EADDRINUSE', 'EACCES'].includes(cause.code)) throw cause;
    throw keyError('EDATADIRLOCKED', '密钥目录锁不可用。', cause);
  }
  let releasing;
  return {
    pipeName, canonicalDir,
    release() { return releasing ??= server[Symbol.asyncDispose](); },
  };
}

async function readCheckedFile(path, checked) {
  const file = await fs.open(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat({ bigint: true });
    if (stat.dev !== checked.dev || stat.ino !== checked.ino || stat.nlink !== 1n) throw unsafe();
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export async function readSecureRuntimeFile({ runtimeDir, instancePath }) {
  const stats = await checkPaths([
    { path: runtimeDir, directory: true }, { path: instancePath, directory: false },
  ], { allowMissing: true });
  if (!stats.has(runtimeDir) || !stats.has(instancePath)) return null;
  try {
    return await readCheckedFile(instancePath, stats.get(instancePath));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (['EACCES', 'EPERM', 'ELOOP', 'ENOTDIR'].includes(error.code)) throw unsafe(error);
    throw error;
  }
}

/** Return { hex, bytes } with canonical lowercase hex and the decoded 32-byte Buffer. */
export async function readKeyFile(keyPath) {
  const stats = await checkPaths([{ path: keyPath, directory: false }]);
  const bytes = validateKeyHex(await readCheckedFile(keyPath, stats.get(keyPath)));
  return { hex: bytes.toString('hex'), bytes };
}

async function readAllKeys({ privateDir, keyPaths }, { allowMissing = false } = {}) {
  const files = KEY_NAMES.map(name => ({ path: keyPaths[name], directory: false }));
  const stats = await checkPaths([{ path: privateDir, directory: true }, ...files], { allowMissing });
  const keys = {};
  for (const name of KEY_NAMES) {
    const path = keyPaths[name];
    if (!stats.has(path)) continue;
    const bytes = validateKeyHex(await readCheckedFile(path, stats.get(path)));
    if (Object.values(keys).some(key => timingSafeEqual(key, bytes))) {
      throw keyError('ERR_DUPLICATE_KEY', '三把密钥必须互不相同。');
    }
    keys[name] = bytes;
  }
  return keys;
}

async function renameProtectedFile(temp, path) {
  for (let retry = 0; ; retry++) {
    try {
      await fs.rename(temp, path);
      return;
    } catch (error) {
      if (retry >= 4 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      await delay(20 * 2 ** retry);
    }
  }
}

// Only make the final name visible after both the contents and the ACL are ready.
async function publishProtectedFile(path, contents, { replace }) {
  const temp = path + '.' + randomUUID() + (replace ? '.tmp' : '.init.tmp');
  let createdTemp = false;
  try {
    const file = await fs.open(temp, 'wx', 0o600);
    createdTemp = true;
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    await checkPaths([{ path: temp, directory: false, created: true }]);
    if (replace) {
      await renameProtectedFile(temp, path);
      createdTemp = false;
    } else {
      try {
        await fs.link(temp, path);
      } catch (error) {
        if (error.code === 'EEXIST') return false;
        throw error;
      }
    }
    return true;
  } finally {
    if (createdTemp) await fs.unlink(temp);
  }
}

export async function writeSecureRuntimeFile({ instancePath }, contents) {
  await publishProtectedFile(instancePath, contents, { replace: true });
}

async function cleanupInitTemps(privateDir) {
  const initTemp = /^(zhizhou|codex|backup)\.key\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.init\.tmp$/;
  for (const name of await fs.readdir(privateDir)) {
    const match = initTemp.exec(name);
    if (!match) continue;
    const temp = join(privateDir, name);
    const stat = await fs.lstat(temp, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    let key;
    try {
      key = await fs.lstat(join(privateDir, match[1] + '.key'), { bigint: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    // Only remove an unpublished temp or the sole extra link created by fs.link.
    if (!key && stat.nlink === 1n) {
      await fs.unlink(temp);
    } else if (key?.isFile() && !key.isSymbolicLink() && key.dev === stat.dev && key.ino === stat.ino
        && key.nlink === 2n && stat.nlink === 2n) {
      await fs.unlink(temp);
    } else if (stat.nlink !== 1n) {
      throw unsafe();
    }
  }
}

export async function initKeys(layout) {
  await ensureSecureHomeDirectories(layout, { create: true });
  const lock = await acquirePrivateDirLock(layout.privateDir);
  try {
    await cleanupInitTemps(layout.privateDir);
    const current = await readAllKeys(layout, { allowMissing: true });
    const missing = KEY_NAMES.filter(name => !current[name]);
    const created = [];
    for (const name of missing) {
      const path = layout.keyPaths[name];
      const contents = randomBytes(KEY_BYTES).toString('hex') + '\n';
      if (await publishProtectedFile(path, contents, { replace: false })) created.push(name);
      else await readKeyFile(path);
    }
    if (missing.length) await readAllKeys(layout);
    return { created, existing: KEY_NAMES.filter(name => !created.includes(name)) };
  } finally {
    await lock.release();
  }
}

export async function loadKeys(layout) {
  const keys = await readAllKeys(layout);
  function authenticate(authHeader) {
    const match = typeof authHeader === 'string' && /^Bearer ([0-9a-fA-F]{64})$/.exec(authHeader);
    if (!match) return null;
    const bytes = Buffer.from(match[1], 'hex');
    let role = null;
    for (const name of KEY_NAMES) {
      if (timingSafeEqual(keys[name], bytes)) role = name;
    }
    return role ? { role } : null;
  }
  return Object.freeze({
    zhizhou: Buffer.from(keys.zhizhou), codex: Buffer.from(keys.codex), backup: Buffer.from(keys.backup),
    authenticate,
    authenticateAgent(authHeader) {
      const role = authenticate(authHeader)?.role;
      return role === 'backup' ? { forbidden: true } : role ?? null;
    },
  });
}

export async function rotateKeys({ homeDir, targets = ['all'] }) {
  if (!Array.isArray(targets) || !targets.length) throw keyError('ERR_INVALID_TARGET', '请选择轮换目标。');
  const names = targets.length === 1 && targets[0] === 'all' ? KEY_NAMES : [...targets];
  if (new Set(names).size !== names.length || names.some(name => !KEY_NAMES.includes(name))) {
    throw keyError('ERR_INVALID_TARGET', '密钥轮换目标无效或重复。');
  }
  const layout = resolveHomeLayout(homeDir);
  // The lock writes a diagnostic file. Reject redirected paths before taking it.
  await ensureSecureDataDirectory(layout.dataDir);
  const { acquireDirectoryLock } = await import('../core/database.mjs');
  const lock = await acquireDirectoryLock(layout.dataDir, { create: false });
  const rotated = [];
  let privateLock;
  try {
    privateLock = await acquirePrivateDirLock(layout.privateDir);
    const used = Object.values(await readAllKeys(layout));
    for (const name of names) {
      let bytes;
      do {
        bytes = randomBytes(KEY_BYTES);
      } while (used.some(other => timingSafeEqual(bytes, other)));
      await publishProtectedFile(layout.keyPaths[name], bytes.toString('hex') + '\n', { replace: true });
      used.push(bytes);
      rotated.push(name);
    }
    return { rotated, failed: [] };
  } catch (cause) {
    if (cause.code === 'EDATADIRLOCKED') throw cause;
    const failed = names.slice(rotated.length);
    if (cause.code === 'ERR_UNSAFE_ACL') throw Object.assign(cause, { rotated, failed });
    const message = '密钥轮换中止，已完成 ' + (rotated.join(', ') || '无') + '，未完成 ' + failed.join(', ') + '。';
    throw Object.assign(keyError('ERR_KEY_ROTATION', message, cause), { rotated, failed });
  } finally {
    try {
      await privateLock?.release();
    } finally {
      await lock.release();
    }
  }
}
