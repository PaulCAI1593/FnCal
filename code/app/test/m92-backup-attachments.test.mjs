#!/usr/bin/env node
/**
 * 0.9.12（P10）：勾选「附件」后，备份包必须真的带上附件，恢复后附件要回来。
 *
 * 复现来源：0.9.8 实例的界面验证记录（备份包内只有 manifest/settings/tags/ai-credentials
 * 与两个日历的 meta.json，勾不勾附件体积只差几字节）。
 *
 * 本套件按派单口径走真实 HTTP：
 *   上传 ≥100 KB 附件 → 勾附件备份 → 解包断言附件在包内
 *   → 删除附件 → 恢复 → 断言附件回来。
 * 另核对「勾了日历但没有日程时，包内只有该日历的 meta.json」。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0912-backup-attach-${process.pid}`);
const parent = path.dirname(TMP);
if (!/[\\/]code[\\/]build-tmp$/.test(parent)) {
  throw new Error(`临时目录必须在 code/build-tmp 下：${TMP}`);
}
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

let pass = 0;
let fail = 0;
function record(okFlag, label, detail) {
  if (okFlag) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail === undefined ? '' : ` | ${detail}`}`);
  }
}
function eq(label, expected, actual) {
  record(Object.is(expected, actual), label, `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
}
function ok(label, cond, detail) {
  record(Boolean(cond), label, detail);
}

function icsEvent({ uid, summary = '附件备份' }) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${summary}`,
    'DTSTART:20261207T010000Z', 'DTEND:20261207T020000Z',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

const UID = 's92-backup-attach';
const calendarDir = (userId, calendarId) => path.join(TMP, 'calendars', userId, calendarId);

function writeObject(userId, uid, content, calendarId = 'default') {
  const dir = path.join(calendarDir(userId, calendarId), 'objects');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${uid}.ics`), content);
}

/** 建一个只有 meta.json、没有日程的日历目录。 */
function writeEmptyCalendar(userId, calendarId, name) {
  const dir = calendarDir(userId, calendarId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    id: calendarId, name, type: 'vevent', color: '#4a90d9', order: 5,
  }, null, 2));
}

let app = null;
let server = null;
let BASE = '';

async function bootApp() {
  const { createApp, resolveConfig } = await import('../server.mjs');
  app = await createApp(resolveConfig(process.env));
  server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  BASE = `http://127.0.0.1:${server.address().port}`;
}

async function closeApp() {
  if (!server) return;
  await new Promise((resolve) => server.close(resolve));
  server = null;
  app = null;
}

async function login() {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin-pass-123' }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : [])
    .map((item) => item.split(';')[0]).join('; ');
  return { body, cookie, csrf: body.csrf || '' };
}

async function req(p, { method = 'GET', body, cookie, csrf, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (cookie) init.headers.cookie = cookie;
  if (csrf) init.headers['x-csrf-token'] = csrf;
  if (body !== undefined) init.body = body;
  return fetch(`${BASE}${p}`, init);
}

async function jsonReq(p, options) {
  const res = await req(p, options);
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, body: parsed, headers: res.headers };
}

function upload(calendarId, uid, { name, data, contentType = 'application/octet-stream', cookie, csrf }) {
  return jsonReq(`/api/v1/calendars/${calendarId}/events/${encodeURIComponent(uid)}/attachments`, {
    method: 'POST',
    cookie,
    csrf,
    body: data,
    headers: { 'content-type': contentType, 'x-fncal-filename': encodeURIComponent(name) },
  });
}

const listAttachments = (calendarId, uid, cookie) =>
  jsonReq(`/api/v1/calendars/${calendarId}/events/${encodeURIComponent(uid)}/attachments`, { cookie });

async function waitRun(cookie, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await jsonReq('/api/v1/backup/status', { cookie });
    const status = (st.body && st.body.status) || {};
    if (!status.running && status.lastRunAt) return status;
    await new Promise((r) => setTimeout(r, 120));
  }
  return null;
}

async function runNow(cookie, csrf) {
  const res = await req('/api/v1/backup/run', { method: 'POST', cookie, csrf, body: '{}' });
  return { res, status: await waitRun(cookie) };
}

/** 极简 tar 读取：返回 [{ name, body }]，够本套件断言用。 */
function readTarEntries(buf) {
  const tar = gunzipSync(buf);
  const entries = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const name = prefix ? `${prefix}/${nameRaw}` : nameRaw;
    const size = parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim(), 8) || 0;
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (name) entries.push({ name, body });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

async function downloadLatestBackup(cookie, { preferAttachments = true } = {}) {
  const list = await jsonReq('/api/v1/backup/list', { cookie });
  const items = (list.body && list.body.items) || [];
  const names = items.map((it) => it.name);
  // 0.9.16 B12（派单 m01933）：普通备份新名 `FnCal-backup-…-manual|auto`，旧名兼容。
  const plain = items.filter((it) => /^FnCal-(?:backup-.+-(?:manual|auto)|备份-).*\.tar\.gz$/.test(it.name));
  if (!plain.length) return { items, names, name: null, bytes: null, entries: null };
  const chosen = plain[0];
  const dl = await req(`/api/v1/backup/download?file=${encodeURIComponent(chosen.name)}`, { cookie });
  const bytes = Buffer.from(await dl.arrayBuffer());
  return { items, names, name: chosen.name, bytes, entries: readTarEntries(bytes), status: dl.status };
}

async function main() {
  console.log('m92 附件进备份包（P10）');
  await bootApp();
  const admin = await login();
  const userId = admin.body.uid;
  ok('登录拿到 userId', Boolean(userId));

  writeObject(userId, UID, icsEvent({ uid: UID }));
  writeEmptyCalendar(userId, 'empty-cal', '空日历');

  /* ----------------------------------------------- A1 上传 ≥100 KB 附件 */
  const big = Buffer.from(`附件进备份包 P10\n${'A'.repeat(120 * 1024)}`, 'utf8');
  const up = await upload('default', UID, {
    name: '大附件 120KB.txt', data: big, contentType: 'text/plain',
    cookie: admin.cookie, csrf: admin.csrf,
  });
  eq('A1 上传 status', 201, up.status);
  const item = (up.body && up.body.item) || {};
  ok('A1 上传有 id', Boolean(item.id), item.id);
  eq('A1 上传字节', big.length, item.bytes);
  const expectedSha = createHash('sha256').update(big).digest('hex');
  eq('A1 上传 sha256', expectedSha, item.sha256);

  /* ----------------------------------------------- A2 磁盘布局与 meta 一致 */
  const attachRoot = path.join(calendarDir(userId, 'default'), 'attachments');
  ok('A2 附件根目录存在', fs.existsSync(attachRoot), attachRoot);
  const dirs = fs.existsSync(attachRoot) ? fs.readdirSync(attachRoot) : [];
  eq('A2 只有一个附件目录', 1, dirs.length);
  const objectDir = dirs[0];
  const metaPath = path.join(attachRoot, objectDir, 'meta.json');
  ok('A2 meta.json 存在', fs.existsSync(metaPath), metaPath);
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
  eq('A2 meta.objectKey', UID, meta.objectKey);
  eq('A2 meta 条目数', 1, (meta.items || []).length);
  eq('A2 meta 名字与磁盘名一致', (meta.items || [])[0] && meta.items[0].name, item.name);
  const diskFiles = fs.existsSync(path.join(attachRoot, objectDir))
    ? fs.readdirSync(path.join(attachRoot, objectDir)).filter((n) => n !== 'meta.json')
    : [];
  eq('A2 磁盘附件文件数', 1, diskFiles.length);
  const diskName = diskFiles[0] || '';
  ok('A2 磁盘名是 <id>_<原名>', /^(?:app_)?[0-9a-f]{16}_/.test(diskName) && diskName.endsWith(item.name), diskName);
  console.log(`  布局：${attachRoot}/${objectDir}/${diskFiles.join(',')}`);

  /* ----------------------------------------------- A3 勾附件备份 */
  const put = await jsonReq('/api/v1/backup/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ scope: { settings: true, calendars: true, attachments: true }, retention: 2 }),
  });
  eq('A3 PUT 设置 status', 200, put.status);
  const run1 = await runNow(admin.cookie, admin.csrf);
  ok('A3 立即备份已受理', run1.res.status === 202, `status=${run1.res.status}`);
  ok('A3 备份完成', Boolean(run1.status && run1.status.lastRunAt));

  const snap1 = await downloadLatestBackup(admin.cookie);
  ok('A3 有普通备份包', Boolean(snap1.name), JSON.stringify(snap1.names));
  const manifest1 = snap1.entries && JSON.parse(
    (snap1.entries.find((e) => e.name === 'manifest.json') || {}).body?.toString('utf8') || '{}',
  );
  eq('A3 manifest 附件计数', 1, manifest1 && manifest1.counts && manifest1.counts.attachments);
  const attachEntries = (snap1.entries || []).filter((e) => e.name.startsWith('data/me/attachments/'));
  ok('A3 包内有附件条目', attachEntries.length >= 1,
    (snap1.entries || []).map((e) => e.name).join(', '));
  const payload = attachEntries.find((e) => e.name !== 'data/me/attachments/index.json');
  ok('A3 附件条名字带原文件名', Boolean(payload && payload.name.endsWith(item.name)), payload && payload.name);
  eq('A3 包内附件字节', big.length, payload ? payload.body.length : -1);
  eq('A3 包内附件 sha256', expectedSha, payload ? createHash('sha256').update(payload.body).digest('hex') : '');
  ok('A3 包内有附件索引', (snap1.entries || []).some((e) => e.name === 'data/me/attachments/index.json'),
    (snap1.entries || []).map((e) => e.name).join(', '));

  /* ----------------------------------------------- A4 空日历只有 meta.json */
  const emptyMeta = (snap1.entries || []).filter((e) => e.name.startsWith('data/me/empty-cal/')).map((e) => e.name);
  ok('A4 空日历只有 meta.json', emptyMeta.length === 1 && emptyMeta[0] === 'data/me/empty-cal/meta.json', emptyMeta.join(','));

  /* ----------------------------------------------- A5 删除附件后恢复回来 */
  const del = await req(`/api/v1/attachments/${encodeURIComponent(item.id)}`, {
    method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
  });
  eq('A5 删除附件 status', 200, del.status);
  const afterDel = await listAttachments('default', UID, admin.cookie);
  eq('A5 删除后列表为空', 0, ((afterDel.body && afterDel.body.items) || []).length);

  const restore = await jsonReq(
    `/api/v1/backup/restore?file=${encodeURIComponent(snap1.name)}&mode=merge`,
    { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}' },
  );
  eq('A5 恢复 status', 200, restore.status);
  const afterRestore = await listAttachments('default', UID, admin.cookie);
  const restored = (afterRestore.body && afterRestore.body.items) || [];
  eq('A5 恢复后附件数', 1, restored.length);
  eq('A5 恢复后附件名', item.name, restored[0] && restored[0].name);
  eq('A5 恢复后附件字节', big.length, restored[0] && restored[0].bytes);
  eq('A5 恢复后附件 sha256', expectedSha, restored[0] && restored[0].sha256);
  const restoredDisk = fs.existsSync(path.join(attachRoot, objectDir))
    ? fs.readdirSync(path.join(attachRoot, objectDir))
      .filter((n) => n !== 'meta.json' && n.endsWith(item.name))
    : [];
  ok('A5 恢复后磁盘文件回来', restoredDisk.length === 1,
    path.join(attachRoot, objectDir, restoredDisk.join(',')));

  /* ----------------------------------------------- A6 NAS 库同名附件（P12-b） */
  const nasRoot = path.join(TMP, 'nas-root');
  fs.mkdirSync(nasRoot, { recursive: true });
  const putLib = await jsonReq('/api/v1/instance/attachment-settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ attachmentStorage: 'library', attachmentRoot: nasRoot }),
  });
  eq('A6 切到 NAS 库 status', 200, putLib.status);

  const libA = Buffer.from(`NAS 附件 A ${'a'.repeat(4000)}`, 'utf8');
  const libB = Buffer.from(`NAS 附件 B ${'b'.repeat(4000)}`, 'utf8');
  const upA = await upload('default', UID, {
    name: 'photo.txt', data: libA, contentType: 'text/plain', cookie: admin.cookie, csrf: admin.csrf,
  });
  const upB = await upload('default', UID, {
    name: 'photo.txt', data: libB, contentType: 'text/plain', cookie: admin.cookie, csrf: admin.csrf,
  });
  eq('A6 库上传 A status', 201, upA.status);
  eq('A6 库上传 B status', 201, upB.status);

  // 0.9.30 A：NAS 库改成按用户 + 事件 id 分层
  // `<root>/<userId>/<日历id>/<事件目录>/`，顶层是上传者 userId，不再有日期目录。
  const dayNames = fs.existsSync(nasRoot) ? fs.readdirSync(nasRoot).filter((n) => !n.startsWith('.')) : [];
  eq('A6 库只有 1 个用户目录', 1, dayNames.length);
  eq('A6 顶层目录是上传者 userId', userId, dayNames[0]);
  const libDir = path.join(nasRoot, userId, 'default', UID);
  ok('A6 事件目录存在且无旧日期目录', fs.existsSync(libDir) && !/^\d{4}-\d\d-\d\d$/.test(dayNames[0] || ''), libDir);
  const libFiles = fs.existsSync(libDir) ? fs.readdirSync(libDir).filter((n) => n !== 'meta.json') : [];
  ok('A6 同名去重成两份', libFiles.length === 2 && libFiles.includes('photo.txt') && libFiles.includes('photo-1.txt'), libFiles.join(','));
  const libMeta = fs.existsSync(path.join(libDir, 'meta.json'))
    ? JSON.parse(fs.readFileSync(path.join(libDir, 'meta.json'), 'utf8')) : { entries: {} };
  const libEntries = libMeta.entries[UID] || [];
  eq('A6 库 meta 两条', 2, libEntries.length);
  ok('A6 库 meta 原名都是 photo.txt', libEntries.every((e) => e.name === 'photo.txt'), JSON.stringify(libEntries.map((e) => e.name)));
  ok('A6 库 meta file 已去重', libEntries.some((e) => e.file === 'photo.txt') && libEntries.some((e) => e.file === 'photo-1.txt'), JSON.stringify(libEntries.map((e) => e.file)));

  const run2 = await runNow(admin.cookie, admin.csrf);
  ok('A6 备份完成', Boolean(run2.status && run2.status.lastRunAt));
  const snap2 = await downloadLatestBackup(admin.cookie);
  ok('A6 有普通备份包', Boolean(snap2.name), JSON.stringify(snap2.names));
  const tarFiles = (snap2.entries || []).filter((e) => e.name.startsWith(`data/me/attachments/${UID}/`) && !e.name.endsWith('/index.json'));
  const tarNames = tarFiles.map((e) => e.name.split('/').pop());
  ok('A6 包内有两份 NAS 附件', tarNames.includes('photo.txt') && tarNames.includes('photo-1.txt'), tarNames.join(','));
  const tarA = tarFiles.find((e) => e.name.endsWith('/photo.txt'));
  const tarB = tarFiles.find((e) => e.name.endsWith('/photo-1.txt'));
  eq('A6 包内 A sha256', createHash('sha256').update(libA).digest('hex'), tarA ? createHash('sha256').update(tarA.body).digest('hex') : '');
  eq('A6 包内 B sha256', createHash('sha256').update(libB).digest('hex'), tarB ? createHash('sha256').update(tarB.body).digest('hex') : '');
  const idx2 = JSON.parse(((snap2.entries || []).find((e) => e.name === 'data/me/attachments/index.json') || {}).body?.toString('utf8') || '{}');
  const libIdx = (idx2.entries || []).find((e) => e.storage === 'library');
  ok('A6 索引标 library 且带 relDir', Boolean(libIdx && libIdx.relDir && (libIdx.files || []).length === 2),
    JSON.stringify(libIdx && { relDir: libIdx.relDir, files: (libIdx.files || []).map((f) => f.file) }));

  // 0.9.30 A：清掉整个用户目录，验证恢复能把用户/日历/事件目录与原文件一起写回。
  fs.rmSync(path.join(nasRoot, userId), { recursive: true, force: true });
  ok('A6 已清空 NAS 库目录', !fs.existsSync(libDir));
  const restore2 = await jsonReq(`/api/v1/backup/restore?file=${encodeURIComponent(snap2.name)}&mode=merge`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}',
  });
  eq('A6 恢复 status', 200, restore2.status);
  const libFiles2 = fs.existsSync(libDir) ? fs.readdirSync(libDir).filter((n) => n !== 'meta.json') : [];
  ok('A6 恢复后两份文件名', libFiles2.length === 2 && libFiles2.includes('photo.txt') && libFiles2.includes('photo-1.txt'), libFiles2.join(','));
  const shaOf = (file) => (fs.existsSync(path.join(libDir, file))
    ? createHash('sha256').update(fs.readFileSync(path.join(libDir, file))).digest('hex') : '');
  eq('A6 恢复后 photo.txt 内容', createHash('sha256').update(libA).digest('hex'), shaOf('photo.txt'));
  eq('A6 恢复后 photo-1.txt 内容', createHash('sha256').update(libB).digest('hex'), shaOf('photo-1.txt'));
  const meta2 = fs.existsSync(path.join(libDir, 'meta.json'))
    ? JSON.parse(fs.readFileSync(path.join(libDir, 'meta.json'), 'utf8')) : { entries: {} };
  const entries2 = meta2.entries[UID] || [];
  eq('A6 恢复后 meta 两条', 2, entries2.length);
  ok('A6 恢复后原名保留', entries2.every((e) => e.name === 'photo.txt'), JSON.stringify(entries2.map((e) => e.name)));
  ok('A6 恢复后 file 与磁盘一致', entries2.every((e) => fs.existsSync(path.join(libDir, e.file))), JSON.stringify(entries2.map((e) => e.file)));

  console.log(`SUMMARY: pass=${pass} fail=${fail}`);
  await closeApp();
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error('m92 异常：', error && (error.stack || error.message || error));
  try { await closeApp(); } catch {}
  process.exit(1);
});
