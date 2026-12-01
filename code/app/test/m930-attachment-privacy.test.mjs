#!/usr/bin/env node
/**
 * 0.9.30 A：附件隔离（NAS 库按上传者分目录 + 库根不可浏览/绑定 + 跨用户读取失败关闭）。
 *
 * 口径：A 上传的附件，B 在「选择 NAS 文件夹 / 绑定文件夹 / 添加 NAS 文件」里都看不到；
 * NAS 库布局 `<attachmentRoot>/<userId>/<日历id>/<事件目录>/`；库根与 `.fncal` 不进通用浏览。
 *
 * 用例：
 *   1. 库附件落盘在 `<库根>/<上传者 userId>/<日历id>/<事件目录>/`；
 *   2. B 列同一事件附件 → 看不到 A 的条目（事件不存在 404）；
 *   3. B 直接按 id 读 A 的库附件 → 404（失败关闭）；
 *   4. 管理员浏览库根 → 403 folder_not_granted；浏览库内子目录 → 403；
 *   5. 通用浏览不列出库根与 `.fncal`，正常目录仍在；
 *   6. 绑定文件夹解析拒绝库根（folder_not_granted），正常目录可绑定；
 *   7. B 忘记库根也拿不到（根已从有效根剔除）。
 *
 * 跑法（cwd 必须是 `code` 目录）：
 *   node app/test/m930-attachment-privacy.test.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0930-privacy-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
const SDR = path.join(TMP, 'vol');
const LIB = path.join(SDR, 'library');
const NOTES = path.join(SDR, 'notes');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(LIB, { recursive: true });
fs.mkdirSync(NOTES, { recursive: true });
fs.mkdirSync(path.join(SDR, '.fncal'), { recursive: true });

process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';
process.env.TRIM_DATA_ACCESSIBLE_PATHS = SDR;

const { createApp, resolveConfig } = await import('../server.mjs');
const { resolveBoundFolder } = await import('../lib/folder-attachments.mjs');

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, JSON.stringify(expected) === JSON.stringify(actual), detail);
const ok = (name, pass, detail = '') => record(name, true, Boolean(pass), pass === true, detail);

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function raw(p, { method = 'GET', cookie = '', csrf = '', body = null, headers = {} } = {}) {
  const init = { method, redirect: 'manual', headers: { ...headers } };
  if (cookie) init.headers.cookie = cookie;
  if (csrf) init.headers['x-csrf-token'] = csrf;
  if (body !== null) {
    init.headers['content-type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${p}`, init);
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, body: parsed, text };
}

async function login(username, password) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
  return { cookie, csrf: body.csrf || '', body };
}

function icsEvent({ uid, summary = '库附件私有' }) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${summary}`,
    'DTSTART:20261206T010000Z', 'DTEND:20261206T020000Z',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function writeObject(userId, calendarId, uid, content) {
  const dir = path.join(TMP, 'calendars', userId, calendarId, 'objects');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${uid}.ics`), content);
}

const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.from('0000000d49444154789c6360000002000154a24f6b0000000049454e44ae426082', 'hex'),
]);

const UID = 'p930-private-event';

const admin = await login('admin', 'admin-pass-123');
const userIdA = admin.body.uid;
ok('0a 管理员登录', Boolean(admin.csrf && userIdA));

const created = await raw('/api/v1/admin/users', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { username: 'p930-viewer', password: 'user-pass-123', role: 'user' },
});
const userB = created.body && created.body.user;
ok('0b 建普通用户 B', Boolean(userB && userB.id), `status=${created.status}`);
const userBId = userB.id;

const authB = await login('p930-viewer', 'user-pass-123');
ok('0c B 登录', Boolean(authB.csrf));

// 允许根 + 库根
await raw('/api/v1/kv/cal%3Asettings', {
  method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { folderRoots: [SDR] },
});
const store = await raw('/api/v1/instance/attachment-settings', {
  method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
  body: { attachmentStorage: 'library', attachmentRoot: LIB },
});
eq('0d 切到 NAS 库 200', 200, store.status, store.text.slice(0, 120));

writeObject(userIdA, 'default', UID, icsEvent({ uid: UID }));

async function upload(auth) {
  const res = await fetch(`${BASE}/api/v1/calendars/default/events/${encodeURIComponent(UID)}/attachments`, {
    method: 'POST',
    headers: { cookie: auth.cookie, 'x-csrf-token': auth.csrf, 'content-type': 'image/png', 'x-fncal-filename': encodeURIComponent('private.png') },
    body: PNG,
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status: res.status, body, text };
}

const up = await upload(admin);
eq('1a A 上传库附件 201', 201, up.status, up.text.slice(0, 160));
const attId = up.body && up.body.item ? up.body.item.id : '';
ok('1b 拿到附件 id', Boolean(attId));

// 1. 落盘布局按上传者分层
const eventDir = path.join(LIB, userIdA, 'default', UID);
ok('1c 布局 <库根>/<userId>/<日历id>/<事件目录>', fs.existsSync(eventDir), eventDir);
const meta = fs.existsSync(path.join(eventDir, 'meta.json'))
  ? JSON.parse(fs.readFileSync(path.join(eventDir, 'meta.json'), 'utf8'))
  : {};
eq('1d meta.userId 是上传者', userIdA, meta.userId);
eq('1e meta.relDir 带 userId 层', `${userIdA}/default/${UID}`, meta.relDir);

// 2. B 列同一事件附件 → 看不到
const listB = await raw(`/api/v1/calendars/default/events/${encodeURIComponent(UID)}/attachments`, { cookie: authB.cookie });
const itemsB = listB.body && Array.isArray(listB.body.items) ? listB.body.items : [];
eq('2a B 列事件附件看不到 A 的条目', 0, itemsB.length, `status=${listB.status}`);

// 3. B 直接按 id 读 A 的库附件 → 404
const readB = await raw(`/api/v1/attachments/${encodeURIComponent(attId)}`, { cookie: authB.cookie });
eq('3a B 读 A 的库附件 404', 404, readB.status, readB.text.slice(0, 120));
const readA = await raw(`/api/v1/attachments/${encodeURIComponent(attId)}`, { cookie: admin.cookie });
eq('3b A 自己读同一附件 200', 200, readA.status, readA.text.slice(0, 120));
// B 删 / 下载 A 的库附件同样关闭失败：拒绝且不泄漏存在性，A 的条目必须还在。
const delB = await raw(`/api/v1/attachments/${encodeURIComponent(attId)}`, {
  method: 'DELETE', cookie: authB.cookie, csrf: authB.csrf,
});
ok('3c B 删 A 的库附件被拒', delB.status === 403 || delB.status === 404, `status=${delB.status}`);
const listA2 = await raw(`/api/v1/calendars/default/events/${encodeURIComponent(UID)}/attachments`, { cookie: admin.cookie });
ok('3d A 的附件仍在', Boolean(listA2.body && (listA2.body.items || []).some((it) => it.id === attId)),
  JSON.stringify((listA2.body && listA2.body.items) || []));
const dlB = await raw(`/api/v1/attachments/${encodeURIComponent(attId)}/raw`, { cookie: authB.cookie });
ok('3e B 下载 A 的库附件被拒', dlB.status === 403 || dlB.status === 404, `status=${dlB.status}`);
const dlA = await raw(`/api/v1/attachments/${encodeURIComponent(attId)}/raw`, { cookie: admin.cookie });
eq('3f A 自己下载同一附件 200', 200, dlA.status, dlA.text.slice(0, 120));

// 4. 库根不可浏览 / 不可测试（管理员也拒）
const listRoot = await raw(`/api/v1/folders/list?path=${encodeURIComponent(LIB)}`, { cookie: admin.cookie });
eq('4a 浏览库根 403', 403, listRoot.status, listRoot.text.slice(0, 120));
eq('4b 错误码 folder_not_granted', 'folder_not_granted', listRoot.body && listRoot.body.code);
const listInside = await raw(`/api/v1/folders/list?path=${encodeURIComponent(eventDir)}`, { cookie: admin.cookie });
eq('4c 浏览库内子目录 403', 403, listInside.status);
const testLib = await raw('/api/v1/folders/test', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { path: LIB },
});
eq('4d 测试库根 403', 403, testLib.status);

// 5. 通用浏览不列出库根与 .fncal，正常目录仍在
const listTop = await raw(`/api/v1/folders/list?path=${encodeURIComponent(SDR)}`, { cookie: admin.cookie });
eq('5a 浏览上层 200', 200, listTop.status, listTop.text.slice(0, 120));
const names = (listTop.body && Array.isArray(listTop.body.entries) ? listTop.body.entries : []).map((e) => e.name);
eq('5b 不列出库根', false, names.includes('library'), JSON.stringify(names));
eq('5c 不列出 .fncal', false, names.includes('.fncal'), JSON.stringify(names));
eq('5d 正常目录仍在', true, names.includes('notes'), JSON.stringify(names));
const listNotes = await raw(`/api/v1/folders/list?path=${encodeURIComponent(NOTES)}`, { cookie: admin.cookie });
eq('5e notes 可浏览 200', 200, listNotes.status);

// 6. 绑定文件夹拒绝库根，正常目录可绑定
const settings = { attachmentRoot: LIB, folderRoots: [SDR] };
// 绑定字段来自事件 ICS 的 X-FNCAL-FOLDER，第二个参数必须是 ICS 文本（与生产调用一致：
// api/attachments.mjs:665 传 target.content），不能直接传对象。
const boundIcs = (folder) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
  'BEGIN:VEVENT', 'UID:p930-bound',
  `X-FNCAL-FOLDER:${String(folder).replace(/\\/g, '/')}`,
  'DTSTART:20261206T010000Z', 'DTEND:20261206T020000Z',
  'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');
let boundErr = null;
try {
  await resolveBoundFolder(settings, boundIcs(LIB), [SDR], LIB);
} catch (err) {
  boundErr = err;
}
eq('6a 绑定库根报 folder_not_granted', 'folder_not_granted', boundErr && boundErr.code);
const notesBound = await resolveBoundFolder(settings, boundIcs(NOTES), [SDR], LIB).catch(() => null);
ok('6b 正常目录可绑定', Boolean(notesBound && notesBound.folder), notesBound ? notesBound.folder : 'null');

// 7. B 也拿不到库根
const listRootB = await raw(`/api/v1/folders/list?path=${encodeURIComponent(LIB)}`, { cookie: authB.cookie });
eq('7a B 浏览库根被拒', true, listRootB.status === 403 || listRootB.status === 404, `status=${listRootB.status}`);

// 8. 旧布局迁移（方案一）：`<库根>/<日历id>/<事件目录>/` → `<库根>/<userId>/<日历id>/<事件目录>/`
const LEGACY_A = 'p930-legacy-a';
const LEGACY_B = 'p930-legacy-b';
const legacyDir = (name) => path.join(LIB, 'default', name);
const legacyFreeze = (name, calendarId = 'default') => {
  const dir = legacyDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'seed.txt'), 'legacy-bytes');
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
    version: 1,
    relDir: `${calendarId}/${name}`,
    calendarId,
    calendarName: '',
    entries: {},
  }, null, 2)}\n`);
  return dir;
};
const migrate = () => raw('/api/v1/attachments/migrate', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
});

// 8a–8d 失败回滚：让目标父目录位置被一个文件占住（mkdir/rename 必失败），旧目录必须留在原处。
const blockedCal = 'p930-blocked-cal';
fs.writeFileSync(path.join(LIB, userIdA, blockedCal), 'not-a-dir');
const rollbackDir = path.join(LIB, blockedCal, LEGACY_B);
fs.mkdirSync(rollbackDir, { recursive: true });
fs.writeFileSync(path.join(rollbackDir, 'meta.json'), `${JSON.stringify({
  version: 1, relDir: `${blockedCal}/${LEGACY_B}`, calendarId: blockedCal, calendarName: '', entries: {},
}, null, 2)}\n`);
const failed = await migrate();
eq('8a 旧布局迁移失败回 500', 500, failed.status, failed.text.slice(0, 160));
eq('8b 错误码 attachment_migration_failed', 'attachment_migration_failed', failed.body && failed.body.code);
ok('8c 失败后旧目录仍在原位置', fs.existsSync(rollbackDir), rollbackDir);
ok('8d 失败后没有搬成新布局',
  !fs.existsSync(path.join(LIB, userIdA, blockedCal, LEGACY_B)),
  path.join(LIB, userIdA, blockedCal, LEGACY_B));
fs.rmSync(path.join(LIB, blockedCal), { recursive: true, force: true });
fs.rmSync(path.join(LIB, userIdA, blockedCal), { force: true });

// 9a–9e 成功迁移：旧目录搬到管理员 userId 下，meta 补归属，旧布局统计归零。
legacyFreeze(LEGACY_A);
const moved = await migrate();
eq('9a 旧布局迁移 200', 200, moved.status, moved.text.slice(0, 160));
const movedDir = path.join(LIB, userIdA, 'default', LEGACY_A);
ok('9b 旧目录搬到 <库根>/<userId>/<日历id>/<事件目录>', fs.existsSync(movedDir), movedDir);
ok('9c 旧位置已清空', !fs.existsSync(legacyDir(LEGACY_A)), legacyDir(LEGACY_A));
const movedMeta = JSON.parse(fs.readFileSync(path.join(movedDir, 'meta.json'), 'utf8'));
eq('9d meta.userId 是管理员', userIdA, movedMeta.userId);
eq('9e meta.relDir 带 userId 层', `${userIdA}/default/${LEGACY_A}`, movedMeta.relDir);
const legacyAfter = await raw('/api/v1/attachments/migrate', { cookie: admin.cookie });
eq('9f 旧布局统计归零', 0, legacyAfter.body && legacyAfter.body.status
  && legacyAfter.body.status.legacy ? legacyAfter.body.status.legacy.dirs : 0,
JSON.stringify(legacyAfter.body && legacyAfter.body.status && legacyAfter.body.status.legacy));

if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
await new Promise((resolve) => server.close(resolve));
console.log(`\nSUMMARY checks=${results.length} failed=${failures}`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
