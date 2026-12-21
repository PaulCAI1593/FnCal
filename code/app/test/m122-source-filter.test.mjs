#!/usr/bin/env node
/**
 * 1.0.22：MCP list_events / list_tasks 新增 source 筛选（personal / shared）。
 *
 * 覆盖：
 *   ① shared：共享日历（成员侧）、个人日历里带其他本地账号参与人（accepted / needs-action）；
 *   ② personal：无其他本地账号参与人、declined、外部邮箱、无 uid 灰名、只有自己 uid；
 *   ③ 与 q / calendar 取交集；
 *   ④ list_tasks 按所在日历判定，个人任务在 personal、不在 shared；
 *   ⑤ 非法 source 值返回 JSON-RPC -32602，data.field = "source"。
 *
 * 用法（cwd = code）：node app/test/m122-source-filter.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-1022-source');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');
const { runWithContext } = await import('../lib/request-context.mjs');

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

async function callTool(token, name, args = {}) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  const result = body && body.result ? body.result : null;
  const toolText = result && result.content && result.content[0] ? result.content[0].text : '';
  let payload = null;
  try { payload = JSON.parse(toolText); } catch { payload = null; }
  return { status: res.status, body, result, toolText, payload };
}

const NOW = Date.now();
const DAY_MS = 24 * 60 * 60 * 1000;
const isoAt = (ms) => new Date(ms).toISOString();
const RANGE = { from: isoAt(NOW - DAY_MS), to: isoAt(NOW + 10 * DAY_MS) };
const listEvents = (token, extra = {}) => callTool(token, 'list_events', { ...RANGE, ...extra });
const listTasks = (token, extra = {}) => callTool(token, 'list_tasks', { ...RANGE, ...extra });
const uidOf = (res, key) => ((res.payload && res.payload[key]) || []).map((row) => row.uid).sort().join(',');

try {
  const admin = await login('admin', 'admin-pass-123');
  eq('管理员登录成功', 200, admin.status);
  const adminId = admin.body.uid;

  const enabled = await raw('/api/v1/ai/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { enabled: true },
  });
  eq('开启 AI（MCP）→ 200', 200, enabled.status);

  async function mkUser(username, displayName) {
    const mk = await raw('/api/v1/admin/users', {
      method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
      body: { username, displayName, password: `${username}-pass-12345`, role: 'user' },
    });
    return mk.body && mk.body.user && mk.body.user.id;
  }
  const bobId = await mkUser('bob122', '鲍勃');
  const carolId = await mkUser('carol122', '卡罗尔');
  ok('创建 bob122', bobId);
  ok('创建 carol122', carolId);
  const bob = await login('bob122', 'bob122-pass-12345');
  eq('bob122 登录', 200, bob.status);

  /* ---------------- 共享日历：bob 建日历 → 邀请 admin → admin 接受 ---------------- */
  const bobCal = await raw('/api/v1/calendars', {
    method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: { displayName: '鲍勃共享日历', color: '#2fa66b' },
  });
  eq('bob 建日历 → 201', 201, bobCal.status, bobCal.text.slice(0, 120));
  const bobCalId = bobCal.body?.calendar?.id || bobCal.body?.id || '';
  ok('bob 日历有 id', Boolean(bobCalId), bobCalId);
  const inv = await raw(`/api/v1/calendars/${bobCalId}/shares`, {
    method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: { toUserId: adminId, role: 'write' },
  });
  eq('bob 邀请 admin → 201', 201, inv.status, inv.text.slice(0, 120));
  const invId = inv.body?.invite?.id || '';
  const acc = await raw(`/api/v1/shares/invites/${invId}/accept`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: {},
  });
  eq('admin 接受共享日历 → 200', 200, acc.status, acc.text.slice(0, 120));

  /* ---------------- 发起人侧共享日历：admin 建日历 → 邀请 carol → carol 接受 ---------------- */
  const adminCal = await raw('/api/v1/calendars', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { displayName: '管理员发起共享日历', color: '#c25e00' },
  });
  eq('admin 建日历 → 201', 201, adminCal.status, adminCal.text.slice(0, 120));
  const adminCalId = adminCal.body?.calendar?.id || adminCal.body?.id || '';
  ok('admin 日历有 id', Boolean(adminCalId), adminCalId);
  const inv2 = await raw(`/api/v1/calendars/${adminCalId}/shares`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { toUserId: carolId, role: 'read' },
  });
  eq('admin 邀请 carol → 201', 201, inv2.status, inv2.text.slice(0, 120));
  const inv2Id = inv2.body?.invite?.id || '';
  const carol = await login('carol122', 'carol122-pass-12345');
  eq('carol122 登录', 200, carol.status);
  const acc2 = await raw(`/api/v1/shares/invites/${inv2Id}/accept`, {
    method: 'POST', cookie: carol.cookie, csrf: carol.csrf, body: {},
  });
  eq('carol 接受共享日历 → 200', 200, acc2.status, acc2.text.slice(0, 120));

  /* ---------------- 任务的 vtodo 日历 ---------------- */
  const taskCalId = 'tasks122';
  {
    const dir = path.join(TMP, 'calendars', adminId, taskCalId);
    fs.mkdirSync(path.join(dir, 'objects'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      id: taskCalId, displayName: '来源任务', color: '#3171e0', ctag: 0,
      syncUuid: `test-${taskCalId}-${Date.now()}`, tombstones: [], type: 'vtodo',
      order: 9, visible: true, davAccess: 'rw',
    }, null, 2));
  }

  const credBody = {
    label: '1.0.22 来源筛选',
    grants: { default: 'write', [taskCalId]: 'write', [bobCalId]: 'write', [adminCalId]: 'write' },
    writeMode: 'direct',
    timeWindow: { pastDays: null, futureDays: null },
  };
  const cred = await raw('/api/v1/ai/credentials', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: credBody,
  });
  eq('签发 MCP 凭据 → 201', 201, cred.status, cred.text.slice(0, 120));
  const token = cred.body && cred.body.token;
  ok('凭据 token 已签发', Boolean(token));

  /* ---------------- 准备事件 ---------------- */
  const start = NOW + 3600 * 1000;
  const end = start + 3600 * 1000;
  async function putEvent(calId, uid, body, who = admin) {
    const res = await raw(`/api/v1/kv/cal:${calId}:evt:${uid}`, {
      method: 'PUT', cookie: who.cookie, csrf: who.csrf, body: { start, end, ...body },
    });
    eq(`建事件 ${uid} → 201`, 201, res.status, res.text.slice(0, 120));
  }
  await putEvent('default', 'p-plain', { title: '纯个人 来源' });
  await putEvent('default', 'p-accepted', {
    title: '已接受 共享', organizer: { uid: adminId, name: '管理员' },
    guests: [{ uid: bobId, name: '鲍勃', email: '', role: 'write', status: 'accepted' }],
  });
  await putEvent('default', 'p-pending', {
    title: '待确认 共享', organizer: { uid: adminId, name: '管理员' },
    guests: [{ uid: bobId, name: '鲍勃', email: '', role: 'read', status: 'needs-action' }],
  });
  await putEvent('default', 'p-declined', {
    title: '已拒绝 来源', organizer: { uid: adminId, name: '管理员' },
    guests: [{ uid: bobId, name: '鲍勃', email: '', role: 'read', status: 'declined' }],
  });
  await putEvent('default', 'p-email', {
    title: '外部邮箱 来源',
    guests: [{ email: 'guest@example.com', name: '外部', role: 'read', status: 'accepted' }],
  });
  await putEvent('default', 'p-gray', {
    title: '灰名 来源', guests: [{ name: '访客', role: 'read', status: 'accepted' }],
  });
  await putEvent('default', 'p-self', {
    title: '只有自己 来源', organizer: { uid: adminId, name: '管理员' },
    guests: [{ uid: adminId, name: '管理员', email: '', role: 'write', status: 'accepted' }],
  });
  await putEvent(bobCalId, 'p-sharedcal', { title: '共享日历事件 来源' }, bob);
  await putEvent(adminCalId, 'a-sharedcal', { title: '发起人共享日历事件 来源' });

  /* ---------------- 准备任务 ---------------- */
  const taskCred = await callTool(token, 'create_task', {
    calendarId: taskCalId, uid: 'tk-personal', title: '个人任务 来源', due: isoAt(NOW + 2 * 3600 * 1000),
  });
  eq('建个人任务 → applied', true, taskCred.payload && taskCred.payload.applied, taskCred.toolText.slice(0, 160));

  /* ---------------- ① 全部 / 共享 / 个人 ---------------- */
  const all = await listEvents(token);
  eq('list_events 不带 source 返回全部 9 条', 9, all.payload && all.payload.total, all.toolText.slice(0, 160));
  const shared = await listEvents(token, { source: 'shared' });
  eq('list_events source=shared → 4 条（已接受、待确认、成员侧与发起人侧共享日历）',
    'a-sharedcal,p-accepted,p-pending,p-sharedcal', uidOf(shared, 'events'), shared.toolText.slice(0, 160));
  const personal = await listEvents(token, { source: 'personal' });
  eq('list_events source=personal → 5 条（纯个人、已拒绝、外部邮箱、灰名、只有自己）',
    'p-declined,p-email,p-gray,p-plain,p-self', uidOf(personal, 'events'), personal.toolText.slice(0, 160));
  const empty = await listEvents(token, { source: '' });
  eq('source 空串 = 全部 9 条', 9, empty.payload && empty.payload.total);

  /* ---------------- ② 与 q / calendar 取交集 ---------------- */
  const withQ = await listEvents(token, { source: 'shared', q: '已接受' });
  eq('source=shared + q=已接受 → 仅 p-accepted', 'p-accepted', uidOf(withQ, 'events'), withQ.toolText.slice(0, 160));
  const personalOnly = await listEvents(token, { source: 'shared', calendar: 'default' });
  eq('source=shared + calendar=default → 个人日历里的 2 条共享日程', 'p-accepted,p-pending', uidOf(personalOnly, 'events'));
  const sharedCalOnly = await listEvents(token, { source: 'personal', calendar: bobCalId });
  eq('source=personal + calendar=共享日历 → 空', 0, sharedCalOnly.payload && sharedCalOnly.payload.total);
  const sharedCalEvents = await listEvents(token, { source: 'shared', calendar: bobCalId });
  eq('source=shared + calendar=共享日历 → 1 条', 'p-sharedcal', uidOf(sharedCalEvents, 'events'));
  const ownerCalEvents = await listEvents(token, { source: 'shared', calendar: adminCalId });
  eq('source=shared + calendar=发起人侧共享日历 → 1 条', 'a-sharedcal', uidOf(ownerCalEvents, 'events'));
  const ownerCalPersonal = await listEvents(token, { source: 'personal', calendar: adminCalId });
  eq('source=personal + calendar=发起人侧共享日历 → 空', 0, ownerCalPersonal.payload && ownerCalPersonal.payload.total);

  /* ---------------- ③ 任务 ---------------- */
  const tkPersonal = await listTasks(token, { source: 'personal' });
  eq('list_tasks source=personal → 个人任务 1 条', 'tk-personal', uidOf(tkPersonal, 'tasks'), tkPersonal.toolText.slice(0, 160));
  const tkShared = await listTasks(token, { source: 'shared' });
  eq('list_tasks source=shared → 空（没有共享任务日历）', 0, tkShared.payload && tkShared.payload.total);
  const tkAll = await listTasks(token);
  eq('list_tasks 不带 source → 全部 1 条', 'tk-personal', uidOf(tkAll, 'tasks'));

  /* ---------------- ④ 非法值 -32602 ---------------- */
  const badEvents = await listEvents(token, { source: 'public' });
  eq('list_events source=public → JSON-RPC -32602', -32602, badEvents.body && badEvents.body.error && badEvents.body.error.code);
  eq('list_events 非法 source 的 field=source', 'source', badEvents.body && badEvents.body.error && badEvents.body.error.data && badEvents.body.error.data.field);
  ok('list_events 非法 source 提示含参数名', /source/.test((badEvents.body && badEvents.body.error && badEvents.body.error.message) || ''));

  const badTasks = await listTasks(token, { source: 'public' });
  eq('list_tasks source=public → JSON-RPC -32602', -32602, badTasks.body && badTasks.body.error && badTasks.body.error.code);
  eq('list_tasks 非法 source 的 field=source', 'source', badTasks.body && badTasks.body.error && badTasks.body.error.data && badTasks.body.error.data.field);

  const badType = await listEvents(token, { source: 123 });
  eq('list_events source 非字符串 → -32602', -32602, badType.body && badType.body.error && badType.body.error.code);
  eq('list_events 类型错误 field=source', 'source', badType.body && badType.body.error && badType.body.error.data && badType.body.error.data.field);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n[1.0.22 m122] SUMMARY pass=${results.length - failures} failures=${failures}`);
process.exit(failures === 0 ? 0 : 1);
