#!/usr/bin/env node
/**
 * 0.9.16 B12：旧备份名仍进恢复列表、仍与普通备份同池计数（派单 m01933）。
 *
 * 做法：真备份服务 + 临时用户目录，直接摆三个旧/新命名的包，读 listBackups()
 * （恢复下拉的数据源），再按 prune 的筛选条件数一遍普通池。
 *
 * 跑法（cwd 必须是 `code`）：`node app/test/m916-b12-legacy-pool.test.mjs`
 */

import fs from 'node:fs';
import path from 'node:path';

import { createBackupService } from '../lib/backup-service.mjs';
import { isBackupFileName, isSafetyBackupName } from '../lib/backup-archive.mjs';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-b12-pool-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
fs.rmSync(TMP, { recursive: true, force: true });
const userDir = path.join(TMP, 'u1');
const backups = path.join(userDir, 'backups');
fs.mkdirSync(backups, { recursive: true });

const LEGACY_NORMAL = 'FnCal-备份-paul-20260101-010101.tar.gz';
const LEGACY_SAFETY = 'FnCal-安全备份-paul-20260102-020202.tar.gz';
const NEW_MANUAL = 'FnCal-backup-paul-20260103-030303-manual.tar.gz';
const NEW_SAFETY = 'FnCal-backup-paul-20260104-040404-safety.tar.gz.enc';
for (const name of [LEGACY_NORMAL, LEGACY_SAFETY, NEW_MANUAL, NEW_SAFETY]) {
  fs.writeFileSync(path.join(backups, name), 'x');
}

let checks = 0;
let failed = 0;
function ok(label, cond, detail) {
  checks += 1;
  if (!cond) {
    failed += 1;
    console.log(`[FAIL] ${label}${detail === undefined ? '' : ` | ${detail}`}`);
  }
}

const store = { userPaths: () => ({ userDir }) };
const service = createBackupService({ store, version: '0.9.16' });

try {
  const items = await service.listBackups('u1');
  const names = items.map((item) => item.name);
  ok('旧普通名仍在恢复列表', names.includes(LEGACY_NORMAL), JSON.stringify(names));
  ok('旧安全备份仍在恢复列表', names.includes(LEGACY_SAFETY), JSON.stringify(names));
  ok('新普通名在列表', names.includes(NEW_MANUAL), JSON.stringify(names));
  ok('新安全备份在列表', names.includes(NEW_SAFETY), JSON.stringify(names));

  // prune 的普通池条件（backup-service.mjs：isBackupFileName && !isSafetyBackupName）
  const normalPool = items.filter((item) => isBackupFileName(item.name) && !isSafetyBackupName(item.name)).map((i) => i.name);
  ok('旧普通名与普通池同池', normalPool.includes(LEGACY_NORMAL), JSON.stringify(normalPool));
  ok('新普通名与普通池同池', normalPool.includes(NEW_MANUAL), JSON.stringify(normalPool));
  ok('安全备份不进普通池', !normalPool.includes(LEGACY_SAFETY) && !normalPool.includes(NEW_SAFETY), JSON.stringify(normalPool));
  ok('普通池计到 2 个', normalPool.length === 2, String(normalPool.length));
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`SUMMARY checks=${checks} failed=${failed}`);
process.exit(failed ? 1 : 0);
