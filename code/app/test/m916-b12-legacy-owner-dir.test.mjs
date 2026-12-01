#!/usr/bin/env node
/**
 * 0.9.30 R53（用户 2026-11-26 定「备份也是，用户之间分别隔离」）：
 * NAS 备份目录从 `<根>/FnCal-备份/<用户名>/` 换成 `<根>/FnCal-备份/<userId>/`。
 *   - 新写入只进 `<userId>/` 目录；
 *   - 旧布局 `<用户名>/`（0.9.16–0.9.29）仍可列出 / 下载 / 参与 retention（只读兼容）；
 *   - 不得扫到其他用户的目录。
 *
 * 本文件原为 0.9.16 B12-2 的旧布局断言；R53 换了布局，断言随之换到新布局，
 * 判据（列出 / 下载 / retention / 不扫他人 / 越界压回写入目录）一条不少。
 *
 * 跑法（cwd 必须是 `code`）：`node app/test/m916-b12-legacy-owner-dir.test.mjs`
 *
 * 说明：`app/lib/trim-acl.mjs` 的授权根是模块加载时快照，所以先在进程里设置
 * `TRIM_DATA_ACCESSIBLE_PATHS`，再动态 import `backup-destinations.mjs`。
 */

import fs from 'node:fs';
import path from 'node:path';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-b12-legacy-owner-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
fs.rmSync(TMP, { recursive: true, force: true });

const NAS = path.join(TMP, 'nas');
const BASE = path.join(NAS, 'FnCal-备份');
const UUID = '3f2a1b4c-5d6e-4f70-8192-a3b4c5d6e7f8';
// 0.9.30 R53：新写入进 userId 目录；用户名目录降级为旧布局（只读兼容）。
const WRITE_DIR = path.join(BASE, UUID);
const LEGACY_OWNER_DIR = path.join(BASE, 'admin');
const OTHER_DIR = path.join(BASE, 'mallory');
for (const dir of [WRITE_DIR, LEGACY_OWNER_DIR, OTHER_DIR]) fs.mkdirSync(dir, { recursive: true });

const NEW_NAME = 'FnCal-backup-admin-20261124-190000-manual.tar.gz';
const NEW_SAFETY = 'FnCal-backup-admin-20261124-190500-safety.tar.gz.enc';
const LEGACY_NAME = `FnCal-备份-${UUID}-20261001-010101.tar.gz`;
const LEGACY_ENC = `FnCal-安全备份-${UUID}-20261002-020202.tar.gz.enc`;
const OTHER_NAME = 'FnCal-backup-mallory-20261124-180000-manual.tar.gz';
const write = (dir, name, mtime) => {
  const abs = path.join(dir, name);
  fs.writeFileSync(abs, 'x');
  const at = new Date(mtime);
  fs.utimesSync(abs, at, at);
};
write(WRITE_DIR, NEW_NAME, '2026-11-24T19:00:00Z');
write(WRITE_DIR, NEW_SAFETY, '2026-11-24T19:05:00Z');
write(LEGACY_OWNER_DIR, LEGACY_NAME, '2026-10-01T01:01:01Z');
write(LEGACY_OWNER_DIR, LEGACY_ENC, '2026-10-02T02:02:02Z');
write(OTHER_DIR, OTHER_NAME, '2026-11-24T18:00:00Z');

process.env.TRIM_DATA_ACCESSIBLE_PATHS = NAS;
const { createDestination } = await import('../lib/backup-destinations.mjs');

let checks = 0;
let failed = 0;
function ok(label, cond, detail) {
  checks += 1;
  if (!cond) {
    failed += 1;
    console.log(`[FAIL] ${label}${detail === undefined ? '' : ` | ${detail}`}`);
  }
}

const store = { userPaths: () => ({ userDir: path.join(TMP, 'u') }) };
const dest = createDestination({
  store,
  userId: UUID,
  owner: 'admin',
  destination: { kind: 'nas', root: NAS },
});

try {
  const items = await dest.list();
  const names = items.map((item) => item.name);
  ok('userId 目录的包在列表', names.includes(NEW_NAME), JSON.stringify(names));
  ok('userId 目录的安全备份在列表', names.includes(NEW_SAFETY), JSON.stringify(names));
  ok('旧用户名目录的旧名包仍在列表', names.includes(LEGACY_NAME), JSON.stringify(names));
  ok('旧用户名目录的旧安全备份仍在列表', names.includes(LEGACY_ENC), JSON.stringify(names));
  ok('不扫其他用户目录', !names.includes(OTHER_NAME), JSON.stringify(names));
  ok('列表按时间倒序', names[0] === NEW_SAFETY, JSON.stringify(names.slice(0, 2)));

  const legacyPath = await dest.fetch(LEGACY_NAME);
  ok('旧布局包下载解析到用户名目录', legacyPath === path.join(LEGACY_OWNER_DIR, LEGACY_NAME), legacyPath);
  const newPath = await dest.fetch(NEW_NAME);
  ok('新布局包下载解析到 userId 目录', newPath === path.join(WRITE_DIR, NEW_NAME), newPath);
  ok('旧包文件真实存在', fs.existsSync(legacyPath));

  // retention 同池：普通包 2 个（新 + 旧），安全备份不进普通池。
  const normal = items.filter((item) => !/-safety\.|^FnCal-安全备份-/.test(item.name));
  ok('新旧普通包同池计数 2', normal.length === 2, JSON.stringify(normal.map((i) => i.name)));

  // 新写入必须落在 userId 目录，不能写回用户名目录。
  const src = path.join(TMP, 'src.tar.gz');
  fs.writeFileSync(src, 'payload');
  const put = await dest.put(src, 'FnCal-backup-admin-20261125-090000-manual.tar.gz');
  ok('put 写入 userId 目录', put.path === path.join(WRITE_DIR, path.basename(put.name)), put.path);
  ok('put 未写入用户名目录', !fs.existsSync(path.join(LEGACY_OWNER_DIR, path.basename(put.name))));

  await dest.remove(LEGACY_NAME);
  ok('删除命中旧用户名目录', !fs.existsSync(path.join(LEGACY_OWNER_DIR, LEGACY_NAME)));
  ok('删除不影响 userId 目录', fs.existsSync(path.join(WRITE_DIR, NEW_NAME)));
  const after = (await dest.list()).map((item) => item.name);
  ok('删除后旧包不在列表', !after.includes(LEGACY_NAME), JSON.stringify(after));

  // 越界输入压回写入目录（userId 目录），不得落到用户名目录或更上层。
  const traversal = await dest.fetch(`../admin/x.tar.gz`);
  ok('带路径分隔符的名字压回 userId 目录', traversal === path.join(WRITE_DIR, 'x.tar.gz'), traversal);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`SUMMARY checks=${checks} failed=${failed}`);
process.exit(failed ? 1 : 0);
