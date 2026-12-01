#!/usr/bin/env node
/**
 * 0.9.16 B12：备份文件名新格式（派单 m01933）。
 *
 * 目标名：`FnCal-backup-<用户名>-YYYYMMDD-HHMMSS-manual|auto|safety.tar.gz`（加密再加 `.enc`）。
 * 硬要求：旧名 `FnCal-备份-*`、`FnCal-安全备份-*` 仍判真（恢复下拉、retention 同池计数靠它）。
 *
 * 跑法（cwd 必须是 `code`）：`node app/test/m916-b12-backup-names.test.mjs`
 */

import {
  backupFileName,
  isBackupFileName,
  isSafetyBackupName,
  sanitizeOwnerName,
} from '../lib/backup-archive.mjs';

let checks = 0;
let failed = 0;
function ok(label, cond, detail) {
  checks += 1;
  if (!cond) {
    failed += 1;
    console.log(`[FAIL] ${label}${detail === undefined ? '' : ` | ${detail}`}`);
  }
}
function eq(label, actual, expected) {
  ok(label, actual === expected, `expected=${expected} actual=${actual}`);
}

const at = new Date(2026, 10, 24, 18, 37, 5);

// 1. 三种后缀
eq('manual 名', backupFileName('paul', at, 'manual'), 'FnCal-backup-paul-20261124-183705-manual.tar.gz');
eq('auto 名', backupFileName('paul', at, 'auto'), 'FnCal-backup-paul-20261124-183705-auto.tar.gz');
eq('safety 名', backupFileName('paul', at, 'safety'), 'FnCal-backup-paul-20261124-183705-safety.tar.gz');
eq('缺省 kind=manual', backupFileName('paul', at), 'FnCal-backup-paul-20261124-183705-manual.tar.gz');
eq('未知 kind 回落 manual', backupFileName('paul', at, 'weird'), 'FnCal-backup-paul-20261124-183705-manual.tar.gz');

// 2. 新名判定（含 .enc 与去重序号）
ok('新 manual 判真', isBackupFileName('FnCal-backup-paul-20261124-183705-manual.tar.gz'));
ok('新 auto .enc 判真', isBackupFileName('FnCal-backup-paul-20261124-183705-auto.tar.gz.enc'));
ok('新 safety .enc 判真', isBackupFileName('FnCal-backup-paul-20261124-183705-safety.tar.gz.enc'));
ok('新名带 -2 判真', isBackupFileName('FnCal-backup-paul-20261124-183705-manual-2.tar.gz'));
ok('新名缺 kind 判假', !isBackupFileName('FnCal-backup-paul-20261124-183705.tar.gz'));
ok('新名 kind 拼错判假', !isBackupFileName('FnCal-backup-paul-20261124-183705-manaul.tar.gz'));
ok('新名后缀错判假', !isBackupFileName('FnCal-backup-paul-20261124-183705-manual.zip'));

// 3. 旧名兼容（必须仍判真）
ok('旧普通名判真', isBackupFileName('FnCal-备份-paul-20260101-010101.tar.gz'));
ok('旧普通 .enc 判真', isBackupFileName('FnCal-备份-paul-20260101-010101.tar.gz.enc'));
ok('旧普通 -2 判真', isBackupFileName('FnCal-备份-paul-20260101-010101-2.tar.gz'));
ok('旧安全备份判真', isBackupFileName('FnCal-安全备份-paul-20260101-010101.tar.gz'));
ok('旧安全 .enc 判真', isBackupFileName('FnCal-安全备份-paul-20260101-010101.tar.gz.enc'));
ok('无关文件判假', !isBackupFileName('notes.tar.gz'));

// 4. 安全备份识别
ok('新 safety 归为安全备份', isSafetyBackupName('FnCal-backup-paul-20261124-183705-safety.tar.gz'));
ok('新 safety .enc 归为安全备份', isSafetyBackupName('FnCal-backup-paul-20261124-183705-safety.tar.gz.enc'));
ok('新 manual 不是安全备份', !isSafetyBackupName('FnCal-backup-paul-20261124-183705-manual.tar.gz'));
ok('旧安全名归为安全备份', isSafetyBackupName('FnCal-安全备份-paul-20260101-010101.tar.gz'));
ok('旧普通名不是安全备份', !isSafetyBackupName('FnCal-备份-paul-20260101-010101.tar.gz'));

// 5. 用户名回落：禁止 uuid、禁止字面量 user 冒充用户名（B12-1）
//    取不到账号名时用显式 `unknown` 标记，并另打 `backup_owner_unresolved` 日志。
eq('空名回落 unknown', sanitizeOwnerName(''), 'unknown');
eq('空白名回落 unknown', sanitizeOwnerName('   '), 'unknown');
ok('空名不再回落 user', sanitizeOwnerName('') !== 'user');
ok('空名不含 uuid 形态', !/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(sanitizeOwnerName('')));
eq('非法字符替换', sanitizeOwnerName('a/b:c'), 'a_b_c');

console.log(`SUMMARY checks=${checks} failed=${failed}`);
process.exit(failed ? 1 : 0);
