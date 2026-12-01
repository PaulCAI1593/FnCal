#!/usr/bin/env node
/**
 * 0.9.18 N6（口径 `product/0.9.18-批次口径.md` N6 节）：
 * `POST /api/v1/attachments/migrate` —— 按当前用户把附件整体搬到「附件存放位置」。
 * `GET  /api/v1/attachments/migrate` —— 迁移状态（running / migrated / doneAt）。
 *
 * 六条最小可用验收里能自动验的五条：
 *   ② 迁移中禁止再点、禁止上传（running 状态 → 上传 409 `attachment_migrating`）；
 *   ③ 成功给中文提示含条数与目标位置，附件照常可读；
 *   ④ 失败回滚原位置、不半途丢文件；
 *   ⑤ 应用文件夹 ⇄ NAS 附件库双向可迁；
 *   ⑥（结构前提）NAS 侧按事件 id 分层；旧日期目录 0.9.19 O3 起不读、不迁，只统计条数。
 * ① 按钮可见可点与像素由前端用例和用户真机看，不在本文件。
 *
 * 跑法（cwd 必须是后端的 code 目录）：
 *   node app/test/m918-n6-attachment-migrate.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0918-n6-${process.pid}`);
const LIB = path.join(process.cwd(), 'build-tmp', `tmp-0918-n6-lib-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
for (const dir of [TMP, LIB]) fs.rmSync(dir, { recursive: true, force: true });
for (const dir of [TMP, LIB]) fs.mkdirSync(dir, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');
const { createNasAttachmentStore } = await import('../lib/nas-attachments.mjs');
const nasPaths = createNasAttachmentStore({ store: null, logger: null });
// 0.9.30 A：库布局加了 userId 层，`<根>/<userId>/<日历id>/<事件目录>`（默认取管理员 userId）。
const eventDirOf = (root, userId, calendarId, objectKey) => nasPaths.userEventDirOf(root, userId, calendarId, objectKey);

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, actual, detail = '') => record(name, 'true', String(actual), Boolean(actual), detail);

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function raw(p, { method = 'GET', body = undefined, cookie = '', csrf = '', headers = {} } = {}) {
  const init = { method, redirect: 'manual', headers: { ...headers } };
  if (cookie) init.headers.cookie = cookie;
  if (csrf) init.headers['x-csrf-token'] = csrf;
  if (body !== undefined) init.body = body;
  const res = await fetch(`${BASE}${p}`, init);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, text, body: parsed, buf, headers: res.headers };
}

async function login() {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin-pass-123' }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
  return { body, cookie, csrf: body.csrf || '' };
}

function ics(uid) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, 'SUMMARY:N6 迁移',
    'DTSTART:20270101T010000Z', 'DTEND:20270101T020000Z',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function writeObject(userId, uid, content, calendarId = 'default') {
  const dir = path.join(TMP, 'calendars', userId, calendarId, 'objects');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${uid}.ics`), content);
}

function listFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => !name.startsWith('.') && name !== 'meta.json');
  } catch {
    return [];
  }
}

const TXT_A = Buffer.from('n6 migration alpha\n', 'utf8');
const TXT_B = Buffer.from('n6 migration beta\n', 'utf8');
const UID = 'd918-n6-main';
const UID_LEGACY = 'd918-n6-legacy';

try {
  const admin = await login();
  const userId = admin.body.uid;
  const settingsFile = path.join(TMP, 'attachment-settings.json');
  const writeSettings = (patch) => {
    fs.writeFileSync(settingsFile, JSON.stringify({
      version: 1,
      attachmentStorage: 'app',
      attachmentRoot: '',
      attachmentEventLimitMB: 5,
      attachmentFileLimitEnabled: true,
      attachmentFileLimitMB: 1,
      ...patch,
    }, null, 2));
  };
  const putStorage = (storage, root) => raw('/api/v1/instance/attachment-settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ attachmentStorage: storage, attachmentRoot: root }),
    headers: { 'content-type': 'application/json' },
  });
  const upload = (calendarId, uid, name, data, mime) => raw(`/api/v1/calendars/${calendarId}/events/${encodeURIComponent(uid)}/attachments`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: data,
    headers: { 'content-type': mime, 'x-fncal-filename': encodeURIComponent(name) },
  });
  const list = (calendarId, uid) => raw(`/api/v1/calendars/${calendarId}/events/${encodeURIComponent(uid)}/attachments`, {
    cookie: admin.cookie,
  });
  const migrate = () => raw('/api/v1/attachments/migrate', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  });
  const migrateStatus = () => raw('/api/v1/attachments/migrate', { cookie: admin.cookie });
  const stateFile = path.join(TMP, 'calendars', userId, '.data', 'attachment-migration.json');

  writeSettings({ attachmentStorage: 'app', attachmentRoot: '' });
  writeObject(userId, UID, ics(UID));

  const upA = await upload('default', UID, 'a.txt', TXT_A, 'text/plain');
  eq('S1 应用内上传 1 201', 201, upA.status, upA.text.slice(0, 120));
  const upB = await upload('default', UID, 'b.txt', TXT_B, 'text/plain');
  eq('S1 应用内上传 2 201', 201, upB.status, upB.text.slice(0, 120));
  const appList1 = await list('default', UID);
  eq('S1 应用内 2 条', 2, appList1.body && Array.isArray(appList1.body.items) ? appList1.body.items.length : -1);

  // S2 应用文件夹 → NAS 附件库
  const put2 = await putStorage('library', LIB);
  eq('S2 切到 NAS 200', 200, put2.status, put2.text.slice(0, 120));
  const m2 = await migrate();
  eq('S2 迁移 200', 200, m2.status, m2.text.slice(0, 200));
  eq('S2 迁移条数', 2, m2.body && m2.body.migrated);
  eq('S2 目标', 'library', m2.body && m2.body.target);
  const msg2 = String((m2.body && m2.body.message) || '');
  ok('S2 中文提示含条数', /已迁移 2 个附件/.test(msg2), msg2);
  ok('S2 中文提示含目标位置', /NAS 文件夹/.test(msg2), msg2);

  const libDir = eventDirOf(LIB, userId, 'default', UID);
  ok('S2 NAS 目录按事件 id 分层', fs.existsSync(libDir), libDir);
  eq('S2 NAS 目录 2 个文件', 2, listFiles(libDir).length, listFiles(libDir).join(','));
  ok('S2 未再建旧日期目录', !fs.existsSync(path.join(LIB, '2026-12-06')), path.join(LIB, '2026-12-06'));
  const libList2 = await list('default', UID);
  eq('S2 NAS 列表 200', 200, libList2.status);
  eq('S2 NAS 列表 2 条', 2, libList2.body && Array.isArray(libList2.body.items) ? libList2.body.items.length : -1);
  eq('S2 列表 storage', 'library', libList2.body && libList2.body.storage);
  const firstId = libList2.body && libList2.body.items ? libList2.body.items[0].id : '';
  const read2 = await raw(`/api/v1/attachments/${firstId}/raw`, { cookie: admin.cookie });
  eq('S3 迁移后可读 200', 200, read2.status);
  ok('S3 迁移后可读字节对得上', [TXT_A.length, TXT_B.length].includes(read2.buf.length), String(read2.buf.length));

  const st3 = await migrateStatus();
  eq('S3 状态 200', 200, st3.status);
  eq('S3 状态 running=false', false, st3.body && st3.body.status ? st3.body.status.running : null);
  eq('S3 状态 migrated=2', 2, st3.body && st3.body.status ? st3.body.status.migrated : -1);
  ok('S3 状态有完成时间', Boolean(st3.body && st3.body.status && st3.body.status.doneAt));

  // S4 NAS 附件库 → 应用文件夹（双向）
  const put4 = await putStorage('app', LIB);
  eq('S4 切回应用文件夹 200', 200, put4.status);
  const m4 = await migrate();
  eq('S4 反向迁移 200', 200, m4.status, m4.text.slice(0, 200));
  eq('S4 反向迁移条数', 2, m4.body && m4.body.migrated);
  eq('S4 目标 app', 'app', m4.body && m4.body.target);
  const appList4 = await list('default', UID);
  eq('S4 应用内回流 2 条', 2, appList4.body && Array.isArray(appList4.body.items) ? appList4.body.items.length : -1);
  eq('S4 NAS 目录已清空', 0, listFiles(libDir).length, listFiles(libDir).join(','));

  // S5 旧日期目录（0.9.19 O3 起不再兼容）：不列出、不迁移、不清空；只给只读统计。
  const legacyDir = path.join(LIB, '2026-12-06', 'default');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'old.txt'), TXT_A);
  fs.writeFileSync(path.join(legacyDir, 'meta.json'), `${JSON.stringify({
    version: 1,
    relDir: '2026-12-06/default',
    calendarId: 'default',
    calendarName: '默认',
    entries: {
      [UID_LEGACY]: [{
        id: `lib_${'a'.repeat(16)}`, kind: 'library', name: 'old.txt', file: 'old.txt',
        mime: 'text/plain', bytes: TXT_A.length, sha256: '', createdAt: new Date().toISOString(),
      }],
    },
  }, null, 2)}\n`);
  writeObject(userId, UID_LEGACY, ics(UID_LEGACY));
  const put5 = await putStorage('library', LIB);
  eq('S5 再切 NAS 200', 200, put5.status);
  const libList5 = await list('default', UID_LEGACY);
  eq('S5 旧目录不再列出 200', 200, libList5.status);
  eq('S5 旧目录看到 0 条', 0, libList5.body && Array.isArray(libList5.body.items) ? libList5.body.items.length : -1);
  const read5 = await raw(`/api/v1/attachments/lib_${'a'.repeat(16)}/raw`, { cookie: admin.cookie });
  ok('S5 旧附件 id 不可读', read5.status !== 200, String(read5.status));
  const st5 = await migrateStatus();
  eq('S5 状态 200', 200, st5.status);
  eq('S5 旧布局目录统计 dirs=1', 1, st5.body && st5.body.status && st5.body.status.legacy ? st5.body.status.legacy.dirs : -1);
  eq('S5 旧布局文件统计 files=1', 1, st5.body && st5.body.status && st5.body.status.legacy ? st5.body.status.legacy.files : -1);
  const put5b = await putStorage('app', LIB);
  eq('S5 切回应用文件夹 200', 200, put5b.status);
  const m5 = await migrate();
  eq('S5 旧目录不参与迁移 200', 200, m5.status, m5.text.slice(0, 200));
  eq('S5 迁移条数 0', 0, m5.body && m5.body.migrated);
  ok('S5 提示没有需要迁移的附件', /没有需要迁移的附件/.test(String((m5.body && m5.body.message) || '')), String((m5.body && m5.body.message) || ''));
  ok('S5 旧目录文件仍在、未被清空', fs.existsSync(path.join(legacyDir, 'old.txt')), legacyDir);
  eq('S5 旧目录附件仍在（1 个）', 1, listFiles(legacyDir).length, listFiles(legacyDir).join(','));

  // S6 迁移中禁止上传（写 running 状态）
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({
    running: true, startedAt: new Date().toISOString(), target: 'library', migrated: 0,
  }, null, 2));
  const st6 = await migrateStatus();
  eq('S6 状态 running=true', true, st6.body && st6.body.status ? st6.body.status.running : null);
  const up6 = await upload('default', UID, 'during.txt', TXT_A, 'text/plain');
  eq('S6 迁移中上传 409', 409, up6.status, up6.text.slice(0, 160));
  eq('S6 错误码', 'attachment_migrating', up6.body && up6.body.code);
  const m6 = await migrate();
  eq('S6 迁移中再点 409', 409, m6.status, m6.text.slice(0, 160));
  fs.rmSync(stateFile, { force: true });
  const up6b = await upload('default', UID, 'after.txt', TXT_A, 'text/plain');
  eq('S6 清标记后可上传 201', 201, up6b.status, up6b.text.slice(0, 160));
  await raw(`/api/v1/attachments/${up6b.body && up6b.body.item ? up6b.body.item.id : ''}`, {
    method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
  });

  // S7 失败回滚：目标复制阶段读不到源文件 → 已复制项删掉，源不动
  const up7 = await upload('default', UID, 'c.txt', TXT_B, 'text/plain');
  eq('S7 第三条上传 201', 201, up7.status);
  const appAttachDir = path.join(TMP, 'calendars', userId, 'default', 'attachments');
  const dirs7 = fs.readdirSync(appAttachDir);
  let broken = false;
  for (const dirName of dirs7) {
    const dir = path.join(appAttachDir, dirName);
    for (const name of listFiles(dir)) {
      if (name.endsWith('c.txt')) {
        fs.rmSync(path.join(dir, name), { force: true });
        broken = true;
      }
    }
  }
  ok('S7 已删掉一个源文件（构造失败）', broken);
  const put7 = await putStorage('library', LIB);
  eq('S7 切到 NAS 200', 200, put7.status);
  const m7 = await migrate();
  eq('S7 迁移失败 500', 500, m7.status, m7.text.slice(0, 200));
  eq('S7 错误码', 'attachment_migration_failed', m7.body && m7.body.code);
  ok('S7 中文提示含回滚', /迁移失败，已回滚到原位置/.test(String((m7.body && m7.body.message) || '')), String((m7.body && m7.body.message) || ''));
  const libDir7 = eventDirOf(LIB, userId, 'default', UID);
  eq('S7 目标已回滚清空', 0, listFiles(libDir7).length, listFiles(libDir7).join(','));
  await putStorage('app', LIB);
  const appList7 = await list('default', UID);
  eq('S7 源仍在应用内 3 条（第三条文件由本用例删掉）', 3, appList7.body && Array.isArray(appList7.body.items) ? appList7.body.items.length : -1);
  const st7 = await migrateStatus();
  eq('S7 状态 running=false', false, st7.body && st7.body.status ? st7.body.status.running : null);

  // S8 删源前校验（0.9.18 N6 复核项）：目标写入不完整时，源必须保留。
  // 直接驱动迁移模块，用桩 nasStore 在写完目标后截断文件，模拟写盘不完整/磁盘写满。
  const { createAttachmentMigrator } = await import('../lib/attachment-migration.mjs');
  const VUSER = 'u-n6-verify';
  const VROOT = path.join(process.cwd(), 'build-tmp', `tmp-0918-n6-verify-${process.pid}`);
  fs.rmSync(VROOT, { recursive: true, force: true });
  fs.mkdirSync(VROOT, { recursive: true });
  const vUserDir = path.join(TMP, 'calendars', VUSER);
  const VKEY = 'd918-n6-verify';
  const VDIR = path.join(vUserDir, 'default', 'attachments', VKEY.replace(/::/g, '-'));
  fs.mkdirSync(VDIR, { recursive: true });
  const vid = 'verify0000000001';
  const vSource = path.join(VDIR, `${vid}_verify.txt`);
  fs.writeFileSync(vSource, TXT_B);
  fs.writeFileSync(path.join(VDIR, 'meta.json'), `${JSON.stringify({
    version: 1,
    objectKey: VKEY,
    items: [{
      id: vid, kind: 'app', name: 'verify.txt', mime: 'text/plain',
      bytes: TXT_B.length, sha256: '', createdAt: new Date().toISOString(),
    }],
  }, null, 2)}\n`);

  const realNasForVerify = createNasAttachmentStore({ store: null, logger: null });
  const verifyEvents = [];
  const truncatingNas = {
    ...realNasForVerify,
    async addAttachment(args) {
      const added = await realNasForVerify.addAttachment(args);
      const dir = realNasForVerify.userEventDirOf(args.root, args.userId, args.calendarId, args.objectKey);
      const file = fs.readdirSync(dir).find((name) => !name.startsWith('.') && name !== 'meta.json');
      // 截断到一半，模拟 NAS 写盘不完整。
      fs.truncateSync(path.join(dir, file), Math.floor(TXT_B.length / 2));
      return added;
    },
  };
  const deletedApp = [];
  const verifyMigrator = createAttachmentMigrator({
    store: {
      userPaths: () => ({ userDir: vUserDir }),
      calendarPaths: (uid, cid) => ({
        calendarDir: path.join(TMP, 'calendars', uid, cid),
        metaPath: path.join(TMP, 'calendars', uid, cid, 'meta.json'),
      }),
      listCalendars: async () => ['default'],
    },
    appStore: {
      addAttachment: async () => ({ id: 'app_unused' }),
      locate: async () => null,
      removeAttachment: async ({ attachmentId }) => {
        deletedApp.push(attachmentId);
        return { id: attachmentId };
      },
    },
    nasStore: truncatingNas,
    settingsOf: () => ({ attachmentStorage: 'library', attachmentRoot: VROOT }),
    logger: { event: (name, detail) => verifyEvents.push({ name, detail }) },
  });
  const m8 = await verifyMigrator.run({ userId: VUSER, roots: [VROOT] });
  eq('S8 迁移不整体失败、能搬的搬完', 0, m8.migrated);
  eq('S8 校验不一致计入 skipped', 1, m8.skipped);
  eq('S8 计入 skippedTruncated', 1, m8.skippedTruncated);
  eq('S8 skippedUnverified=0', 0, m8.skippedUnverified);
  ok('S8 中文提示含目标副本不完整与原文件已保留',
    /1 条目标副本不完整，已删除副本，原文件已保留/.test(String(m8.message || '')), String(m8.message || ''));
  ok('S8 源文件仍在、字节未变',
    fs.existsSync(vSource) && fs.statSync(vSource).size === TXT_B.length,
    fs.existsSync(vSource) ? String(fs.statSync(vSource).size) : 'missing');
  const vTargetDir = realNasForVerify.userEventDirOf(VROOT, VUSER, 'default', VKEY);
  eq('S8 目标侧截断副本已删除', 0, fs.readdirSync(vTargetDir)
    .filter((name) => !name.startsWith('.') && name !== 'meta.json').length,
  fs.readdirSync(vTargetDir).join(','));
  eq('S8 没有删源调用', 0, deletedApp.length);
  const vState = JSON.parse(fs.readFileSync(path.join(vUserDir, '.data', 'attachment-migration.json'), 'utf8'));
  eq('S8 状态带 skipped=1', 1, vState.skipped);
  eq('S8 状态带 skippedTruncated=1', 1, vState.skippedTruncated);
  eq('S8 状态带 skippedUnverified=0', 0, vState.skippedUnverified);
  ok('S8 状态 message 含中文提示', /原文件已保留/.test(String(vState.message || '')), String(vState.message || ''));
  const vStatus = await verifyMigrator.status(VUSER);
  eq('S8 status 暴露 skipped', 1, vStatus.skipped);
  eq('S8 status 暴露 skippedTruncated', 1, vStatus.skippedTruncated);
  ok('S8 status 暴露 message', /目标副本不完整/.test(String(vStatus.message || '')), String(vStatus.message || ''));
  ok('S8 记录校验失败事件',
    verifyEvents.some((entry) => entry.name === 'attachment-migration-verify-failed' && entry.detail.kind === 'truncated'),
    verifyEvents.map((entry) => `${entry.name}:${entry.detail && entry.detail.kind}`).join(','));
  fs.rmSync(VROOT, { recursive: true, force: true });

  // S8b 无法校验（stat/读取失败）：两边都保留，只记未搬迁。
  const VUSER2 = 'u-n6-verify2';
  const VROOT2 = path.join(process.cwd(), 'build-tmp', `tmp-0918-n6-verify2-${process.pid}`);
  fs.rmSync(VROOT2, { recursive: true, force: true });
  fs.mkdirSync(VROOT2, { recursive: true });
  const v2UserDir = path.join(TMP, 'calendars', VUSER2);
  const V2KEY = 'd918-n6-verify2';
  const V2DIR = path.join(v2UserDir, 'default', 'attachments', V2KEY.replace(/::/g, '-'));
  fs.mkdirSync(V2DIR, { recursive: true });
  const v2id = 'verify0000000002';
  const v2Source = path.join(V2DIR, `${v2id}_verify2.txt`);
  fs.writeFileSync(v2Source, TXT_B);
  fs.writeFileSync(path.join(V2DIR, 'meta.json'), `${JSON.stringify({
    version: 1,
    objectKey: V2KEY,
    items: [{
      id: v2id, kind: 'app', name: 'verify2.txt', mime: 'text/plain',
      bytes: TXT_B.length, sha256: '', createdAt: new Date().toISOString(),
    }],
  }, null, 2)}\n`);
  const unverifiableNas = {
    ...realNasForVerify,
    async locate() { throw new Error('stat 失败（桩）'); },
  };
  const verifyEvents2 = [];
  const deletableApp2 = [];
  const verifyMigrator2 = createAttachmentMigrator({
    store: {
      userPaths: () => ({ userDir: v2UserDir }),
      calendarPaths: (uid, cid) => ({
        calendarDir: path.join(TMP, 'calendars', uid, cid),
        metaPath: path.join(TMP, 'calendars', uid, cid, 'meta.json'),
      }),
      listCalendars: async () => ['default'],
    },
    appStore: {
      addAttachment: async () => ({ id: 'app_unused' }),
      locate: async () => null,
      removeAttachment: async ({ attachmentId }) => {
        deletableApp2.push(attachmentId);
        return { id: attachmentId };
      },
    },
    nasStore: unverifiableNas,
    settingsOf: () => ({ attachmentStorage: 'library', attachmentRoot: VROOT2 }),
    logger: { event: (name, detail) => verifyEvents2.push({ name, detail }) },
  });
  const m8b = await verifyMigrator2.run({ userId: VUSER2, roots: [VROOT2] });
  eq('S8b 无法校验时不搬也不报错', 0, m8b.migrated);
  eq('S8b 计入 skippedUnverified', 1, m8b.skippedUnverified);
  eq('S8b skippedTruncated=0', 0, m8b.skippedTruncated);
  ok('S8b 中文提示含无法校验', /1 条未搬迁（无法校验），原文件已保留/.test(String(m8b.message || '')), String(m8b.message || ''));
  ok('S8b 源文件仍在', fs.existsSync(v2Source) && fs.statSync(v2Source).size === TXT_B.length);
  const v2TargetDir = realNasForVerify.userEventDirOf(VROOT2, VUSER2, 'default', V2KEY);
  eq('S8b 目标副本保留（无法判定，不删）', 1, fs.readdirSync(v2TargetDir)
    .filter((name) => !name.startsWith('.') && name !== 'meta.json').length,
  fs.readdirSync(v2TargetDir).join(','));
  eq('S8b 没有清理调用', 0, deletableApp2.length);
  const v2State = JSON.parse(fs.readFileSync(path.join(v2UserDir, '.data', 'attachment-migration.json'), 'utf8'));
  eq('S8b 状态带 skippedUnverified=1', 1, v2State.skippedUnverified);
  ok('S8b 状态 message 含无法校验', /无法校验/.test(String(v2State.message || '')), String(v2State.message || ''));
  const v2Status = await verifyMigrator2.status(VUSER2);
  eq('S8b status 暴露 skippedUnverified', 1, v2Status.skippedUnverified);
  fs.rmSync(VROOT2, { recursive: true, force: true });

  console.log('');
  console.log(`SUMMARY checks=${results.length} failed=${failures}`);
  await new Promise((resolve) => server.close(resolve));
  for (const dir of [TMP, LIB]) fs.rmSync(dir, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
} catch (err) {
  console.error(err && err.stack ? err.stack : err);
  for (const dir of [TMP, LIB]) fs.rmSync(dir, { recursive: true, force: true });
  process.exit(1);
}
