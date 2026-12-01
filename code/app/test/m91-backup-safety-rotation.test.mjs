#!/usr/bin/env node
/**
 * 0.9.11（P7 H1/H2）：恢复前安全备份的轮换与命名。
 *
 * 覆盖：
 *   H1-a 连续恢复 3 次后，安全备份只剩最近 1 份。
 *   H1-b 正常备份仍按 retention 轮换（retention=2 连跑 3 次只剩 2 份）。
 *   H1-c 安全备份的清理不误删正常备份。
 *   H2-a 安全备份名里 userId 只出现一次。
 *   H2-b 名字以 `FnCal-安全备份-` 开头、带时间戳后缀，仍能被识别。
 *
 * 跑法（cwd 必须是 `code`）：
 *   node app/test/m91-backup-safety-rotation.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0911-safety-${process.pid}`);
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

function icsEvent({ uid, start = '20261201T010000Z', summary = '安全备份测试' }) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${summary}`,
    `DTSTART:${start}`, `DTEND:${start.replace('T01', 'T02')}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function writeObject(userId, uid, content, calendarId = 'default') {
  const dir = path.join(TMP, 'calendars', userId, calendarId, 'objects');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${uid}.ics`), content);
}

async function waitRun(cookie, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await raw('/api/v1/backup/status', { cookie });
    const status = (st.body && st.body.status) || {};
    if (!status.running && status.lastRunAt) return status;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

async function runNow(cookie, csrf) {
  const res = await raw('/api/v1/backup/run', { method: 'POST', cookie, csrf, body: '{}' });
  return { res, status: await waitRun(cookie) };
}

async function listNames(cookie) {
  const res = await raw('/api/v1/backup/list', { cookie });
  return ((res.body && res.body.items) || []).map((item) => item.name);
}

// 0.9.16 B12（派单 m01933）：安全备份新名以 `-safety.tar.gz` 结尾；旧 `FnCal-安全备份-` 前缀仍算。
const isSafety = (name) => /-safety\.tar\.gz(?:\.enc)?$/.test(name) || /^FnCal-安全备份-/.test(name);
const isNormal = (name) => /^FnCal-(?:backup-|备份-)/.test(name) && !isSafety(name);

const UID = 's91-safety';
let admin;
let userId;

try {
  admin = await login();
  userId = admin.body.uid;
  writeObject(userId, UID, icsEvent({ uid: UID, summary: '安全备份前' }));

  // retention=2：正常备份连跑 3 次后应只剩 2 份。
  await raw('/api/v1/backup/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({ scope: { settings: true, calendars: true, attachments: false }, retention: 2 }),
  });

  // 文件名精确到秒：隔开 1.1 s，确保三次是三个不同文件。
  const runs = [];
  for (let i = 0; i < 3; i += 1) {
    if (i) await new Promise((r) => setTimeout(r, 1100));
    runs.push(await runNow(admin.cookie, admin.csrf));
  }
  eq('H1-b 三次立即备份都成功', 3, runs.filter((run) => run.res.status >= 200 && run.res.status < 300).length, JSON.stringify(runs.map((run) => run.res.status)));
  const afterRuns = await listNames(admin.cookie);
  eq('H1-b 正常备份按 retention 只留 2 份', 2, afterRuns.filter(isNormal).length);
  eq('H1-b 此时还没有安全备份', 0, afterRuns.filter(isSafety).length);

  const normalName = afterRuns.filter(isNormal)[0];
  ok('H1-b 取到普通备份文件名', Boolean(normalName), normalName);
  const normalBefore = afterRuns.filter(isNormal).length;

  // 连续恢复 3 次：每次恢复前都会写一份安全备份。
  for (let i = 0; i < 3; i += 1) {
    // 安全备份名精确到秒：隔开 1.1 s，确保三次恢复写出三个不同文件（否则同名覆盖，测不到轮换）。
    if (i) await new Promise((r) => setTimeout(r, 1100));
    const restore = await raw(`/api/v1/backup/restore?file=${encodeURIComponent(normalName)}&mode=merge`, {
      method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: '{}',
    });
    eq(`H1-a 第 ${i + 1} 次恢复 200`, 200, restore.status, restore.text.slice(0, 160));
  }

  const afterRestores = await listNames(admin.cookie);
  const safety = afterRestores.filter(isSafety);
  eq('H1-a 三次恢复后安全备份只剩 1 份', 1, safety.length, JSON.stringify(afterRestores));
  eq('H1-c 正常备份没有被安全备份清理误删', normalBefore, afterRestores.filter(isNormal).length);

  const name = safety[0] || '';
  const owner = String(userId);
  // 0.9.16 B12：文件名不再回落 userId（uuid）；测试环境没有账号名时用 `user`。
  eq('H2-a 名字里不含 userId', 0, name.split(owner).length - 1, name);
  ok('H2-b 新前缀 + safety 后缀', /^FnCal-backup-.+-\d{8}-\d{6}-safety\.tar\.gz(\.enc)?$/.test(name), name);
  ok('H2-b 带用户名段', /^FnCal-backup-[^-][^/]*?-\d{8}-\d{6}-safety/.test(name), name);
  const ownerName = name.slice('FnCal-backup-'.length, name.lastIndexOf('-', name.lastIndexOf('-') - 1));
  ok('H2-b 不再重复 `<owner>-<owner>`', !name.includes(`${ownerName}-${ownerName}`), name);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
}

const pass = results.filter((item) => item.pass).length;
const fail = results.length - pass;
console.log(`SUMMARY: pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
