#!/usr/bin/env node
/**
 * 1.0.19 阶段 1：共享日历上的服务端权限判定（kv 路径 A1 / G2 / G4 / H1）。
 *
 * 覆盖：
 *   A1  读写档成员删除共享日历里的日程 → 403 delete_owner_only（以前 404）；
 *       只读档 → 403 role_read；发起人删除 → 200；
 *   G2  读写档成员不能新建 → 403 shared_create_forbidden；
 *   H1  读写档成员改重复规则 → 403 recurrence_owner_only；只改标题 → 200；
 *   G4  读写档成员改参与者 / 换日历 → 403。
 *
 * 用法（cwd = code）：node app/test/m111-shared-write-guards.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-111-share');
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
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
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

const admin = await login('admin', 'admin-pass-123');
eq('管理员登录', 200, admin.status);

const mk = await raw('/api/v1/admin/users', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { username: 'bob111', displayName: '鲍勃', password: 'bob111-pass-12345', role: 'user' },
});
eq('创建用户 bob111', 201, mk.status);
const bob = mk.body && mk.body.user;
const bSession = await login('bob111', 'bob111-pass-12345');
eq('bob111 登录', 200, bSession.status);

const created = await raw('/api/v1/calendars', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { displayName: '团队共享111', color: '#3272d9' },
});
eq('A 建日历', 201, created.status);
const calId = created.body && created.body.calendar && created.body.calendar.id;

const day = Date.UTC(2026, 7, 2, 1);
const dayEnd = Date.UTC(2026, 7, 2, 2);
const putEvent = await raw(`/api/v1/kv/cal:${calId}:evt:e1`, {
  method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
  body: { title: '共享事件', start: day, end: dayEnd },
});
eq('A 写事件 e1', 201, putEvent.status);

const putSeries = await raw(`/api/v1/kv/cal:${calId}:evt:s1`, {
  method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
  body: { title: '每周例会', start: day, end: dayEnd, recurrence: { freq: 'weekly', interval: 1, byWeekday: [4] } },
});
eq('A 写重复系列 s1', 201, putSeries.status);

const invite = await raw(`/api/v1/calendars/${calId}/shares`, {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { toUserId: bob.id, role: 'read' },
});
eq('A 邀 B 只读 → 201', 201, invite.status);
const inbox = await raw('/api/v1/shares/invites', { cookie: bSession.cookie });
const inviteId = inbox.body && inbox.body.invites && inbox.body.invites[0] && inbox.body.invites[0].id;
const accept = await raw(`/api/v1/shares/invites/${inviteId}/accept`, {
  method: 'POST', cookie: bSession.cookie, csrf: bSession.csrf, body: {},
});
eq('B 接受 → 200', 200, accept.status);

/* ---------------------------------------- 只读档 */
const delRead = await raw(`/api/v1/kv/cal:${calId}:evt:e1`, {
  method: 'DELETE', cookie: bSession.cookie, csrf: bSession.csrf,
});
eq('A1 只读档删除 → 403', 403, delRead.status);
eq('A1 只读档错误码 role_read', 'role_read', delRead.body && delRead.body.code);

/* ---------------------------------------- 提到读写 */
const toWrite = await raw(`/api/v1/calendars/${calId}/shares/${bob.id}`, {
  method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf, body: { role: 'write' },
});
eq('A 提 B 到 write → 200', 200, toWrite.status);

const delWrite = await raw(`/api/v1/kv/cal:${calId}:evt:e1`, {
  method: 'DELETE', cookie: bSession.cookie, csrf: bSession.csrf,
});
eq('A1 读写档删除 → 403', 403, delWrite.status);
eq('A1 读写档错误码 delete_owner_only', 'delete_owner_only', delWrite.body && delWrite.body.code);

const still = await raw(`/api/v1/kv/cal:${calId}:evt:e1`, { cookie: admin.cookie });
eq('A1 删除被拒后事件仍在 → 200', 200, still.status);
eq('A1 标题未变', '共享事件', still.body && still.body.value && still.body.value.title);

const createByWrite = await raw(`/api/v1/kv/cal:${calId}:evt:new-1`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: 'B 新建', start: day, end: dayEnd },
});
eq('G2 读写档新建 → 403', 403, createByWrite.status);
eq('G2 错误码 shared_create_forbidden', 'shared_create_forbidden', createByWrite.body && createByWrite.body.code);

const editTitle = await raw(`/api/v1/kv/cal:${calId}:evt:e1`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: 'B 改标题', start: day, end: dayEnd },
});
eq('读写档只改标题 → 200', 200, editTitle.status);

/* ---------------------------------------- H1 重复规则 */
const changeRule = await raw(`/api/v1/kv/cal:${calId}:evt:s1`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: '每周例会', start: day, end: dayEnd, recurrence: { freq: 'daily', interval: 1 } },
});
eq('H1 读写档改重复规则 → 403', 403, changeRule.status);
eq('H1 错误码 recurrence_owner_only', 'recurrence_owner_only', changeRule.body && changeRule.body.code);

const keepRule = await raw(`/api/v1/kv/cal:${calId}:evt:s1`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: '每周例会（改标题）', start: day, end: dayEnd, recurrence: { freq: 'weekly', interval: 1, byWeekday: [4] } },
});
eq('H1 重复规则不变、只改标题 → 200', 200, keepRule.status);

/* ---------------------------------------- G4 参与者 / 换日历 */
const changeParticipants = await raw(`/api/v1/kv/cal:${calId}:evt:e1`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: {
    title: 'B 改标题', start: day, end: dayEnd,
    participants: [{ uid: 'someone', name: '外部', email: 'x@example.com' }],
  },
});
eq('G4 读写档改参与者 → 403', 403, changeParticipants.status);
eq('G4 错误码 participants_owner_only', 'participants_owner_only', changeParticipants.body && changeParticipants.body.code);

const moveCal = await raw(`/api/v1/kv/cal:${calId}:evt:e1`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: 'B 改标题', start: day, end: dayEnd, calendarId: 'default' },
});
eq('G4 读写档换日历 → 403', 403, moveCal.status);
eq('G4 错误码 shared_calendar_move', 'shared_calendar_move', moveCal.body && moveCal.body.code);

/* ---------------------------------------- 发起人删除放行 */
const delOwner = await raw(`/api/v1/kv/cal:${calId}:evt:e1`, {
  method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
});
eq('A1 发起人删除 → 200', 200, delOwner.status);
const gone = await raw(`/api/v1/kv/cal:${calId}:evt:e1`, { cookie: admin.cookie });
eq('A1 发起人删除后 GET → 404', 404, gone.status);

const passed = results.length - failures;
console.log(`\nSUMMARY checks=${results.length} failed=${failures} passed=${passed}`);

await new Promise((resolve) => server.close(resolve));
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* Windows 上偶尔锁文件，留待清理 */
}
if (failures > 0) process.exitCode = 1;
