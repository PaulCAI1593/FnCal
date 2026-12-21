#!/usr/bin/env node
/**
 * 1.0.22（E7 附件上传链接 target_gone 410 单测）：
 *   ① 单次日程：签发链接后删除日程 → 上传回 410 attachment_link_target_gone，不落盘；
 *   ② 重复系列：链接指向「某一次」但该次不是有效实例 → 上传回 410 attachment_link_target_gone；
 *   ③ 重复系列：系列主记录正常时上传仍 201（确认 410 分支不是一律拒绝）。
 *
 * 用法（cwd = code）：node app/test/m1022-e7-target-gone.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-1022-e7');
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
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, text, body: parsed, headers: res.headers };
}

async function callTool(token, name, args = {}) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  const result = body && body.result ? body.result : null;
  const blocks = (result && Array.isArray(result.content)) ? result.content : [];
  const firstText = blocks[0] && blocks[0].type === 'text' ? blocks[0].text : '';
  let payload = null;
  try { payload = JSON.parse(firstText); } catch { payload = null; }
  return { status: res.status, result, blocks, payload };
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

const TEST_DAY = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const TEST_YMD = TEST_DAY.replace(/-/g, '');

function icsEvent({ uid, start = `${TEST_YMD}T010000Z`, end = `${TEST_YMD}T020000Z`, summary = 'E7 单次' }) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${summary}`,
    `DTSTART:${start}`, `DTEND:${end}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function icsSeries({ uid, start = `${TEST_YMD}T010000Z`, summary = 'E7 系列' }) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${summary}`,
    `DTSTART:${start}`, `DTEND:${start.replace('T01', 'T02')}`,
    'RRULE:FREQ=DAILY;COUNT=3',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function writeObject(userId, uid, content, calendarId = 'default') {
  const dir = path.join(TMP, 'calendars', userId, calendarId, 'objects');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${uid}.ics`), content);
}

function linkCsrfOf(html) {
  const text = String(html || '');
  const m = /var linkCsrf = "([^"]+)"/.exec(text) || /name="csrf" value="([^"]+)"/.exec(text);
  return m ? m[1] : '';
}

function uploadViaLink(token, { name, data, csrf = '', rid = '' }) {
  const headers = {
    'content-type': 'text/plain',
    'x-fncal-filename': encodeURIComponent(name),
    'x-fncal-link-csrf': csrf,
  };
  if (rid) headers['x-fncal-recurrence-id'] = String(rid);
  return raw(`/api/v1/upload-links/${encodeURIComponent(token)}/files`, { method: 'POST', body: data, headers });
}

function tokenOf(issued) {
  return String((issued.payload && issued.payload.url) || '').split('/u/a/')[1] || '';
}

const GONE_UID = 'e7-gone-single';
const SERIES_UID = 'e7-series';
const RID_OK = Date.parse(`${TEST_DAY}T01:00:00Z`);
const RID_GONE = RID_OK + 5 * 24 * 60 * 60 * 1000;

try {
  const admin = await login();
  eq('管理员登录成功', 200, 200, admin.body && admin.body.uid ? 200 : 0, JSON.stringify(admin.body || {}).slice(0, 80));
  const userId = admin.body.uid;

  writeObject(userId, GONE_UID, icsEvent({ uid: GONE_UID }));
  writeObject(userId, SERIES_UID, icsSeries({ uid: SERIES_UID }));

  const enable = await raw('/api/v1/ai/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: JSON.stringify({ enabled: true }),
  });
  eq('开启 AI 接口 → 200', 200, enable.status, enable.text.slice(0, 120));

  const cred = await raw('/api/v1/ai/credentials', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: JSON.stringify({
      label: 'E7 上传链接', grants: { default: 'write' }, writeMode: 'direct',
      timeWindow: { pastDays: 7, futureDays: 90 },
    }),
  });
  eq('创建写凭据 → 201', 201, cred.status, cred.text.slice(0, 160));
  const writerTokenMCP = cred.body && cred.body.token;

  /* ---------------- ① 单次日程被删除 → 410 ---------------- */
  const singleIssue = await callTool(writerTokenMCP, 'create_attachment_upload_link', { uid: GONE_UID });
  const singleLink = tokenOf(singleIssue);
  ok('签发单次日程上传链接成功', Boolean(singleLink), singleIssue.payload && singleIssue.payload.url);
  const singlePage = await raw(`/u/a/${encodeURIComponent(singleLink)}`);
  eq('单次上传页 → 200', 200, singlePage.status);
  const singleCsrf = linkCsrfOf(singlePage.text);

  const eventFile = path.join(TMP, 'calendars', userId, 'default', 'objects', `${GONE_UID}.ics`);
  const existedBefore = fs.existsSync(eventFile);
  ok('删除前日程文件存在', existedBefore);
  fs.rmSync(eventFile, { force: true });
  ok('日程文件已删除', !fs.existsSync(eventFile));

  const uploadGone = await uploadViaLink(singleLink, { name: '原件.txt', data: Buffer.from('gone'), csrf: singleCsrf });
  eq('日程已删除上传 → 410', 410, uploadGone.status, uploadGone.text.slice(0, 160));
  eq('错误码 attachment_link_target_gone', 'attachment_link_target_gone', uploadGone.body && uploadGone.body.code);
  ok('中文提示要求重新签发', /重新签发/.test(String((uploadGone.body && uploadGone.body.message) || '')));

  /* ---------------- ② 系列某一次已不存在 → 410 ---------------- */
  const seriesIssue = await callTool(writerTokenMCP, 'create_attachment_upload_link', { uid: SERIES_UID });
  const seriesLink = tokenOf(seriesIssue);
  ok('签发系列主记录上传链接成功', Boolean(seriesLink), seriesIssue.payload && seriesIssue.payload.url);
  const seriesPage = await raw(`/u/a/${encodeURIComponent(seriesLink)}`);
  eq('系列上传页 → 200', 200, seriesPage.status);
  const seriesCsrf = linkCsrfOf(seriesPage.text);

  const uploadMissingOcc = await uploadViaLink(seriesLink, {
    name: '某次.txt', data: Buffer.from('occ-gone'), csrf: seriesCsrf, rid: RID_GONE,
  });
  eq('系列某一次不存在上传 → 410', 410, uploadMissingOcc.status, uploadMissingOcc.text.slice(0, 160));
  eq('系列某一次错误码 attachment_link_target_gone', 'attachment_link_target_gone', uploadMissingOcc.body && uploadMissingOcc.body.code);

  /* ---------------- ③ 系列有效实例 → 201 ---------------- */
  const uploadOk = await uploadViaLink(seriesLink, {
    name: '有效一次.txt', data: Buffer.from('occ-ok'), csrf: seriesCsrf, rid: RID_OK,
  });
  eq('系列有效实例上传 → 201', 201, uploadOk.status, uploadOk.text.slice(0, 160));
  const listed = await callTool(writerTokenMCP, 'list_attachments', { uid: `${SERIES_UID}::${RID_OK}` });
  const items = (listed.payload && listed.payload.items) || [];
  ok('有效实例上传后附件可见', items.length >= 1, `items=${items.length}`);
  const masterList = await callTool(writerTokenMCP, 'list_attachments', { uid: SERIES_UID });
  eq('主记录键上无附件', 0, ((masterList.payload && masterList.payload.items) || []).length);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n[1.0.22 m1022-e7] SUMMARY pass=${results.length - failures} failures=${failures}`);
process.exitCode = failures ? 1 : 0;
