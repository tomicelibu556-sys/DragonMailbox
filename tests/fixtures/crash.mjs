import { writeSync } from 'node:fs';
import { acquireDirectoryLock, getGenerationDbPath, openExistingDatabase } from '../../src/core/database.mjs';
import { applyInTransaction } from '../../src/core/operations.mjs';
import { restoreGenerationFromBackup } from '../../src/core/recovery.mjs';
import { readEpochMarker } from '../../src/shared/briefing.mjs';

const [dataDir, point, input] = process.argv.slice(2);
function crashHook(stage) {
  if (point !== stage) return;
  writeSync(1, stage);
  process.exit(1);
}

const lock = await acquireDirectoryLock(dataDir);
try {
  if (point === 'before_commit' || point === 'after_commit') {
    const { epoch_gen: epochGen, activation_id } = await readEpochMarker(dataDir);
    using db = openExistingDatabase({
      dbPath: getGenerationDbPath(dataDir, epochGen), expectedEpochGen: epochGen, expectedActivationId: activation_id,
    });
    // Intercept the real transaction boundary here, leaving the production write path unchanged.
    const exec = db.exec.bind(db);
    db.exec = sql => {
      if (sql === 'COMMIT') crashHook('before_commit');
      exec(sql);
      if (sql === 'COMMIT') crashHook('after_commit');
    };
    applyInTransaction(db, { actor: 'xiaolong', channel: 'web' }, JSON.parse(input), { epochGen });
  } else {
    await restoreGenerationFromBackup({ dataDir, backupId: JSON.parse(input), crashHook });
  }
  throw new Error('Crash point was not reached: ' + point);
} finally {
  await lock.release();
}
