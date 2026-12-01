#!/usr/bin/env node
/**
 * 0.9.14 任务 C（规格 1）：绑定文件夹附件改为递归一次列出（子目录文件同屏）。
 *
 * 口径（`design/0.9.13-编辑器附件区与预览-规格.md` §5 + `product/0.9.14-规格1四点裁定.md` §4）：
 *   - 编辑器不再逐层进入，`GET .../attachments?recursive=1` 一次给出全树媒体文件；
 *   - 每条带 `rel`（正斜杠相对路径）与 `parentRel`，前端按 `rel` 的父目录分组；
 *   - 后端限制不变：深度 ≤10 层、每组 ≤500 条；`total` 是命中媒体文件总数，`truncated` 表截断；
 *   - 旧行为不破：不带 `recursive` 时仍是 `listFolderDir` 逐层浏览（MCP / 旧客户端）；
 *   - 只读铁律不变：递归读不写任何文件，写类方法仍 403 `folder_read_only`。
 *
 * 跑法（cwd 必须是后端的 code 目录）：
 *   node app/test/m914-attachments-recursive.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0914-recursive-${process.pid}`);
const NAS = path.join(process.cwd(), 'build-tmp', `tmp-0914-recursive-nas-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
for (const dir of [TMP, NAS]) fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(NAS, { recursive: true });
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
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, text, body: parsed, headers: res.headers };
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

function folderIcs({ uid, folder }) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, 'SUMMARY:递归附件',
    'DTSTART:20261125T010000Z', 'DTEND:20261125T020000Z',
    `X-FNCAL-FOLDER:${folder}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function writeObject(userId, uid, content, calendarId = 'default') {
  const dir = path.join(TMP, 'calendars', userId, calendarId, 'objects');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${uid}.ics`), content);
}

function snapshot(dir) {
  const out = [];
  const walk = (cur, rel) => {
    for (const name of fs.readdirSync(cur).sort()) {
      const full = path.join(cur, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full, rel ? `${rel}/${name}` : name);
      else out.push(`${rel ? `${rel}/` : ''}${name}:${stat.size}:${stat.mtimeMs}`);
    }
  };
  walk(dir, '');
  return out.join('|');
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);
const TEXT = Buffer.from('quarter report 2026-Q4\n', 'utf8');
const UID = 'd914-recursive';

try {
  const admin = await login();
  const userId = admin.body.uid;

  // NAS 侧：根 2 个媒体 + 1 个非媒体；子目录两层；隐藏目录与隐藏文件不出现。
  fs.writeFileSync(path.join(NAS, 'photo.png'), PNG);
  fs.writeFileSync(path.join(NAS, 'note.txt'), TEXT);
  fs.writeFileSync(path.join(NAS, 'skip.zip'), Buffer.from('PK\u0003\u0004', 'binary'));
  fs.mkdirSync(path.join(NAS, '照片', '11月'), { recursive: true });
  fs.writeFileSync(path.join(NAS, '照片', '11月', 'a.png'), PNG);
  fs.writeFileSync(path.join(NAS, '照片', '11月', 'b.png'), PNG);
  fs.mkdirSync(path.join(NAS, 'deep', 'n1', 'n2'), { recursive: true });
  fs.writeFileSync(path.join(NAS, 'deep', 'n1', 'n2', 'c.txt'), TEXT);
  fs.mkdirSync(path.join(NAS, '.cache'), { recursive: true });
  fs.writeFileSync(path.join(NAS, '.cache', 'h.png'), PNG);
  fs.writeFileSync(path.join(NAS, '.hidden.png'), PNG);

  const settingsPut = await raw('/api/v1/kv/cal%3Asettings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ folderRoots: [NAS] }),
  });
  eq('S0 允许根目录保存成功', 200, settingsPut.status, settingsPut.text.slice(0, 120));

  writeObject(userId, UID, folderIcs({ uid: UID, folder: NAS }));
  const before = snapshot(NAS);

  /* ------------------------------------------------ R：递归一次列出 */

  const rec = await raw(`/api/v1/calendars/default/events/${UID}/attachments?recursive=1`, { cookie: admin.cookie });
  const recItems = (rec.body && rec.body.items) || [];
  eq('R1 递归列表 200', 200, rec.status, rec.text.slice(0, 160));
  eq('R1 storage=linked', 'linked', rec.body && rec.body.storage);
  eq('R1 只读标记', true, Boolean(rec.body && rec.body.readOnly));
  eq('R2 深层媒体文件全部出现（5 个）', 5, recItems.length, JSON.stringify(recItems.map((i) => i.rel)));
  ok('R2 非媒体被排除', !recItems.some((i) => /\.zip$/.test(i.rel || '')));
  ok('R2 隐藏文件与隐藏目录被排除', !recItems.some((i) => /(^|\/)\./.test(i.rel || '')));
  ok('R3 没有目录条目', !recItems.some((i) => i.type === 'dir'));
  ok('R4 每条都有 rel', recItems.every((i) => typeof i.rel === 'string' && i.rel.length > 0));
  ok('R4 rel 用正斜杠', recItems.every((i) => !String(i.rel).includes('\\')));
  const rootItem = recItems.find((i) => i.rel === 'photo.png');
  eq('R5 根文件 parentRel 为空串', '', rootItem && rootItem.parentRel);
  const nested = recItems.find((i) => i.rel === '照片/11月/a.png');
  eq('R5 子目录文件 parentRel 是相对目录', '照片/11月', nested && nested.parentRel);
  eq('R6 total 是命中媒体总数', 5, rec.body && rec.body.total);
  eq('R6 未截断', false, Boolean(rec.body && rec.body.truncated));
  ok('R7 条目带媒体类型与字节', recItems.every((i) => typeof i.mime === 'string' && Number.isFinite(Number(i.bytes))));
  ok('R7 条目带可预览 url', recItems.every((i) => typeof i.url === 'string' && i.url.includes('/attachments/')));

  /* ------------------------------------------------ D：旧逐层浏览不变 */

  const flat = await raw(`/api/v1/calendars/default/events/${UID}/attachments`, { cookie: admin.cookie });
  const flatItems = (flat.body && flat.body.items) || [];
  eq('D1 不带 recursive 仍是逐层列表', 200, flat.status);
  ok('D1 逐层列表有目录条目', flatItems.some((i) => i.type === 'dir'));
  ok('D1 逐层列表不含深层文件', !flatItems.some((i) => String(i.rel || '').includes('/')));
  eq('D1 逐层 rel 为空', '', flat.body && flat.body.rel);
  eq('D1 逐层 parentRel 为空', null, flat.body && flat.body.parentRel);
  const sub = await raw(`/api/v1/calendars/default/events/${UID}/attachments?rel=${encodeURIComponent('照片')}`, { cookie: admin.cookie });
  const subItems = (sub.body && sub.body.items) || [];
  eq('D2 逐层 rel=照片 仍可进', 200, sub.status);
  ok('D2 下一级目录 11月 出现', subItems.some((i) => i.type === 'dir' && i.name === '11月'));

  /* ------------------------------------------------ W：只读铁律 */

  eq('W1 递归读之后 NAS 文件逐项不变', before, snapshot(NAS));
  const upload = await raw(`/api/v1/calendars/default/events/${UID}/attachments`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    headers: { 'content-type': 'text/plain', 'x-fncal-filename': encodeURIComponent('x.txt') },
    body: 'hello',
  });
  eq('W2 绑定文件夹仍禁止上传', 403, upload.status, upload.text.slice(0, 120));
  eq('W2 错误码 folder_read_only', 'folder_read_only', upload.body && upload.body.code);
  eq('W3 写尝试后文件仍逐项不变', before, snapshot(NAS));
} catch (err) {
  failures += 1;
  console.log(`[FAIL] 未捕获异常 | ${err && err.stack ? err.stack : err}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(NAS, { recursive: true, force: true });
  console.log(`\nSUMMARY: checks=${results.length} failed=${failures}`);
  process.exit(failures ? 1 : 0);
}
