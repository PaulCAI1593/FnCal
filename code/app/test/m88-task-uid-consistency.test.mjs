#!/usr/bin/env node
/**
 * 0.9.9 P4：任务 uid 一致性。
 *
 * 背景（0.9.8 实测）：CalDAV 客户端 PUT 的任务资源名与 ICS 里的 UID 不同是合法的，
 * 例如文件 `davtest-task-01.ics` 里写 `UID:davtest-task-01@fncal.test`。旧代码把 ICS
 * 的 UID 原样当 `uid` 返回，客户端拿它回 `get_task` / `update_task` 会报「未找到该任务」。
 *
 * 覆盖：
 *   ① `list_tasks` 的 `uid` 一律是**文件 uid**（`davtest-task-01`），ICS 原 UID 另给 `davUid`；
 *   ② 该 uid 直接可用于 `get_task` / `update_task` / `complete_task` / `delete_task`；
 *   ③ `locateTask` 三种写法都认：文件 uid、去任意 `@域名`、ICS 里的完整 UID；
 *      老写法 `<uid>@caldav.local` 仍然可用；
 *   ④ `create_task` 建的规范任务不吐 `davUid`，`uid` 与传入一致；
 *   ⑤ 事件侧行为不变（`list_events` 的 uid 直接可用于 `get_event`）。
 *
 * 跑法（cwd 必须是 `code` 目录）：
 *   node app/test/m84-task-uid-consistency.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-099-p4-task-uid-${process.pid}`);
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

const { createApp, resolveConfig, VERSION } = await import('../server.mjs');

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, actual, detail = '') => record(name, 'true', String(actual), Boolean(actual), detail);
const has = (name, object, key) => record(
  name, `has:${key}`, String(object && Object.prototype.hasOwnProperty.call(object, key)),
  Boolean(object && Object.prototype.hasOwnProperty.call(object, key)),
);

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function raw(p, { method = 'GET', body = undefined, cookie = '', csrf = '' } = {}) {
  const init = { method, redirect: 'manual', headers: {} };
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
  return { status: res.status, text, body: parsed, headers: res.headers };
}

const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });

async function mcp(payload, { token = '' } = {}) {
  const init = {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json' },
  };
  if (token) init.headers.authorization = `Bearer ${token}`;
  init.body = JSON.stringify(payload);
  const res = await fetch(`${BASE}/mcp`, init);
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, text, body: parsed };
}

async function callTool(token, name, args = {}) {
  const res = await mcp(rpc(7, 'tools/call', { name, arguments: args }), { token });
  const result = res.body && res.body.result ? res.body.result : null;
  const toolText = result && result.content && result.content[0] ? result.content[0].text : '';
  let payload = null;
  try { payload = JSON.parse(toolText); } catch { payload = null; }
  return { ...res, result, toolText, payload };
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

async function mintCredential(admin, body) {
  const res = await raw('/api/v1/ai/credentials', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body,
  });
  if (res.status !== 201) throw new Error(`创建凭据失败 status=${res.status} ${res.text}`);
  return res.body;
}

const DAY = 24 * 3600 * 1000;
const NOW = Date.now();
const icsStamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

function icsTask({ uid, summary = '', due = null }) {
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VTODO', `UID:${uid}`, `SUMMARY:${summary}`, 'STATUS:NEEDS-ACTION',
  ];
  if (due !== null) lines.push(`DUE:${icsStamp(due)}`);
  lines.push('END:VTODO', 'END:VCALENDAR', '');
  return lines.join('\r\n');
}

function icsEvent({ uid, summary = '', start, end }) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${summary}`,
    `DTSTART:${icsStamp(start)}`, `DTEND:${icsStamp(end)}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

const objectsDir = (userId, calendarId) => path.join(TMP, 'calendars', userId, calendarId, 'objects');
function writeObject(userId, calendarId, name, content) {
  const dir = objectsDir(userId, calendarId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.ics`), content);
}
function objectExists(userId, calendarId, name) {
  return fs.existsSync(path.join(objectsDir(userId, calendarId), `${name}.ics`));
}
function seedTaskCalendar(userId, calendarId, displayName = '客户端任务') {
  const dir = path.join(TMP, 'calendars', userId, calendarId);
  fs.mkdirSync(path.join(dir, 'objects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    id: calendarId,
    displayName,
    color: '#5b8def',
    ctag: 0,
    syncUuid: `test-${calendarId}-${Date.now()}`,
    tombstones: [],
    type: 'vtodo',
    order: 3,
    visible: true,
    davAccess: 'rw',
  }, null, 2));
}

try {
  /* ------------------------------------------------------------ 准备：客户端写入的两个任务 */

  const admin = await login('admin', 'admin-pass-123');
  eq('管理员登录成功', 200, admin.status);
  const userId = admin.body.uid;
  seedTaskCalendar(userId, 'tasks-dav');
  // 这两个对象就是 CalDAV 客户端 PUT 之后磁盘上的样子：资源名 ≠ ICS UID。
  writeObject(userId, 'tasks-dav', 'davtest-task-01', icsTask({
    uid: 'davtest-task-01@fncal.test', summary: '客户端任务一', due: NOW + 2 * DAY,
  }));
  writeObject(userId, 'tasks-dav', 'davtest-task-02', icsTask({
    uid: 'davtest-task-02@fncal.test', summary: '客户端任务二', due: NOW + 3 * DAY,
  }));

  const enabled = await raw('/api/v1/ai/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { enabled: true },
  });
  eq('管理员开启 AI（MCP）→ 200', 200, enabled.status);

  const writer = await mintCredential(admin, {
    label: 'MCP 任务 uid 一致性', grants: { default: 'write', 'tasks-dav': 'write' }, writeMode: 'direct',
  });
  const token = writer.token;

  /* ------------------------------------------------------------ ① list_tasks 用文件 uid */

  const listed = await callTool(token, 'list_tasks', { calendar: 'tasks-dav' });
  const rows = (listed.payload && listed.payload.tasks) || [];
  const taskOne = rows.find((item) => String(item.summary || item.title || '').includes('客户端任务一'));
  ok('list_tasks 找到客户端任务一', taskOne);
  eq('list_tasks 的 uid 是文件 uid', 'davtest-task-01', taskOne && taskOne.uid);
  eq('list_tasks 的 davUid 保留 ICS 原 UID', 'davtest-task-01@fncal.test', taskOne && taskOne.davUid);
  const taskTwo = rows.find((item) => String(item.summary || item.title || '').includes('客户端任务二'));
  eq('第二个任务同样用文件 uid', 'davtest-task-02', taskTwo && taskTwo.uid);

  const listedUid = taskOne && taskOne.uid;

  /* ------------------------------------------------------------ ② get_task 三种写法 */

  const gotFileUid = await callTool(token, 'get_task', { uid: listedUid });
  eq('get_task(文件 uid) → 成功', false, Boolean(gotFileUid.result && gotFileUid.result.isError));
  eq('get_task 返回同一个文件 uid', 'davtest-task-01', gotFileUid.payload && gotFileUid.payload.task && gotFileUid.payload.task.uid);

  const gotIcsUid = await callTool(token, 'get_task', { uid: 'davtest-task-01@fncal.test' });
  eq('get_task(ICS 原 UID) → 成功', false, Boolean(gotIcsUid.result && gotIcsUid.result.isError));
  eq('get_task(ICS 原 UID) 仍返回文件 uid', 'davtest-task-01', gotIcsUid.payload && gotIcsUid.payload.task && gotIcsUid.payload.task.uid);

  const gotLegacy = await callTool(token, 'get_task', { uid: 'davtest-task-01@caldav.local' });
  eq('get_task(<uid>@caldav.local) 老写法仍可用', false, Boolean(gotLegacy.result && gotLegacy.result.isError));

  const gotMissing = await callTool(token, 'get_task', { uid: 'no-such-task-99' });
  eq('不存在的任务 → isError', true, gotMissing.result && gotMissing.result.isError);

  /* ------------------------------------------------------------ ③ update_task */

  const updated = await callTool(token, 'update_task', { uid: listedUid, title: '客户端任务一（改）' });
  eq('update_task(文件 uid) → applied', true, updated.payload && updated.payload.applied);
  eq('update_task 返回文件 uid', 'davtest-task-01', updated.payload && updated.payload.task && updated.payload.task.uid);
  ok('update_task 后磁盘对象名未变', objectExists(userId, 'tasks-dav', 'davtest-task-01'));

  const updatedByIcsUid = await callTool(token, 'update_task', {
    uid: 'davtest-task-02@fncal.test', title: '客户端任务二（改）',
  });
  eq('update_task(ICS 原 UID) → applied', true, updatedByIcsUid.payload && updatedByIcsUid.payload.applied);
  eq('update_task(ICS 原 UID) 返回文件 uid', 'davtest-task-02', updatedByIcsUid.payload && updatedByIcsUid.payload.task && updatedByIcsUid.payload.task.uid);
  ok('update_task(ICS 原 UID) 写到原文件', objectExists(userId, 'tasks-dav', 'davtest-task-02'));

  const relisted = await callTool(token, 'list_tasks', { calendar: 'tasks-dav' });
  const afterRows = (relisted.payload && relisted.payload.tasks) || [];
  const afterTwo = afterRows.find((item) => String(item.summary || item.title || '').includes('客户端任务二（改）'));
  eq('update 之后 list_tasks 的 uid 不变', 'davtest-task-02', afterTwo && afterTwo.uid);

  /* ------------------------------------------------------------ ④ complete_task */

  const completed = await callTool(token, 'complete_task', { uid: 'davtest-task-01@fncal.test' });
  eq('complete_task(ICS 原 UID) → applied', true, completed.payload && completed.payload.applied);
  eq('complete_task 标记完成', true, completed.payload && completed.payload.completed);
  eq('complete_task 返回文件 uid', 'davtest-task-01', completed.payload && completed.payload.task && completed.payload.task.uid);

  /* ------------------------------------------------------------ ⑤ create_task 不吐 davUid */

  const created = await callTool(token, 'create_task', {
    calendarId: 'tasks-dav', uid: 'created-by-fncal', title: '规范任务', due: new Date(NOW + 4 * DAY).toISOString(),
  });
  eq('create_task → applied', true, created.payload && created.payload.applied);
  eq('create_task 返回同一 uid', 'created-by-fncal', created.payload && created.payload.task && created.payload.task.uid);
  const createdTask = created.payload && created.payload.task;
  eq('规范任务没有 davUid 字段', false, Boolean(createdTask && Object.prototype.hasOwnProperty.call(createdTask, 'davUid')));

  /* ------------------------------------------------------------ ⑥ delete_task 也认 ICS UID */

  const proposer = await mintCredential(admin, {
    label: 'MCP 任务删除提案', grants: { 'tasks-dav': 'write' }, writeMode: 'proposal',
  });
  const deleted = await callTool(proposer.token, 'delete_task', { uid: 'davtest-task-02@fncal.test' });
  eq('delete_task(ICS 原 UID) → 提案', false, deleted.payload && deleted.payload.applied);
  eq('delete_task 提案用文件 uid', 'davtest-task-02', deleted.payload && deleted.payload.proposal && deleted.payload.proposal.uid);

  /* ------------------------------------------------------------ ⑦ 事件侧行为不变 */

  const start = NOW + 2 * DAY;
  const createdEvent = await callTool(token, 'create_event', {
    calendarId: 'default', title: '事件一致性', start: new Date(start).toISOString(), end: new Date(start + 3600 * 1000).toISOString(),
  });
  eq('create_event → applied', true, createdEvent.payload && createdEvent.payload.applied);
  const eventUid = createdEvent.payload && createdEvent.payload.event && createdEvent.payload.event.uid;
  ok('事件 uid 不含 @', eventUid && !String(eventUid).includes('@'));
  const fetchedEvent = await callTool(token, 'get_event', { uid: eventUid });
  eq('get_event(短 uid) → 成功', false, Boolean(fetchedEvent.result && fetchedEvent.result.isError));

  eq('serverInfo.version 与 VERSION 一致', VERSION, app.version || VERSION);
} catch (err) {
  failures += 1;
  console.error(`[FAIL] 未捕获异常: ${err && err.stack ? err.stack : err}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`SUMMARY: pass=${results.filter((r) => r.pass).length} fail=${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}
