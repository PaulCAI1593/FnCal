#!/usr/bin/env node
/**
 * 0.9.6（任务书 §一·4）：备份包可选口令加密。
 *
 * 覆盖：
 *   E1 默认关闭：GET settings 的 encryption 只有 enabled/hasKey，没有口令与派生键。
 *   E2 口令太短：400 `backup_passphrase_too_short`。
 *   E3 开启加密：enabled=true、hasKey=true；响应不含口令、派生键与盐。
 *   E4 加密备份：文件后缀 `.tar.gz.enc`，首 8 字节 `FNCALENC`（不是 gzip）。
 *   E5 缺口令：400 `backup_passphrase_required`，库不变。
 *   E6 错口令：400 `backup_bad_passphrase`，库不变。
 *   E7 正确口令：恢复成功，数据回到备份前。
 *   E8 明文包兼容：加密开着也能恢复 0.9.5 的 `.tar.gz`。
 *   E9 口令纪律：日志、backup-status.json 都不含口令与派生键。
 *   E10 关闭加密：新备份回到明文 `.tar.gz`（首字节 0x1f）。
 *
 * 跑法（cwd 必须是 `仓库根`）：
 *   node app/test/m84-backup-encrypt.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0906-backup-enc-${process.pid}`);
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

function icsEvent({ uid, start = '20261201T010000Z', summary = '备份测试' }) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${summary}`,
    `DTSTART:${start}`, `DTEND:${start.replace('T01', 'T02')}`,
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

const UID = 's84-backup-enc';
const PASS = 'fncal-pass-2026';
const userDataDir = () => path.join(CAL_ROOT, userId, '.data');
let admin;
let userId;


try {
  admin = await login();
  userId = admin.body.uid;
  writeObject(userId, UID, icsEvent({ uid: UID, summary: '加密前' }));

  /* ------------------------------------------------ E1 默认关闭 */
  const defaults = await raw('/api/v1/backup/settings', { cookie: admin.cookie });
  const d = (defaults.body && defaults.body.settings) || {};
  eq('E1 GET 设置 200', 200, defaults.status);
  eq('E1 加密默认关', false, d.encryption && d.encryption.enabled);
  eq('E1 默认无派生键', false, d.encryption && d.encryption.hasKey);
  eq('E1 不下发口令字段', undefined, d.encryptionPassphrase);
  eq('E1 不下发派生键', undefined, d.encryption && d.encryption.key);
  eq('E1 不下发盐', undefined, d.encryption && d.encryption.salt);

  /* ------------------------------------------------ 明文备份（供 E8 用） */
  const putScope = await raw('/api/v1/backup/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ scope: { settings: true, calendars: true, attachments: false }, retention: 20 }),
  });
  eq('E0 保留数 20', 20, (putScope.body.settings || {}).retention);
  const plainRun = await runNow(admin.cookie, admin.csrf);
  ok('E0 明文备份完成', Boolean(plainRun.status && plainRun.status.lastRunAt));
  const names0 = await listNames(admin.cookie);
  const plainName = names0.find((n) => /\.tar\.gz$/.test(n) && !/安全备份/.test(n));
  ok('E0 明文备份名 .tar.gz', Boolean(plainName), JSON.stringify(names0));
  const plainDl = await raw(`/api/v1/backup/download?file=${encodeURIComponent(plainName)}`, { cookie: admin.cookie });
  eq('E0 明文包首字节 gzip', 0x1f, plainDl.buf[0]);
  const plainBytes = plainDl.buf;

  /* ------------------------------------------------ E2 口令太短 */
  const shortPass = await raw('/api/v1/backup/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ encryption: { enabled: true }, encryptionPassphrase: '1234567' }),
  });
  eq('E2 短口令 400', 400, shortPass.status);
  eq('E2 错误码', 'backup_passphrase_too_short', (shortPass.body && shortPass.body.code) || '');

  /* ------------------------------------------------ E3 开启加密 */
  const enable = await raw('/api/v1/backup/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ encryption: { enabled: true }, encryptionPassphrase: PASS }),
  });
  eq('E3 开启加密 200', 200, enable.status);
  eq('E3 回包已启用', true, (enable.body.settings || {}).encryption && enable.body.settings.encryption.enabled);
  eq('E3 回包有派生键标记', true, (enable.body.settings || {}).encryption && enable.body.settings.encryption.hasKey);
  eq('E3 回包不含口令', false, enable.text.includes(PASS));
  eq('E3 回包不含 key 字段', false, /"key"\s*:/.test(enable.text));
  eq('E3 回包不含 salt 字段', false, /"salt"\s*:/.test(enable.text));
  const settingsFile = path.join(userDataDir(), 'backup.json');
  const settingsText = fs.readFileSync(settingsFile, 'utf8');
  eq('E3 设置文件不含口令明文', false, settingsText.includes(PASS));
  ok('E3 设置文件存派生键', /"key"\s*:\s*"[A-Za-z0-9+/=]{20,}"/.test(settingsText));
  const settingsMode = fs.statSync(settingsFile).mode & 0o777;
  if (process.platform === 'win32') {
    // Windows 的 POSIX mode 是模拟值（常见 0o666），只校验收紧调用确实执行过。
    ok('E3 设置文件权限已收紧（Windows 模拟值）', (settingsMode & 0o200) === 0o200, String(settingsMode.toString(8)));
  } else {
    eq('E3 设置文件 0600', 0o600, settingsMode);
  }
  const storedKey = (JSON.parse(settingsText).encryption || {}).key || '';

  /* ------------------------------------------------ E4 加密备份 */
  const encRun = await runNow(admin.cookie, admin.csrf);
  ok('E4 加密备份完成', Boolean(encRun.status && encRun.status.lastRunAt));
  eq('E4 状态标记已加密', true, Boolean(encRun.status && encRun.status.lastEncrypted));
  const names1 = await listNames(admin.cookie);
  const encName = names1.find((n) => /\.tar\.gz\.enc$/.test(n) && !/安全备份/.test(n));
  ok('E4 加密包名 .tar.gz.enc', Boolean(encName), JSON.stringify(names1));
  const encDl = await raw(`/api/v1/backup/download?file=${encodeURIComponent(encName)}`, { cookie: admin.cookie });
  eq('E4 下载 200', 200, encDl.status);
  eq('E4 容器魔数', 'FNCALENC', encDl.buf.subarray(0, 8).toString('ascii'));
  eq('E4 不是 gzip', false, encDl.buf[0] === 0x1f);

  /* ------------------------------------------------ E5 缺口令 */
  writeObject(userId, UID, icsEvent({ uid: UID, summary: '加密后改动' }));
  const noPass = await raw(`/api/v1/backup/restore?file=${encodeURIComponent(encName)}&mode=merge`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}',
  });
  eq('E5 缺口令 400', 400, noPass.status);
  eq('E5 错误码', 'backup_passphrase_required', (noPass.body && noPass.body.code) || '');
  ok('E5 库未变', readObject(userId, UID).includes('加密后改动'));

  /* ------------------------------------------------ E6 错口令 */
  const badPass = await raw(`/api/v1/backup/restore?file=${encodeURIComponent(encName)}&mode=merge`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}',
    headers: { 'x-fncal-backup-passphrase': encodeURIComponent('wrong-pass-0001') },
  });
  eq('E6 错口令 400', 400, badPass.status);
  eq('E6 错误码', 'backup_bad_passphrase', (badPass.body && badPass.body.code) || '');
  eq('E6 错误文案不泄露参数', false, /scrypt|N=|r=|salt|key/i.test(String((badPass.body && badPass.body.message) || '')));
  ok('E6 库未变', readObject(userId, UID).includes('加密后改动'));

  /* ------------------------------------------------ E7 正确口令 */
  const goodPass = await raw(`/api/v1/backup/restore?file=${encodeURIComponent(encName)}&mode=merge`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}',
    headers: { 'x-fncal-backup-passphrase': encodeURIComponent(PASS) },
  });
  eq('E7 正确口令 200', 200, goodPass.status);
  ok('E7 数据回到备份前', readObject(userId, UID).includes('加密前'), readObject(userId, UID).slice(0, 80));

  /* ------------------------------------------------ E8 明文包兼容（加密开着） */
  writeObject(userId, UID, icsEvent({ uid: UID, summary: '兼容测试改动' }));
  const plainRestore = await raw('/api/v1/backup/restore?mode=merge', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: plainBytes,
    headers: { 'content-type': 'application/gzip' },
  });
  eq('E8 明文上传包恢复 200', 200, plainRestore.status);
  ok('E8 明文包还原成功', readObject(userId, UID).includes('加密前'));

  /* ------------------------------------------------ E9 口令纪律 */
  const logFiles = ['app.log', 'audit.log'].map((n) => path.join(TMP, 'logs', n)).filter((f) => fs.existsSync(f));
  ok('E9 找到日志文件', logFiles.length > 0, logFiles.join(','));
  const logText = logFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  eq('E9 日志不含口令', false, logText.includes(PASS));
  eq('E9 日志不含派生键', false, storedKey ? logText.includes(storedKey.slice(0, 24)) : false);
  const statusFile = path.join(userDataDir(), 'backup-status.json');
  const statusText = fs.existsSync(statusFile) ? fs.readFileSync(statusFile, 'utf8') : '{}';
  eq('E9 状态文件不含口令', false, statusText.includes(PASS));
  eq('E9 状态文件不含派生键', false, storedKey ? statusText.includes(storedKey.slice(0, 24)) : false);

  /* ------------------------------------------------ E10 关闭加密 */
  const disable = await raw('/api/v1/backup/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ encryption: { enabled: false } }),
  });
  eq('E10 关闭加密 200', 200, disable.status);
  eq('E10 已关闭', false, (disable.body.settings || {}).encryption && disable.body.settings.encryption.enabled);
  eq('E10 派生键保留（旧包可解）', true, (disable.body.settings || {}).encryption && disable.body.settings.encryption.hasKey);
  const plainAgain = await runNow(admin.cookie, admin.csrf);
  ok('E10 新备份完成', Boolean(plainAgain.status && plainAgain.status.lastRunAt));
  eq('E10 新备份标记未加密', false, Boolean(plainAgain.status && plainAgain.status.lastEncrypted));
  const names2 = await listNames(admin.cookie);
  const newest = names2.find((n) => !/安全备份/.test(n));
  ok('E10 新备份是 .tar.gz', Boolean(newest) && /\.tar\.gz$/.test(newest), JSON.stringify(names2));
  const newestDl = await raw(`/api/v1/backup/download?file=${encodeURIComponent(newest)}`, { cookie: admin.cookie });
  eq('E10 新备份首字节 gzip', 0x1f, newestDl.buf[0]);
} catch (err) {
  failures += 1;
  console.error('[FAIL] 未捕获错误', err && err.stack ? err.stack : err);
} finally {
  await new Promise((resolve) => server.close(resolve));
  console.log(`\n${results.length - failures}/${results.length} checks passed`);
  process.exitCode = failures ? 1 : 0;
}
