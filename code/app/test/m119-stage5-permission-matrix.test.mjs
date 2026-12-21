#!/usr/bin/env node
/**
 * 1.0.19 阶段 5：共享日历权限矩阵跨入口一致（G2 / G4 / G8 / H1 / H2 / A1 / A3）。
 * 覆盖 REST(KV)、批量(KV POST 数组)、CalDAV(非影子 + 影子路径)、AI/MCP 存储写路径（aiStore.applyChange）。
 * 口径：读写成员不能新建/删除/改系列、只能改已有内容；只读成员不能写。
 *
 * 用法（cwd = code）：node app/test/m119-stage5-permission-matrix.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-119-perm-matrix');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');
const { runWithContext } = await import('../lib/request-context.mjs');

let failures = 0;
let passes = 0;
function record(name, expected, actual, pass, detail = '') {
  if (pass) passes += 1;
  else failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, value, detail = '') => record(name, true, Boolean(value), Boolean(value), detail);

const app = await createApp(resolveConfig(process.env));
const server = http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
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

async function dav(user, pass, method, p, { body = '', depth = null } = {}) {
  const headers = { authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`, 'content-type': 'text/calendar; charset=utf-8' };
  if (depth !== null) headers.depth = String(depth);
  const init = { method, headers };
  if (body && method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') init.body = body;
  const res = await fetch(`${BASE}${p}`, init);
  const text = await res.text();
  return { status: res.status, text };
}

const admin = await login('admin', 'admin-pass-123');
eq('管理员登录', 200, admin.status);
const adminId = (await app.accounts.listPublic()).find((item) => item.role === 'admin').id;

async function mkUser(username, displayName) {
  const mk = await raw('/api/v1/admin/users', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { username, displayName, password: `${username}-pass-12345`, role: 'user' },
  });
  return mk.body.user.id;
}
const aliceId = await mkUser('alice119', '爱丽丝');
const bobId = await mkUser('bob119', '鲍勃');
const carolId = await mkUser('carol119', '卡罗尔');
const alice = await login('alice119', 'alice119-pass-12345');
const bob = await login('bob119', 'bob119-pass-12345');
const carol = await login('carol119', 'carol119-pass-12345');
eq('alice 登录', 200, alice.status);
eq('bob 登录', 200, bob.status);
eq('carol 登录', 200, carol.status);

function ics(uid, title, extra = '') {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal//Test//CN', 'BEGIN:VEVENT',
    `UID:${uid}`, 'DTSTAMP:20261220T000000Z', 'DTSTART:20261220T090000Z', 'DTEND:20261220T100000Z',
    `SUMMARY:${title}`, extra, 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}
const CAL = 'work119';

try {
  ok('alice 建团队日历', await runWithContext({ userId: aliceId }, () => app.store.createCalendar(CAL, { displayName: '团队日历 119' })));
  const invBob = await raw(`/api/v1/calendars/${CAL}/shares`, {
    method: 'POST', cookie: alice.cookie, csrf: alice.csrf, body: { toUserId: bobId, role: 'write' },
  });
  eq('邀请 bob 读写 → 201', 201, invBob.status);
  const accBob = await raw(`/api/v1/shares/invites/${invBob.body.invite.id}/accept`, {
    method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: {},
  });
  eq('bob 接受 → 200', 200, accBob.status);
  const invCarol = await raw(`/api/v1/calendars/${CAL}/shares`, {
    method: 'POST', cookie: alice.cookie, csrf: alice.csrf, body: { toUserId: carolId, role: 'read' },
  });
  await raw(`/api/v1/shares/invites/${invCarol.body.invite.id}/accept`, {
    method: 'POST', cookie: carol.cookie, csrf: carol.csrf, body: {},
  });

  const base = { title: '共享日程 119', start: Date.UTC(2026, 11, 20, 9), end: Date.UTC(2026, 11, 20, 10) };
  const own = await raw(`/api/v1/kv/cal:${CAL}:evt:e1-119`, {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf, body: base,
  });
  eq('发起人建 e1 → 201', 201, own.status);

  /* ------------------------- REST(KV) ------------------------- */
  const restNew = await raw(`/api/v1/kv/cal:${CAL}:evt:bob-new-119`, {
    method: 'PUT', cookie: bob.cookie, csrf: bob.csrf, body: { ...base, title: '成员新建' },
  });
  eq('REST 读写成员新建 → 403', 403, restNew.status);
  eq('REST 新建错误码 shared_create_forbidden', 'shared_create_forbidden', restNew.body && restNew.body.code);

  const restDelete = await raw(`/api/v1/kv/cal:${CAL}:evt:e1-119`, {
    method: 'DELETE', cookie: bob.cookie, csrf: bob.csrf,
  });
  eq('REST 读写成员删除 → 403', 403, restDelete.status);
  eq('REST 删除错误码 delete_owner_only', 'delete_owner_only', restDelete.body && restDelete.body.code);

  const restEdit = await raw(`/api/v1/kv/cal:${CAL}:evt:e1-119`, {
    method: 'PUT', cookie: bob.cookie, csrf: bob.csrf, body: { ...base, title: '成员改标题' },
  });
  eq('REST 读写成员改已有日程 → 200', 200, restEdit.status);

  const restReadEdit = await raw(`/api/v1/kv/cal:${CAL}:evt:e1-119`, {
    method: 'PUT', cookie: carol.cookie, csrf: carol.csrf, body: { ...base, title: '只读改' },
  });
  eq('REST 只读成员改日程 → 403', 403, restReadEdit.status);

  /* ------------------------- 批量(KV POST 数组) ------------------------- */
  const batchNew = await raw('/api/v1/kv', {
    method: 'POST', cookie: bob.cookie, csrf: bob.csrf,
    body: [{ key: `cal:${CAL}:evt:batch-new-119`, value: { ...base, title: '批量新建' } }],
  });
  eq('批量 读写成员新建 → 403', 403, batchNew.status);
  const batchEdit = await raw('/api/v1/kv', {
    method: 'POST', cookie: bob.cookie, csrf: bob.csrf,
    body: [{ key: `cal:${CAL}:evt:e1-119`, value: { ...base, title: '批量改标题' } }],
  });
  eq('批量 读写成员改已有日程 → 200', 200, batchEdit.status);

  /* ------------------------- CalDAV ------------------------- */
  const shadowCal = `${CAL}~${String(aliceId).slice(0, 6)}`;
  const putNew = await dav('bob119', 'bob119-pass-12345', 'PUT', `/calendars/bob119/${CAL}/dav-new-119.ics`, { body: ics('dav-new-119', 'DAV 新建') });
  eq('CalDAV 非影子路径读写成员新建 → 403', 403, putNew.status);
  ok('CalDAV 新建错误码 shared_create_forbidden', putNew.text.includes('shared_create_forbidden'), putNew.text.slice(0, 120));
  const putNewShadow = await dav('bob119', 'bob119-pass-12345', 'PUT', `/calendars/bob119/${shadowCal}/dav-new2-119.ics`, { body: ics('dav-new2-119', 'DAV 影子新建') });
  eq('CalDAV 影子路径读写成员新建 → 403', 403, putNewShadow.status);

  const putEdit = await dav('bob119', 'bob119-pass-12345', 'PUT', `/calendars/bob119/${CAL}/e1-119.ics`, { body: ics('e1-119', 'DAV 改标题') });
  ok('CalDAV 非影子路径读写成员改已有日程 → 201/204', [201, 204].includes(putEdit.status), String(putEdit.status));

  const putRule = await dav('bob119', 'bob119-pass-12345', 'PUT', `/calendars/bob119/${CAL}/e1-119.ics`, {
    body: ics('e1-119', 'DAV 改系列', 'RRULE:FREQ=DAILY;COUNT=3'),
  });
  eq('CalDAV 读写成员改重复规则 → 403', 403, putRule.status);
  ok('CalDAV 改系列错误码 recurrence_owner_only', putRule.text.includes('recurrence_owner_only'), putRule.text.slice(0, 120));

  const delDav = await dav('bob119', 'bob119-pass-12345', 'DELETE', `/calendars/bob119/${CAL}/e1-119.ics`);
  eq('CalDAV 读写成员删除 → 403', 403, delDav.status);
  ok('CalDAV 删除错误码 delete_owner_only', delDav.text.includes('delete_owner_only'), delDav.text.slice(0, 120));

  const moveDav = await dav('bob119', 'bob119-pass-12345', 'MOVE', `/calendars/bob119/${CAL}/e1-119.ics`, {
    body: '', depth: null,
  });
  ok('CalDAV 读写成员 MOVE（缺 Destination）被拒 4xx', moveDav.status >= 400 && moveDav.status < 500, String(moveDav.status));

  const propfindCal = await dav('bob119', 'bob119-pass-12345', 'PROPFIND', `/calendars/bob119/${CAL}/`, { depth: 0 });
  eq('CalDAV 读写成员 PROPFIND 集合 → 207', 207, propfindCal.status);

  /* ------------------------- AI / MCP 存储写路径 ------------------------- */
  const { createAiStore } = await import('../lib/ai-store.mjs');
  const aiStore = createAiStore({ store: app.store, accounts: app.accounts, varDir: app.config.varDir, logger: app.logger });
  async function aiApply(input) {
    try {
      const result = await runWithContext({ userId: bobId }, () => aiStore.applyChange(bobId, input));
      return { ok: true, result };
    } catch (err) {
      return { ok: false, code: err.code, reason: err.reason, status: err.status, message: err.message };
    }
  }
  const aiCreate = await aiApply({ action: 'create', calendarId: CAL, uid: 'ai-new-119', ics: ics('ai-new-119', 'AI 新建'), source: 'mcp' });
  ok('AI/MCP 读写成员新建被拒', !aiCreate.ok && aiCreate.reason === 'shared-create-forbidden', JSON.stringify(aiCreate));

  const aiDelete = await aiApply({ action: 'delete', calendarId: CAL, uid: 'e1-119', source: 'mcp' });
  ok('AI/MCP 读写成员删除被拒', !aiDelete.ok && aiDelete.reason === 'shared-delete-forbidden', JSON.stringify(aiDelete));

  const aiEdit = await aiApply({ action: 'update', calendarId: CAL, uid: 'e1-119', ics: ics('e1-119', 'AI 改标题'), source: 'mcp' });
  ok('AI/MCP 读写成员改已有内容成功', aiEdit.ok && Boolean(aiEdit.result && aiEdit.result.etag), JSON.stringify(aiEdit));

  const aiRule = await aiApply({ action: 'update', calendarId: CAL, uid: 'e1-119', ics: ics('e1-119', 'AI 改系列', 'RRULE:FREQ=DAILY;COUNT=3'), source: 'mcp' });
  ok('AI/MCP 读写成员改重复规则被拒', !aiRule.ok && aiRule.reason === 'recurrence_owner_only', JSON.stringify(aiRule));
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`SUMMARY pass=${passes} failures=${failures}`);
process.exitCode = failures ? 1 : 0;
