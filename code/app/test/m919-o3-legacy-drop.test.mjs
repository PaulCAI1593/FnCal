#!/usr/bin/env node
/**
 * 0.9.19 O3（口径 `product/0.9.19-批次口径.md` O3 节；2026-11-25 接手写）：
 * NAS 库旧日期布局 `<root>/<YYYY-MM-DD>/<日历id>/` 从 0.9.19 起不再读取，
 * 只保留只读统计 `legacyStats` 供设置页提示用户自行处理。
 *
 * 断言（红→绿：删兼容前会读到旧布局的 1 条附件）：
 *   O3-1 夹具真的建出了旧日期目录（前置，防「测了个空」）；
 *   O3-2 `listAttachments` 不再从旧日期目录读附件（items 为空）；
 *   O3-3 新布局 `<日历id>/<事件目录>/` 仍能正常读（反向证伪，防「全都不读了」）；
 *   O3-4 `legacyStats` 数出 1 个目录、1 个文件，`meta.json` 不计；
 *   O3-5 `locate` 按旧 id 也找不到（旧 id 不再可读）；
 *   O3-6 `scanDirs` 只返回新布局（layout 全是 'event'）；
 *   O3-7 `legacyStats` 对空 root / 不存在的 root 返回 0、不抛；
 *   O3-8 `usageOf` 只统计新布局字节。
 *
 * 跑法（cwd 必须是后端的 code 目录）：
 *   node app/test/m919-o3-legacy-drop.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0919-o3-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, actual, detail = '') => record(name, 'true', String(actual), Boolean(actual), detail);

const META = 'meta.json';
const LEGACY_DATE = '2026-01-02';
const LEGACY_CAL = 'cal-legacy';
const LEGACY_KEY = 'evt-legacy';
const LEGACY_ID = 'app_0123456789abcdef';
const NEW_CAL = 'cal-new';
const NEW_KEY = 'evt-new';
const NEW_ID = 'lib_fedcba9876543210';

function writeMeta(dir, payload) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, META), JSON.stringify(payload, null, 2), 'utf8');
}

function item(id, name, bytes) {
  return {
    id,
    name,
    file: name,
    mime: name.endsWith('.pdf') ? 'application/pdf' : 'text/plain',
    bytes,
    sha256: 'f'.repeat(64),
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

async function main() {
  const { createNasAttachmentStore } = await import('../lib/nas-attachments.mjs');
  const store = createNasAttachmentStore({ store: null, logger: null });

  // 旧日期布局夹具：<root>/2026-01-02/<日历id>/meta.json + 附件正本
  const legacyDir = path.join(TMP, LEGACY_DATE, LEGACY_CAL);
  writeMeta(legacyDir, {
    version: 1,
    entries: { [LEGACY_KEY]: [item(LEGACY_ID, '旧布局附件.pdf', 12)] },
    relDir: `${LEGACY_DATE}/${LEGACY_CAL}`,
    calendarId: LEGACY_CAL,
    calendarName: '旧日历',
  });
  fs.writeFileSync(path.join(legacyDir, '旧布局附件.pdf'), 'legacy-bytes', 'utf8');

  // 新布局夹具：<root>/<日历id>/<事件目录>/meta.json + 附件正本
  const newDir = store.eventDirOf(TMP, NEW_CAL, NEW_KEY);
  writeMeta(newDir, {
    version: 1,
    entries: { [NEW_KEY]: [item(NEW_ID, '新布局附件.txt', 11)] },
    relDir: path.relative(TMP, newDir).split(path.sep).join('/'),
    calendarId: NEW_CAL,
    calendarName: '新日历',
  });
  fs.writeFileSync(path.join(newDir, '新布局附件.txt'), 'new-bytes', 'utf8');

  ok('O3-1a 旧日期目录夹具已建出（前置）', fs.existsSync(path.join(legacyDir, META)));
  // 判别力：夹具本身是「能被读到的合法旧目录」，O3-2 的 0 才说明是兼容被删、不是夹具空。
  const legacyMeta = await store.readMeta(legacyDir);
  eq('O3-1b 旧目录 meta 里有 1 条附件（判别力前置）', 1,
    (legacyMeta.entries[LEGACY_KEY] || []).length);

  // O3-2 旧布局不再被读
  const legacyList = await store.listAttachments({
    root: TMP, objectKey: LEGACY_KEY, date: LEGACY_DATE, calendarId: LEGACY_CAL,
  });
  eq('O3-2 listAttachments 不再返回旧日期目录里的附件', 0, legacyList.items.length);
  const legacyRelList = await store.listAttachments({
    root: TMP, objectKey: LEGACY_KEY, relDir: `${LEGACY_DATE}/${LEGACY_CAL}`,
  });
  eq('O3-2b 显式传旧 relDir 也读不到', 0, legacyRelList.items.length);

  // O3-3 新布局照常可读（反向证伪）
  const newList = await store.listAttachments({ root: TMP, objectKey: NEW_KEY, calendarId: NEW_CAL });
  eq('O3-3 新布局仍能读到 1 条附件（反向证伪）', 1, newList.items.length,
    newList.items.map((it) => it.id).join(','));
  eq('O3-3b 读到的就是新布局那条 id', NEW_ID, newList.items[0] && newList.items[0].id);

  // O3-4 只读统计
  const stats = await store.legacyStats({ root: TMP });
  eq('O3-4a legacyStats.dirs = 1', 1, stats.dirs);
  eq('O3-4b legacyStats.files = 1（meta.json 不计）', 1, stats.files);

  // O3-5 旧 id 不可读
  const located = await store.locate({ root: TMP, userId: 'admin', attachmentId: LEGACY_ID });
  eq('O3-5 locate 旧日期目录里的 id 返回 null', null, located);

  // O3-6 scanDirs 只认新布局
  const scanned = await store.scanDirs(TMP);
  const layouts = [...new Set(scanned.map((row) => row.layout))];
  eq('O3-6a scanDirs 只扫到 1 个新布局目录', 1, scanned.length);
  ok('O3-6b scanDirs 的 layout 全是 event', layouts.length === 1 && layouts[0] === 'event', layouts.join(','));

  // O3-8 用量只算新布局
  const usage = await store.usageOf({ root: TMP, calendarIds: [NEW_CAL] });
  eq('O3-8a usageOf 只算新布局 1 条', 1, usage.count);
  eq('O3-8b usageOf 字节只算新布局', 11, usage.attachmentBytes);

  // O3-7 空/不存在的 root 不抛
  const empty = await store.legacyStats({ root: '' });
  eq('O3-7a 空 root 返回 0 目录 0 文件', '0/0', `${empty.dirs}/${empty.files}`);
  const missing = await store.legacyStats({ root: path.join(TMP, 'not-exists') });
  eq('O3-7b 不存在的 root 返回 0/0 且不抛', '0/0', `${missing.dirs}/${missing.files}`);
}

try {
  await main();
} catch (err) {
  failures += 1;
  console.log(`[FAIL] 测试异常中断 | ${err && err.stack ? err.stack : err}`);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`SUMMARY checks=${results.length} failed=${failures}`);
process.exit(failures ? 1 : 0);
