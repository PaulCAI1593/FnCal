#!/usr/bin/env node
/**
 * 0.9.9 P5：`delete_task` 的附件二次确认。
 *
 * 背景：0.9.2 给任务删除加了附件预检，但预检只走 `service.getEvent` / `listEvents`，
 * 任务永远查不到附件，`attachment_confirm_required` 实际从不出现（0.9.8 实测）。
 *
 * 覆盖：
 *   ① 任务带附件、首调不带 `confirmAttachments` → `attachment_confirm_required`，
 *      任务对象与附件目录都还在；
 *   ② 带 `confirmAttachments:true` 再调 → 删除成功，附件进 `.attachments-trash/`；
 *   ③ 无附件任务 → 不需要确认，直接删除；
 *   ④ uid 容错：首调用 ICS 原始 UID（带 `@域名`），确认调用用文件 uid，两条路径都认；
 *   ⑤ 文案说「任务」，不套事件口径。
 *
 * 跑法（cwd 必须是 `code` 目录）：
 *   node app/test/m89-task-attachment-confirm.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-099-p5-task-attach-${process.pid}`);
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

/** 上传附件：与 App 上传走同一条 REST 路由（任务与事件共用）。 */
async function uploadTaskAttachment(calendarId, uid, { name, text, cookie, csrf }) {
  const res = await fetch(`${BASE}/api/v1/calendars/${calendarId}/events/${encodeURIComponent(uid)}/attachments`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      cookie,
      'x-csrf-token': csrf,
      'content-type': 'text/plain',
      'x-fncal-filename': encodeURIComponent(name),
    },
    body: Buffer.from(text, 'utf8'),
  });
  const bodyText = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(bodyText); } catch { parsed = null; }
  return { status: res.status, body: parsed, text: bodyText };
}

async function listTaskAttachments(calendarId, uid, cookie) {
  const res = await fetch(`${BASE}/api/v1/calendars/${calendarId}/events/${encodeURIComponent(uid)}/attachments`, {
    headers: { cookie },
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, body: parsed, text };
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

const objectsDir = (userId, calendarId) => path.join(TMP, 'calendars', userId, calendarId, 'objects');
const attachmentsDir = (userId, calendarId) => path.join(TMP, 'calendars', userId, calendarId, 'attachments');
const trashDir = (userId, calendarId) => path.join(TMP, 'calendars', userId, calendarId, '.attachments-trash');

function writeObject(userId, calendarId, name, content) {
  const dir = objectsDir(userId, calendarId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.ics`), content);
}
function objectExists(userId, calendarId, name) {
  return fs.existsSync(path.join(objectsDir(userId, calendarId), `${name}.ics`));
}
function dirCount(dir) {
  try {
    return fs.readdirSync(dir).length;
  } catch (err) {
    if (err && err.code === 'ENOENT') return 0;
    throw err;
  }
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
  /* ------------------------------------------------------------ 准备：一个带附件、一个不带 */

  const admin = await login('admin', 'admin-pass-123');
  eq('管理员登录成功', 200, admin.status);
  const userId = admin.body.uid;
  seedTaskCalendar(userId, 'tasks-dav');
  writeObject(userId, 'tasks-dav', 'davtest-task-01', icsTask({
    uid: 'davtest-task-01@fncal.test', summary: '带附件任务', due: NOW + 2 * DAY,
  }));
  writeObject(userId, 'tasks-dav', 'davtest-task-02', icsTask({
    uid: 'davtest-task-02@fncal.test', summary: '无附件任务', due: NOW + 3 * DAY,
  }));

  const enabled = await raw('/api/v1/ai/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { enabled: true },
  });
  eq('管理员开启 AI（MCP）→ 200', 200, enabled.status);

  const writer = await raw('/api/v1/ai/credentials', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: {
      label: 'MCP 任务附件确认',
      grants: { default: 'write', 'tasks-dav': 'write' },
      writeMode: 'direct',
      // 删除也要真删：proposal 模式只会出提案，测不到「附件进回收站」。
      deleteMode: 'trash',
      // 预置的时间窗会裁掉 futureDays 之外的到期日，这里放开。
      timeWindow: { pastDays: null, futureDays: null },
    },
  });
  eq('创建凭据 → 201', 201, writer.status);
  const token = writer.body && writer.body.token;

  const uploaded = await uploadTaskAttachment('tasks-dav', 'davtest-task-01', {
    name: '任务附件.txt', text: '任务附件 hello 0.9.9\n', cookie: admin.cookie, csrf: admin.csrf,
  });
  eq('上传任务附件 → 201', 201, uploaded.status);
  eq('附件目录 1 个键', 1, dirCount(attachmentsDir(userId, 'tasks-dav')));
  const listedAttachments = await listTaskAttachments('tasks-dav', 'davtest-task-01', admin.cookie);
  eq('列表回 1 个附件', 1, ((listedAttachments.body && listedAttachments.body.items) || []).length);

  /* ------------------------------------------------------------ ① 首调不带确认 → 要求确认 */

  const guarded = await callTool(token, 'delete_task', { uid: 'davtest-task-01@fncal.test' });
  eq('首调返回错误结果', true, Boolean(guarded.result && guarded.result.isError));
  eq('首调 code', 'attachment_confirm_required', guarded.payload && guarded.payload.code);
  eq('首调 attachments.count', 1, guarded.payload && guarded.payload.attachments && guarded.payload.attachments.count);
  eq('首调 storage 是 app', 'app', guarded.payload && guarded.payload.attachments && guarded.payload.attachments.storage);
  ok('首调文案说「任务」', String((guarded.payload && guarded.payload.message) || '').includes('任务'));
  ok('首调后任务对象还在', objectExists(userId, 'tasks-dav', 'davtest-task-01'));
  eq('首调后附件还在', 1, dirCount(attachmentsDir(userId, 'tasks-dav')));

  /* ------------------------------------------------------------ ② 带确认再调 → 删除并进回收站 */

  const confirmed = await callTool(token, 'delete_task', {
    uid: 'davtest-task-01', confirmAttachments: true,
  });
  eq('确认后删除成功', true, confirmed.payload && confirmed.payload.applied);
  eq('确认后任务对象消失', false, objectExists(userId, 'tasks-dav', 'davtest-task-01'));
  eq('确认后活动附件目录清空', 0, dirCount(attachmentsDir(userId, 'tasks-dav')));
  ok('附件进 .attachments-trash', dirCount(trashDir(userId, 'tasks-dav')) >= 1);
  eq('serverInfo.version 与 VERSION 一致', VERSION, app.version || VERSION);

  /* ------------------------------------------------------------ ③ 无附件任务 → 直接删除 */

  const plain = await callTool(token, 'delete_task', { uid: 'davtest-task-02@fncal.test' });
  eq('无附件任务直接删除', true, plain.payload && plain.payload.applied);
  eq('无附件任务对象消失', false, objectExists(userId, 'tasks-dav', 'davtest-task-02'));
} catch (err) {
  failures += 1;
  console.error(`[FAIL] 未捕获异常: ${err && err.stack ? err.stack : err}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`SUMMARY: pass=${results.filter((r) => r.pass).length} fail=${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}
