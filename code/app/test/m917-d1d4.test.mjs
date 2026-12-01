// 0.9.17 A 组：D1 坏备份包、D2 找不到备份包、D3 小配额按 MB 显示。
//
// 覆盖：
//   D1 zip / 空文件 / 截断包 → 400 `backup_invalid` + 中文，文案不含英文报错。
//   D2 `?file=no-such-backup.tar.gz` → 404 `backup_not_found` + 中文，响应不含绝对路径。
//   D3 0.001 / 0.5 / 5 / 20 GB 配额提示与 90% 预警同源，0.001 GB → 「1 MB」。
//
// 跑法（cwd 必须是 `code`）：
//   node app/test/m917-d1d4.test.mjs

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

import { userQuotaMessage, userQuotaWarnMessage } from '../lib/attachment-limits.mjs';

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0917-d1d4-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');

let failures = 0;
let checks = 0;
function eq(name, expected, actual, detail = '') {
  const pass = expected === actual;
  checks += 1;
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
  return pass;
}
function ok(name, actual, detail = '') {
  const pass = Boolean(actual);
  checks += 1;
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=true actual=${actual}${detail ? ` | ${detail}` : ''}`);
  return pass;
}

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

async function login(username = 'admin', password = 'admin-pass-123') {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
  return { body, cookie, csrf: body.csrf || '' };
}

async function waitRun(cookie, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await raw('/api/v1/backup/status', { cookie });
    const status = (st.body && st.body.status) || {};
    if (!status.running && status.lastRunAt) return status;
    await new Promise((r) => setTimeout(r, 120));
  }
  return null;
}

// 中文文案里允许出现产品名 FnCal；只挡英文报错词。
const ENGLISH_ERR = /\b(incorrect|unexpected|invalid|zlib|gzip|stream|header|check|footer|trailing)\b/i;

try {
  const admin = await login();
  ok('登录成功', Boolean(admin.cookie), String(admin.body && admin.body.uid));

  /* ------------------------------------------------ D3 小配额文案 */
  const quotas = [
    { gb: 0.001, expect: '1 MB' },
    { gb: 0.5, expect: '512 MB' },
    { gb: 5, expect: '5.00 GB' },
    { gb: 20, expect: '20.00 GB' },
  ];
  for (const item of quotas) {
    const bytes = Math.round(item.gb * GB);
    const full = userQuotaMessage(bytes);
    const warn = userQuotaWarnMessage(bytes);
    ok(`D3 ${item.gb} GB 超配额文案含 ${item.expect}`, full.includes(item.expect), full);
    ok(`D3 ${item.gb} GB 90% 预警含 ${item.expect}`, warn.includes(item.expect), warn);
    ok(`D3 ${item.gb} GB 不出现「0 GB」配额`, !full.includes('已用满 0 GB') && !warn.includes('已用 0 GB'), `${full} / ${warn}`);
  }
  ok('D3 0.001 GB 就是 1 MB', userQuotaMessage(Math.round(0.001 * GB)).includes('已用满 1 MB 配额'), userQuotaMessage(Math.round(0.001 * GB)));

  /* ------------------------------------------------ D1 坏包 */
  const zipBody = Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]),
    Buffer.from('this is not a gzip stream at all', 'utf8'),
  ]);
  const zip = await raw('/api/v1/backup/restore', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: zipBody,
    headers: { 'content-type': 'application/gzip' },
  });
  eq('D1 zip 400', 400, zip.status, zip.text.slice(0, 160));
  eq('D1 zip 错误码 backup_invalid', 'backup_invalid', (zip.body && zip.body.code) || '');
  ok('D1 zip 文案是中文', /不是 FnCal 备份包/.test(String((zip.body && zip.body.message) || '')), zip.text.slice(0, 160));
  ok('D1 zip 无英文报错', !ENGLISH_ERR.test(String((zip.body && zip.body.message) || '')), String((zip.body && zip.body.message) || ''));

  const empty = await raw('/api/v1/backup/restore', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: Buffer.alloc(0),
    headers: { 'content-type': 'application/gzip' },
  });
  eq('D1 空文件 400', 400, empty.status, empty.text.slice(0, 160));
  eq('D1 空文件错误码 backup_invalid', 'backup_invalid', (empty.body && empty.body.code) || '');
  ok('D1 空文件文案是中文', /不是 FnCal 备份包/.test(String((empty.body && empty.body.message) || '')), empty.text.slice(0, 160));

  // 先做一份正常包，再截断一半。
  const run = await raw('/api/v1/backup/run', { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}' });
  eq('D1 正常备份 202', 202, run.status);
  await waitRun(admin.cookie);
  const list = await raw('/api/v1/backup/list', { cookie: admin.cookie });
  const name = ((list.body && list.body.items) || [])[0] && list.body.items[0].name;
  ok('D1 列表有备份', Boolean(name), String(name));
  const dl = await raw(`/api/v1/backup/download?file=${encodeURIComponent(name)}`, { cookie: admin.cookie });
  eq('D1 下载正常包 200', 200, dl.status);
  const broken = dl.buf.subarray(0, Math.max(64, Math.floor(dl.buf.length * 0.4)));
  const trunc = await raw('/api/v1/backup/restore', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: broken,
    headers: { 'content-type': 'application/gzip' },
  });
  eq('D1 截断包 400', 400, trunc.status, trunc.text.slice(0, 160));
  eq('D1 截断包错误码 backup_invalid', 'backup_invalid', (trunc.body && trunc.body.code) || '');
  ok('D1 截断包文案是中文且无英文报错', /不是 FnCal 备份包/.test(String((trunc.body && trunc.body.message) || ''))
    && !ENGLISH_ERR.test(String((trunc.body && trunc.body.message) || '')), String((trunc.body && trunc.body.message) || ''));

  /* ------------------------------------------------ D2 找不到的包 */
  const missing = await raw('/api/v1/backup/restore?file=no-such-backup.tar.gz', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}',
  });
  eq('D2 不存在的包 404', 404, missing.status, missing.text.slice(0, 160));
  eq('D2 错误码 backup_not_found', 'backup_not_found', (missing.body && missing.body.code) || '');
  ok('D2 文案是中文', /找不到这个备份包/.test(String((missing.body && missing.body.message) || '')), String((missing.body && missing.body.message) || ''));
  ok('D2 响应不含绝对路径', !missing.text.includes(TMP) && !missing.text.includes('backups/') && !/[A-Za-z]:\\/.test(missing.text), missing.text.slice(0, 200));

  const traversal = await raw('/api/v1/backup/restore?file=../backup.json', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}',
  });
  eq('D2 路径穿越按找不到处理 404', 404, traversal.status);
  eq('D2 路径穿越错误码', 'backup_not_found', (traversal.body && traversal.body.code) || '');

  const dlMissing = await raw('/api/v1/backup/download?file=no-such-backup.tar.gz', { cookie: admin.cookie });
  eq('D2 下载不存在的包 404', 404, dlMissing.status);
  eq('D2 下载错误码 backup_not_found', 'backup_not_found', (dlMissing.body && dlMissing.body.code) || '');
} catch (err) {
  checks += 1;
  failures += 1;
  console.log(`[FAIL] 异常退出 | ${err && err.stack ? err.stack : err}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\nSUMMARY checks=${checks} failed=${failures}`);
process.exit(failures === 0 ? 0 : 1);
