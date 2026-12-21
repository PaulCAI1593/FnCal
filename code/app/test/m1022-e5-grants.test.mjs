#!/usr/bin/env node
/**
 * 1.0.22（E5 凭据 grants 非法档位 400）测试：
 *   ① POST /api/v1/ai/credentials 的 grants 值非法（rw / admin / 数字）→ 400，
 *      body.code=invalid、field=grants、fields.grants 有说明；不落盘；
 *   ② 合法三档 hidden / read / write → 201 并原样落盘；
 *   ③ PATCH 非法 grants → 400 且旧 grants 保持不变；PATCH 合法档位 → 200；
 *   ④ 未知日历 ID 仍 400（既有行为）；
 *   ⑤ 旧凭据文件里的非法档位读取时仍按 hidden 兜底（normalizeGrantLevel 保留）。
 *
 * 用法（cwd = code）：node app/test/m1022-e5-grants.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-1022-e5');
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
const ok = (name, value, detail = '') => record(name, true, Boolean(value), Boolean(value), detail);

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function raw(p, { method = 'GET', body = undefined, cookie = '', csrf = '', headers = {} } = {}) {
  const init = { method, redirect: 'manual', headers: { ...headers } };
  if (cookie) init.headers.cookie = cookie;
  if (csrf) init.headers['x-csrf-token'] = csrf;
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${p}`, init);
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, text, body: parsed };
}

async function login(username, password) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  const cookies = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
  return { status: res.status, body, cookie: cookies, csrf: body.csrf || '' };
}

try {
  const admin = await login('admin', 'admin-pass-123');
  eq('管理员登录成功', 200, admin.status);
  const userId = admin.body.uid;
  const credFile = path.join(TMP, 'calendars', userId, '.data', 'ai-credentials.json');

  const cal = await raw('/api/v1/calendars', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { displayName: 'E5 日历', color: '#4f7cff' },
  });
  eq('创建测试日历 → 201', 201, cal.status, cal.text.slice(0, 160));
  const calId = cal.body && cal.body.calendar && cal.body.calendar.id;
  ok('测试日历 id 非空', Boolean(calId));

  const creds = (res) => (res.body && res.body.credentials) || [res.body && res.body.credential].filter(Boolean);

  /* ---------------- ① POST 非法 grants ---------------- */
  for (const [label, badLevel] of [['rw', 'rw'], ['admin', 'admin'], ['数字', 1], ['null', null]]) {
    const res = await raw('/api/v1/ai/credentials', {
      method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
      body: { label: `E5 非法-${label}`, grants: { [calId]: badLevel } },
    });
    eq(`POST grants=${label} → 400`, 400, res.status, res.text.slice(0, 160));
    eq(`POST grants=${label} code=invalid`, 'invalid', res.body && res.body.code);
    eq(`POST grants=${label} field=grants`, 'grants', res.body && res.body.field);
    ok(`POST grants=${label} fields.grants 有说明`, Boolean(res.body && res.body.fields && res.body.fields.grants), String(res.body && res.body.fields && res.body.fields.grants));
  }

  const afterBad = await raw('/api/v1/ai/credentials', { cookie: admin.cookie });
  eq('非法 POST 后凭据列表为空（未落盘）', 200, afterBad.status);
  eq('非法 POST 后 credentials 长度为 0', 0, ((afterBad.body && afterBad.body.credentials) || []).length);

  /* ---------------- ② POST 合法三档 ---------------- */
  for (const level of ['hidden', 'read', 'write']) {
    const res = await raw('/api/v1/ai/credentials', {
      method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
      body: { label: `E5 合法-${level}`, grants: { [calId]: level } },
    });
    eq(`POST grants=${level} → 201`, 201, res.status, res.text.slice(0, 160));
    const saved = res.body && res.body.credential;
    eq(`POST grants=${level} 落盘为 ${level}`, level, saved && saved.grants && saved.grants[calId]);
    ok(`POST grants=${level} 返回明文 token`, Boolean(res.body && res.body.token));
  }

  const fileAfterCreate = JSON.parse(fs.readFileSync(credFile, 'utf8'));
  const levels = fileAfterCreate.credentials.map((item) => item.grants[calId]).sort();
  eq('凭据文件落盘三档', 'hidden,read,write', levels.join(','));
  const targetId = fileAfterCreate.credentials.find((item) => item.grants[calId] === 'read').id;

  /* ---------------- ③ PATCH 非法 / 合法 ---------------- */
  for (const badLevel of ['rw', 'HIDDEN', '']) {
    const res = await raw(`/api/v1/ai/credentials/${targetId}`, {
      method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf,
      body: { grants: { [calId]: badLevel } },
    });
    eq(`PATCH grants=${JSON.stringify(badLevel)} → 400`, 400, res.status, res.text.slice(0, 160));
    eq(`PATCH grants=${JSON.stringify(badLevel)} code=invalid`, 'invalid', res.body && res.body.code);
    ok(`PATCH grants=${JSON.stringify(badLevel)} fields.grants 有说明`, Boolean(res.body && res.body.fields && res.body.fields.grants));
  }
  const fileAfterBadPatch = JSON.parse(fs.readFileSync(credFile, 'utf8'));
  const untouched = fileAfterBadPatch.credentials.find((item) => item.id === targetId);
  eq('PATCH 非法后旧 grants 保持 read', 'read', untouched && untouched.grants && untouched.grants[calId]);

  const goodPatch = await raw(`/api/v1/ai/credentials/${targetId}`, {
    method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf,
    body: { grants: { [calId]: 'write' } },
  });
  eq('PATCH grants=write → 200', 200, goodPatch.status, goodPatch.text.slice(0, 160));
  eq('PATCH 后 grants=write', 'write', goodPatch.body && goodPatch.body.credential && goodPatch.body.credential.grants && goodPatch.body.credential.grants[calId]);

  /* ---------------- ④ 未知日历 ID 仍 400 ---------------- */
  const unknown = await raw('/api/v1/ai/credentials', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { label: 'E5 未知日历', grants: { 'no-such-calendar': 'read' } },
  });
  eq('POST 未知日历 ID → 400', 400, unknown.status, unknown.text.slice(0, 160));
  eq('未知日历 ID field=grants', 'grants', unknown.body && unknown.body.field);

  /* ---------------- ⑤ 旧凭据非法档位读取兜底 ---------------- */
  const rawFile = JSON.parse(fs.readFileSync(credFile, 'utf8'));
  const legacy = rawFile.credentials.find((item) => item.id === targetId);
  legacy.grants[calId] = 'rw';
  fs.writeFileSync(credFile, JSON.stringify(rawFile, null, 2));
  const listed = await raw('/api/v1/ai/credentials', { cookie: admin.cookie });
  eq('旧凭据含非法档位仍可读取 → 200', 200, listed.status, listed.text.slice(0, 160));
  const legacyView = creds(listed).find((item) => item.id === targetId);
  eq('旧凭据非法档位读取按 hidden 兜底', 'hidden', legacyView && legacyView.grants && legacyView.grants[calId]);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n[1.0.22 m1022-e5] SUMMARY pass=${results.length - failures} failures=${failures}`);
process.exitCode = failures ? 1 : 0;
