import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function getDefaultHomeDir(env = process.env) {
  const base = process.platform === 'win32'
    ? env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    : join(homedir(), '.local', 'share');
  return join(base, 'DragonMailbox');
}

export function resolveHomeLayout(homeDir, env = process.env) {
  if (typeof homeDir === 'string' && !homeDir.trim()) throw new RangeError('Empty homeDir');
  homeDir = resolve(homeDir || env.DRAGONMAILBOX_HOME || getDefaultHomeDir(env));
  const privateDir = join(homeDir, 'private');
  const runtimeDir = join(homeDir, 'runtime');
  return Object.freeze({
    homeDir, dataDir: join(homeDir, 'data'), privateDir, runtimeDir,
    instancePath: join(runtimeDir, 'instance.json'),
    keyPaths: Object.freeze({
      zhizhou: join(privateDir, 'zhizhou.key'),
      codex: join(privateDir, 'codex.key'),
      backup: join(privateDir, 'backup.key'),
    }),
  });
}
