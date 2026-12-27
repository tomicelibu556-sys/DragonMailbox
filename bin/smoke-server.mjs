#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createSmokeServer, getDefaultDataDir } from '../src/server.mjs';

const host = '127.0.0.1';

function integer(name, value, min, max) {
  const n = Number(value);
  if (!/^[0-9]+$/.test(value) || n < min || n > max) {
    throw new Error(`--${name} 必须是 ${min} 到 ${max} 之间的整数。`);
  }
  return n;
}

function portNumber(value) {
  const n = integer('port', value, 0, 65535);
  if (n !== 0 && n < 1024) {
    throw new Error('--port 必须为 0（临时测试端口）或 1024 到 65535 之间的非特权端口。');
  }
  return n;
}

function readOptions() {
  const { values } = parseArgs({
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      'data-dir': { type: 'string' },
      'epoch-gen': { type: 'string' },
      'simulate-delay-ms': { type: 'string' },
    },
  });
  const env = process.env;
  if ((values.host ?? env.DRAGONMAILBOX_HOST ?? host) !== host) {
    throw new Error(`只允许绑定本机回环地址 ${host}，拒绝其他监听地址。`);
  }
  const dataDir = values['data-dir'] ?? env.DRAGONMAILBOX_DATA_DIR ?? getDefaultDataDir(env);
  if (!dataDir.trim()) throw new Error('数据目录不能为空。');

  const epoch = values['epoch-gen'] ?? env.DRAGONMAILBOX_EPOCH_GEN;
  const delay = values['simulate-delay-ms'] ?? env.DRAGONMAILBOX_SIMULATE_DELAY_MS ?? '0';
  return {
    host,
    port: portNumber(values.port ?? env.DRAGONMAILBOX_PORT ?? '4410'),
    dataDir: resolve(dataDir),
    epochGen: epoch === undefined ? undefined : integer('epoch-gen', epoch, 1, Number.MAX_SAFE_INTEGER),
    simulateDelayMs: integer('simulate-delay-ms', delay, 0, 2_147_483_647),
  };
}

let options;
try {
  options = readOptions();
  const server = createSmokeServer(options);
  const address = await server.start();
  console.log('DragonMailbox 第 1 步验证服务已启动');
  console.log(`访问地址     http://${address.host}:${address.port}/`);
  console.log(`instance_id  ${address.instanceId}`);
  console.log(`epoch_gen    ${address.epochGen}`);
  console.log(`数据目录     ${address.dataDir}`);
  console.log('按 Ctrl+C 安全停止服务。');

  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    try {
      await server.close();
      console.log('DragonMailbox 已停止。');
    } catch (error) {
      console.error('停止服务失败。', error.message);
      process.exitCode = 1;
    }
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} catch (error) {
  if (error.code === 'EADDRINUSE') {
    console.error(`启动失败（EADDRINUSE）。${host}:${options.port} 已被占用，请检查占用进程。服务不会自动换端口。`);
  } else if (error.code === 'EDATADIRLOCKED') {
    console.error(`启动失败（EDATADIRLOCKED）。${error.message}`);
  } else if (error.code?.startsWith('ERR_PARSE_ARGS')) {
    console.error('启动参数有误。可用参数为 --port、--data-dir、--epoch-gen 和 --simulate-delay-ms，均需提供值。');
  } else {
    console.error('启动失败。', error.message);
  }
  process.exitCode = 1;
}
