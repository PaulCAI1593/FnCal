#!/usr/bin/env node
/**
 * 0.9.6（任务书 §一·4 的延续）：备份包 gzip 级别降到 1。
 *
 * 覆盖：
 *   G1 级别是单点常量 `BACKUP_GZIP_LEVEL`，值为 1。
 *   G2 写路径只有一处 `createGzip({ level: BACKUP_GZIP_LEVEL })`，没有散落的 6/9。
 *   G3 读路径 `createGunzip()` 不认级别（不传参），所以旧包照旧能解。
 *   P1 新包是合法 gzip（0x1f），解出来的 tar 含 manifest.json 与事件文件。
 *   P2 同一 tar 用 level 1 重压的长度等于下载包，用 level 9 重压更小 —— 证明写路径真的用了 1。
 *   R1 新包（level 1）能恢复，数据回到备份前。
 *   L1 旧级别（level 9）重压出的包仍能恢复，数据一致。
 *   E1 加密链路照旧：开加密后包是 `.tar.gz.enc`、魔数 FNCALENC、口令可恢复。
 *   S1 加密发生在 `writer.close()` 之后：与 gzip 是同一条写入路径，不会互相踩。
 *
 * 跑法（cwd 必须是 `仓库根`）：
 *   node app/test/m87-backup-gzip-level.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0906-backup-gzip-${process.pid}`);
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
const { BACKUP_GZIP_LEVEL } = await import('../lib/backup-archive.mjs');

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
  return { status: res.status, text, body: parsed, buf };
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

function icsEvent({ uid, summary }) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${summary}`,
    'DTSTART:20261201T010000Z', 'DTEND:20261201T020000Z',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

const CAL_ROOT = path.join(TMP, 'calendars');
function writeObject(userId, uid, content, calendarId = 'default') {
  const target = path.join(CAL_ROOT, userId, calendarId, 'objects');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, `${uid}.ics`), content);
}
function readObject(userId, uid, calendarId = 'default') {
  return fs.readFileSync(path.join(CAL_ROOT, userId, calendarId, 'objects', `${uid}.ics`), 'utf8');
}

function userIdOf(name) {
  const parsed = JSON.parse(fs.readFileSync(path.join(TMP, 'accounts.json'), 'utf8'));
  const hit = (parsed.accounts || []).find((item) => item.username === name);
  return hit ? hit.id : '';
}

async function waitRun(cookie, beforeLastRunAt, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await raw('/api/v1/backup/status', { cookie });
    const status = (st.body && st.body.status) || {};
    if (status.lastRunAt && status.lastRunAt !== beforeLastRunAt && !status.running) return status;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function runNow(cookie, csrf) {
  const before = await raw('/api/v1/backup/status', { cookie });
  const beforeLast = (before.body && before.body.status && before.body.status.lastRunAt) || '';
  const res = await raw('/api/v1/backup/run', { method: 'POST', cookie, csrf, body: '{}' });
  const status = await waitRun(cookie, beforeLast);
  return { res, status };
}

async function listNames(cookie) {
  const res = await raw('/api/v1/backup/list', { cookie });
  return ((res.body && res.body.items) || []).map((it) => it.name);
}

const UID = 's87-backup-gzip';
const PASS = 'fncal-pass-2026';

try {
  /* ------------------------------------------------ G：常量与读路径 */
  eq('G1 级别常量是 1', 1, BACKUP_GZIP_LEVEL);
  eq('G1b 常量是数字', 'number', typeof BACKUP_GZIP_LEVEL);
  const archiveSource = fs.readFileSync(new URL('../lib/backup-archive.mjs', import.meta.url), 'utf8');
  eq('G2 写路径用常量', 1, (archiveSource.match(/createGzip\(\{ level: BACKUP_GZIP_LEVEL \}\)/g) || []).length);
  eq('G2b 没有散落的 6/9 级别', 0, (archiveSource.match(/level:\s*(6|9)\b/g) || []).length);
  ok('G3 读路径不传级别', (archiveSource.match(/createGunzip\(\)/g) || []).length >= 1, (archiveSource.match(/createGunzip\(\)/g) || []).length);
  eq('G3b 读路径没有级别参数', 0, (archiveSource.match(/createGunzip\(\{/g) || []).length);

  /* ------------------------------------------------ 造数据 + 跑一次备份 */
  const admin = await login();
  ok('G0a 登录成功', admin.cookie);
  const userId = userIdOf('admin');
  ok('G0b 找到用户目录', Boolean(userId), userId);
  writeObject(userId, UID, icsEvent({ uid: UID, summary: '备份前 gzip' }));

  const putSettings = await raw('/api/v1/backup/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({
      enabled: false,
      destination: { kind: 'local' },
      scope: { settings: true, calendars: true, attachments: false },
      retention: 20,
    }),
  });
  eq('G0c 设置本地目标', 200, putSettings.status, putSettings.text.slice(0, 160));

  const first = await runNow(admin.cookie, admin.csrf);
  ok('P0 备份已开始', [200, 202].includes(first.res.status), `status=${first.res.status}`);
  ok('P0b 状态有文件名', Boolean(first.status && first.status.lastFileName), JSON.stringify(first.status || {}).slice(0, 200));
  eq('P0c 新包是明文 gzip 名', true, String((first.status || {}).lastFileName || '').endsWith('.tar.gz'));

  const names = await listNames(admin.cookie);
  const plainName = names.find((name) => name === (first.status || {}).lastFileName) || names[0];
  ok('P0d 列表能查到新包', Boolean(plainName), names.join(','));
  const dl = await raw(`/api/v1/backup/download?file=${encodeURIComponent(plainName)}`, { cookie: admin.cookie });
  eq('P1 下载 200', 200, dl.status);
  eq('P1b 首字节是 gzip', 0x1f, dl.buf[0]);

  const tar = zlib.gunzipSync(dl.buf);
  const tarText = tar.toString('latin1');
  ok('P1c tar 里有 manifest.json', tarText.includes('manifest.json'));
  ok('P1d tar 里有事件文件', tarText.includes('events.ics') || tarText.includes(UID));

  /* ------------------------------------------------ P2：包确实是 level 1 压的 */
  const atLevel1 = zlib.gzipSync(tar, { level: 1 });
  const atLevel9 = zlib.gzipSync(tar, { level: 9 });
  eq('P2 level1 重压长度等于下载包', atLevel1.length, dl.buf.length);
  ok('P2b level9 明显更小', atLevel9.length < atLevel1.length, `l1=${atLevel1.length} l9=${atLevel9.length}`);

  /* ------------------------------------------------ R1：level 1 新包能恢复 */
  writeObject(userId, UID, icsEvent({ uid: UID, summary: '备份后改动 gzip' }));
  ok('R0 改动已落盘', readObject(userId, UID).includes('备份后改动'));
  const restoreNew = await raw(`/api/v1/backup/restore?file=${encodeURIComponent(plainName)}&mode=merge`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}',
  });
  eq('R1 level1 新包恢复 200', 200, restoreNew.status, restoreNew.text.slice(0, 200));
  ok('R1b 数据回到备份前', readObject(userId, UID).includes('备份前 gzip'));

  /* ------------------------------------------------ L1：旧级别（9）包照样能恢复 */
  writeObject(userId, UID, icsEvent({ uid: UID, summary: '再改一次 gzip' }));
  const legacy = await raw('/api/v1/backup/restore?mode=merge', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: atLevel9,
    headers: { 'content-type': 'application/gzip' },
  });
  eq('L1 level9 旧包恢复 200', 200, legacy.status, legacy.text.slice(0, 200));
  ok('L1b 旧包恢复后数据一致', readObject(userId, UID).includes('备份前 gzip'));

  /* ------------------------------------------------ E1：加密链路仍在同一条路径上 */
  const enable = await raw('/api/v1/backup/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ encryption: { enabled: true }, encryptionPassphrase: PASS }),
  });
  eq('E1 开启加密 200', 200, enable.status, enable.text.slice(0, 160));
  const encRun = await runNow(admin.cookie, admin.csrf);
  ok('E1b 加密备份已开始', [200, 202].includes(encRun.res.status), `status=${encRun.res.status}`);
  const encName = (encRun.status || {}).lastFileName || '';
  ok('E1c 加密包后缀 .enc', encName.endsWith('.tar.gz.enc'), encName);
  const encDl = await raw(`/api/v1/backup/download?file=${encodeURIComponent(encName)}`, { cookie: admin.cookie });
  eq('E1d 加密容器魔数', 'FNCALENC', encDl.buf.subarray(0, 8).toString('ascii'));
  writeObject(userId, UID, icsEvent({ uid: UID, summary: '加密后改动 gzip' }));
  const encRestore = await raw(`/api/v1/backup/restore?file=${encodeURIComponent(encName)}&mode=merge`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}',
    headers: { 'x-fncal-backup-passphrase': encodeURIComponent(PASS) },
  });
  eq('E1e 加密包口令恢复 200', 200, encRestore.status, encRestore.text.slice(0, 200));
  ok('E1f 加密包数据一致', readObject(userId, UID).includes('备份前 gzip'));

  const serviceSource = fs.readFileSync(new URL('../lib/backup-service.mjs', import.meta.url), 'utf8');
  ok('S1 加密在 writer.close() 之后',
    /await writer\.close\(\);[\s\S]{0,600}?encryptFileTo\(/.test(serviceSource));
} catch (err) {
  failures += 1;
  console.error('[FAIL] 未捕获错误', err && err.stack ? err.stack : err);
} finally {
  await new Promise((resolve) => setTimeout(resolve, 30));
  await new Promise((resolve) => server.close(resolve));
  console.log(`SUMMARY ${results.filter((item) => item.pass).length}/${results.length} checks passed, ${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}
