#!/usr/bin/env node
/**
 * 1.0.22（E6 管理员解锁审计可查）测试：
 *   ① 管理员登录后 POST /api/v1/admin/security/unlock → 200 ok=true；
 *   ② GET /api/v1/admin/security/audit 立即能查到 event=security-unlock 记录；
 *   ③ 响应同时提供 records 与 entries 两个同内容数组（兼容按 entries 读取的调用方）；
 *   ④ 审计记录写入 audit.log（JSON Lines），含 actor=admin、username、ip；
 *   ⑤ 审计响应不含专用密码/私钥原文（沿用既有口径的轻量检查）。
 *
 * 用法（cwd = code）：node app/test/m1022-e6-unlock-audit.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-1022-e6');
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

const config = resolveConfig(process.env);
const app = await createApp(config);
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
  eq('管理员登录成功', 200, admin.status, admin.body && admin.body.message);

  const unlock = await raw('/api/v1/admin/security/unlock', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { username: 'e6-unlock-target', ip: '127.0.0.99' },
  });
  eq('POST /unlock → 200', 200, unlock.status, unlock.text.slice(0, 160));
  eq('响应 ok=true', true, unlock.body && unlock.body.ok);

  const audit = await raw('/api/v1/admin/security/audit?limit=50', { cookie: admin.cookie });
  eq('GET /audit → 200', 200, audit.status, audit.text.slice(0, 160));
  eq('响应 ok=true', true, audit.body && audit.body.ok);
  const records = (audit.body && audit.body.records) || [];
  const entries = (audit.body && audit.body.entries) || [];
  ok('响应含 records 数组且非空', Array.isArray(records) && records.length > 0, `len=${records.length}`);
  ok('响应含 entries 数组且与 records 等长', Array.isArray(audit.body && audit.body.entries) && entries.length === records.length, `entries=${entries.length} records=${records.length}`);

  const record = records.find((item) => item && item.event === 'security-unlock');
  ok('records 含 event=security-unlock 记录', Boolean(record), JSON.stringify(records.slice(0, 3)));
  eq('记录 type=security', 'security', record && record.type);
  eq('记录 actor=admin', 'admin', record && record.actor);
  eq('记录 username=e6-unlock-target', 'e6-unlock-target', record && record.username);
  eq('记录 ip=127.0.0.99', '127.0.0.99', record && record.ip);
  ok('记录带 ts 时间戳', Boolean(record && typeof record.ts === 'string' && !Number.isNaN(Date.parse(record.ts))), String(record && record.ts));
  ok('entries 中含 security-unlock（按 entries 读取口径）', entries.some((item) => item && item.event === 'security-unlock'));

  const auditFile = config.auditFile;
  ok('auditFile 位于本轮临时目录内', typeof auditFile === 'string' && auditFile.startsWith(TMP), String(auditFile));
  const text = fs.readFileSync(auditFile, 'utf8');
  const lines = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  ok('audit.log 含 security-unlock 行', lines.some((item) => item.event === 'security-unlock' && item.username === 'e6-unlock-target'));

  const dump = JSON.stringify(audit.body);
  ok('审计响应不含私钥原文', !dump.includes('PRIVATE KEY'));
  ok('审计响应不含 admin 口令', !dump.includes('admin-pass-123'));
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n[1.0.22 m1022-e6] SUMMARY pass=${results.length - failures} failures=${failures}`);
process.exitCode = failures ? 1 : 0;
