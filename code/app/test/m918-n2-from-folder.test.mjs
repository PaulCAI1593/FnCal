#!/usr/bin/env node
/**
 * 0.9.18 N2（口径 `product/0.9.18-批次口径.md` N2 节）：
 * `POST /api/v1/calendars/<cal>/events/<uid>/attachments/from-folder` ——
 * 把 NAS 文件夹里的文件「复制」成事件的普通附件。
 *
 * 验收点：
 *   - 根外路径、目录、超过单文件上限、超过一次条数上限都拒；
 *   - 复制成功：源文件仍在原处，事件附件里可列、可读、可删；
 *   - 应用内与 NAS 附件库两种存放都能落；
 *   - 绑定文件夹的日程仍 403 `folder_read_only`（与上传一致）。
 *
 * 跑法（cwd 必须是后端的 code 目录）：
 *   node app/test/m918-n2-from-folder.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0918-n2-${process.pid}`);
const FOLD = path.join(process.cwd(), 'build-tmp', `tmp-0918-n2-fold-${process.pid}`);
const LIB = path.join(process.cwd(), 'build-tmp', `tmp-0918-n2-lib-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
for (const dir of [TMP, FOLD, LIB]) fs.rmSync(dir, { recursive: true, force: true });
for (const dir of [TMP, FOLD, LIB]) fs.mkdirSync(dir, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');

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

function ics({ uid, folder = '' }) {
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, 'SUMMARY:N2 挂接',
    'DTSTART:20270101T010000Z', 'DTEND:20270101T020000Z',
  ];
  if (folder) lines.push(`X-FNCAL-FOLDER:${folder}`);
  lines.push('END:VEVENT', 'END:VCALENDAR', '');
  return lines.join('\r\n');
}

function writeObject(userId, uid, content, calendarId = 'default') {
  const dir = path.join(TMP, 'calendars', userId, calendarId, 'objects');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${uid}.ics`), content);
}

const SMALL = Buffer.from('quarter report 2026-Q4\n', 'utf8');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);
const UID = 'd918-n2-plain';
const BOUND_UID = 'd918-n2-bound';

try {
  const admin = await login();
  const userId = admin.body.uid;

  fs.writeFileSync(path.join(FOLD, 'a.txt'), SMALL);
  fs.writeFileSync(path.join(FOLD, 'b.png'), PNG);
  fs.mkdirSync(path.join(FOLD, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(FOLD, 'sub', 'c.pdf'), Buffer.from('%PDF-1.4\n% test\n', 'utf8'));
  fs.writeFileSync(path.join(FOLD, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 7));
  const OUTSIDE = path.join(process.cwd(), 'build-tmp', `tmp-0918-n2-out-${process.pid}`);
  fs.mkdirSync(OUTSIDE, { recursive: true });
  fs.writeFileSync(path.join(OUTSIDE, 'x.txt'), SMALL);

  const putRoots = await raw('/api/v1/kv/cal%3Asettings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ folderRoots: [FOLD] }),
  });
  eq('S0 允许根保存成功', 200, putRoots.status, putRoots.text.slice(0, 120));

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

  writeObject(userId, UID, ics({ uid: UID }));
  writeObject(userId, BOUND_UID, ics({ uid: BOUND_UID, folder: FOLD }));

  const fromFolder = (uid, paths, extra = {}) => raw(
    `/api/v1/calendars/default/events/${uid}/attachments/from-folder`,
    { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: JSON.stringify({ paths }), headers: { 'content-type': 'application/json' }, ...extra },
  );

  /* ---------------------------------------------------------- 应用内 */

  writeSettings({ attachmentStorage: 'app' });
  const appCopy = await fromFolder(UID, [path.join(FOLD, 'a.txt'), path.join(FOLD, 'b.png')]);
  eq('A1 应用内复制 2 个 → 201', 201, appCopy.status, appCopy.text.slice(0, 160));
  eq('A2 copied=2', 2, appCopy.body && appCopy.body.copied);
  eq('A3 落成应用内附件（app_ 前缀）', true, Boolean(appCopy.body && appCopy.body.items && appCopy.body.items.every((it) => String(it.id).startsWith('app_'))));
  ok('A4 源文件仍在', fs.existsSync(path.join(FOLD, 'a.txt')) && fs.existsSync(path.join(FOLD, 'b.png')));

  const appList = await raw(`/api/v1/calendars/default/events/${UID}/attachments`, { cookie: admin.cookie });
  const appItems = (appList.body && appList.body.items) || [];
  eq('A5 列表里有 2 个附件', 2, appItems.length);
  const firstRaw = await raw(`/api/v1/attachments/${appItems[0] && appItems[0].id}/raw`, { cookie: admin.cookie });
  eq('A6 复制出的附件可读', 200, firstRaw.status);

  /* ------------------------------------------------------------ 拒绝 */

  const outside = await fromFolder(UID, [path.join(OUTSIDE, 'x.txt')]);
  // folderError('folder_outside_root') 自带 403（与浏览接口一致），只断言拒绝与代码。
  eq('R1 根外路径 → 403', 403, outside.status, outside.text.slice(0, 160));
  eq('R2 代码 folder_outside_root', 'folder_outside_root', outside.body && outside.body.code);

  const dirPath = await fromFolder(UID, [path.join(FOLD, 'sub')]);
  eq('R3 目录 → 400', 400, dirPath.status, dirPath.text.slice(0, 160));
  eq('R4 代码 attachment_path_not_file', 'attachment_path_not_file', dirPath.body && dirPath.body.code);

  const tooBig = await fromFolder(UID, [path.join(FOLD, 'big.bin')]);
  eq('R5 超单文件上限 → 413', 413, tooBig.status, tooBig.text.slice(0, 160));

  const empty = await fromFolder(UID, []);
  eq('R6 空 paths → 400', 400, empty.status);

  const many = await fromFolder(UID, Array.from({ length: 51 }, () => path.join(FOLD, 'a.txt')));
  eq('R7 超过 50 条 → 400', 400, many.status, many.text.slice(0, 120));

  const bound = await fromFolder(BOUND_UID, [path.join(FOLD, 'a.txt')]);
  eq('R8 绑定文件夹 → 403', 403, bound.status, bound.text.slice(0, 160));
  eq('R9 代码 folder_read_only', 'folder_read_only', bound.body && bound.body.code);

  /* ---------------------------------------------------- NAS 附件库 */

  writeSettings({ attachmentStorage: 'library', attachmentRoot: LIB });
  const libCopy = await fromFolder(UID, [
    path.join(FOLD, 'sub', 'c.pdf'),
    path.join(FOLD, 'b.png'),
  ]);
  eq('L1 NAS 库复制 2 个 → 201', 201, libCopy.status, libCopy.text.slice(0, 200));
  eq('L2 copied=2', 2, libCopy.body && libCopy.body.copied);
  eq('L3 落成库附件（lib_ 前缀）', true, Boolean(libCopy.body && libCopy.body.items && libCopy.body.items.every((it) => String(it.id).startsWith('lib_'))));
  ok('L4 源文件仍在', fs.existsSync(path.join(FOLD, 'sub', 'c.pdf')));
  ok('L5 库里有落盘文件', fs.readdirSync(LIB).length >= 1);

  const libList = await raw(`/api/v1/calendars/default/events/${UID}/attachments`, { cookie: admin.cookie });
  const libItems = (libList.body && libList.body.items) || [];
  // 存放位置切换后列表只列当前存放：库模式 2 条（应用内那 2 条仍按 id 可读，不在列表里）。
  eq('L6 库模式列表 2 条', 2, libItems.length, libList.text.slice(0, 120));

  const delId = libCopy.body && libCopy.body.items && libCopy.body.items[0] && libCopy.body.items[0].id;
  const del = await raw(`/api/v1/attachments/${delId}`, { method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf });
  eq('L7 复制出的库附件可删', 200, del.status, del.text.slice(0, 120));
} catch (err) {
  failures += 1;
  console.log(`[FAIL] 未捕获异常 | ${err && err.stack ? err.stack.split('\n')[0] : err}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  for (const dir of [TMP, FOLD, LIB]) fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\nSUMMARY checks=${results.length} failed=${failures}`);
  process.exit(failures ? 1 : 0);
}
