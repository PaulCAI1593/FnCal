#!/usr/bin/env node
/**
 * 1.0.22（E4 色值口径统一）测试：
 *   ① REST POST/PATCH /api/v1/calendars 的 color 接受 9 个调色板键与 #RRGGBB / #RRGGBBAA；
 *      键名归一化为 hex 落盘并返回 hex；HEX 原样；非法值 400 invalid_color 且 message 写明接受形式；
 *   ② MCP 写事件 / 任务（create_event / update_event / create_task / update_task）接受 color：
 *      调色板键或 HEX，落盘后可被 list_events / list_tasks 的 colors 筛选命中；
 *      color=null 清除手动色；非法 color 返回 JSON-RPC -32602，data.field = "color"；
 *   ③ MCP colors 筛选保持 9 个调色板键，不接受任意 HEX。
 *
 * 用法（cwd = code）：node app/test/m1022-e4-colors.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-1022-e4');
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

async function callTool(token, name, args = {}) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args },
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

try {
  const admin = await login('admin', 'admin-pass-123');
  eq('管理员登录成功', 200, admin.status);
  const adminId = admin.body.uid;

  const enabled = await raw('/api/v1/ai/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { enabled: true },
  });
  eq('开启 AI（MCP）→ 200', 200, enabled.status);

  /* ---------------- ① 日历 REST color ---------------- */
  const keyCal = await raw('/api/v1/calendars', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { displayName: 'E4 键名日历', color: 'teal' },
  });
  eq('POST 日历 color=teal → 201', 201, keyCal.status, keyCal.text.slice(0, 160));
  eq('POST 日历 color=teal 归一化落盘为 #078477', '#078477', keyCal.body && keyCal.body.calendar && keyCal.body.calendar.color);
  const colorCalId = keyCal.body && keyCal.body.calendar && keyCal.body.calendar.id;

  const hexCal = await raw('/api/v1/calendars', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { displayName: 'E4 HEX 日历', color: '#A1B2C3' },
  });
  eq('POST 日历 color=#A1B2C3 → 201', 201, hexCal.status, hexCal.text.slice(0, 160));
  eq('POST 日历 HEX 原样返回', '#A1B2C3', hexCal.body && hexCal.body.calendar && hexCal.body.calendar.color);

  const alphaCal = await raw('/api/v1/calendars', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { displayName: 'E4 带透明度日历', color: '#11223344' },
  });
  eq('POST 日历 color=#11223344 → 201', 201, alphaCal.status, alphaCal.text.slice(0, 160));
  eq('POST 日历 #RRGGBBAA 原样返回', '#11223344', alphaCal.body && alphaCal.body.calendar && alphaCal.body.calendar.color);

  const patchKey = await raw(`/api/v1/calendars/${colorCalId}`, {
    method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf, body: { color: 'blue' },
  });
  eq('PATCH 日历 color=blue → 200', 200, patchKey.status, patchKey.text.slice(0, 160));
  eq('PATCH 日历 color=blue 归一化为 #3171e0', '#3171e0', patchKey.body && patchKey.body.calendar && patchKey.body.calendar.color);

  const patchHex = await raw(`/api/v1/calendars/${colorCalId}`, {
    method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf, body: { color: '#00aa77' },
  });
  eq('PATCH 日历 color=#00aa77 → 200', 200, patchHex.status, patchHex.text.slice(0, 160));
  eq('PATCH 日历 HEX 原样返回', '#00aa77', patchHex.body && patchHex.body.calendar && patchHex.body.calendar.color);

  const badPost = await raw('/api/v1/calendars', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { displayName: 'E4 非法颜色', color: 'purple' },
  });
  eq('POST 日历 color=purple → 400', 400, badPost.status, badPost.text.slice(0, 160));
  eq('POST 非法 color 的 code=invalid_color', 'invalid_color', badPost.body && badPost.body.code);
  ok('POST 非法 color 提示含 #RRGGBBAA 与调色板键名',
    /#RRGGBBAA/.test(String(badPost.body && badPost.body.message)) && /teal/.test(String(badPost.body && badPost.body.message)),
    String(badPost.body && badPost.body.message));

  const badPatch = await raw(`/api/v1/calendars/${colorCalId}`, {
    method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf, body: { color: '#xyz' },
  });
  eq('PATCH 日历 color=#xyz → 400', 400, badPatch.status, badPatch.text.slice(0, 160));
  eq('PATCH 非法 color 的 code=invalid_color', 'invalid_color', badPatch.body && badPatch.body.code);

  /* ---------------- MCP 凭据与任务日历 ---------------- */
  const taskCalId = 'tasks1022';
  {
    const dir = path.join(TMP, 'calendars', adminId, taskCalId);
    fs.mkdirSync(path.join(dir, 'objects'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      id: taskCalId, displayName: 'E4 颜色任务', color: '#3171e0', ctag: 0,
      syncUuid: `test-${taskCalId}-${Date.now()}`, tombstones: [], type: 'vtodo',
      order: 9, visible: true, davAccess: 'rw',
    }, null, 2));
  }
  const cred = await raw('/api/v1/ai/credentials', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: {
      label: '1.0.22 E4 颜色',
      grants: { default: 'write', [taskCalId]: 'write' },
      writeMode: 'direct',
      timeWindow: { pastDays: null, futureDays: null },
    },
  });
  eq('签发 MCP 凭据 → 201', 201, cred.status, cred.text.slice(0, 160));
  const token = cred.body && cred.body.token;
  ok('凭据 token 已签发', Boolean(token));

  const start = NOW + 3600 * 1000;
  const end = start + 3600 * 1000;
  const uidsOf = (res, key) => ((res.payload && res.payload[key]) || []).map((row) => row.uid).sort().join(',');
  const listEvents = (extra = {}) => callTool(token, 'list_events', { ...RANGE, ...extra });
  const listTasks = (extra = {}) => callTool(token, 'list_tasks', { ...RANGE, ...extra });

  /* ---------------- ② MCP 写事件 color ---------------- */
  const evKey = await callTool(token, 'create_event', {
    calendarId: 'default', uid: 'e4-color-key', title: 'E4 键名事件', start: isoAt(start), end: isoAt(end), color: 'teal',
  });
  eq('create_event color=teal → applied', true, evKey.payload && evKey.payload.applied, evKey.toolText.slice(0, 160));
  eq('create_event color=teal 返回 uid', 'e4-color-key', evKey.payload && evKey.payload.event && evKey.payload.event.uid);

  const evHex = await callTool(token, 'create_event', {
    calendarId: 'default', uid: 'e4-color-hex', title: 'E4 HEX 事件', start: isoAt(start), end: isoAt(end), color: '#078477',
  });
  eq('create_event color=#078477 → applied', true, evHex.payload && evHex.payload.applied, evHex.toolText.slice(0, 160));

  eq('list_events colors=teal 命中键名与对应 HEX 两条', 'e4-color-hex,e4-color-key',
    uidsOf(await listEvents({ colors: ['teal'] }), 'events'));

  const evBad = await callTool(token, 'create_event', {
    calendarId: 'default', uid: 'e4-color-bad', title: 'E4 非法颜色事件', start: isoAt(start), end: isoAt(end), color: 'purple',
  });
  eq('create_event 非法 color → -32602', -32602, evBad.body && evBad.body.error && evBad.body.error.code, evBad.toolText.slice(0, 160));
  eq('create_event 非法 color 的 data.field=color', 'color',
    evBad.body && evBad.body.error && evBad.body.error.data && evBad.body.error.data.field);

  const evClear = await callTool(token, 'update_event', { uid: 'e4-color-key', color: null });
  eq('update_event color=null → applied', true, evClear.payload && evClear.payload.applied, evClear.toolText.slice(0, 160));
  eq('update_event 清除手动色后 colors=teal 只剩 HEX 一条', 'e4-color-hex',
    uidsOf(await listEvents({ colors: ['teal'] }), 'events'));

  const evChange = await callTool(token, 'update_event', { uid: 'e4-color-key', color: 'green' });
  eq('update_event color=green → applied', true, evChange.payload && evChange.payload.applied, evChange.toolText.slice(0, 160));
  eq('update_event 改为 green 后 colors=green 命中', 'e4-color-key',
    uidsOf(await listEvents({ colors: ['green'] }), 'events'));

  const evUpdBad = await callTool(token, 'update_event', { uid: 'e4-color-key', color: 'not-a-color' });
  eq('update_event 非法 color → -32602', -32602, evUpdBad.body && evUpdBad.body.error && evUpdBad.body.error.code);

  /* ---------------- ③ MCP colors 筛选保持调色板键 ---------------- */
  const filterHex = await listEvents({ colors: ['#078477'] });
  eq('list_events colors 传 HEX → -32602', -32602, filterHex.body && filterHex.body.error && filterHex.body.error.code, filterHex.toolText.slice(0, 160));

  /* ---------------- ④ MCP 写任务 color ---------------- */
  const tkKey = await callTool(token, 'create_task', {
    calendarId: taskCalId, uid: 't-e4-key', title: 'E4 键名任务', due: isoAt(start), color: 'red',
  });
  eq('create_task color=red → applied', true, tkKey.payload && tkKey.payload.applied, tkKey.toolText.slice(0, 160));
  eq('list_tasks colors=red 命中', 't-e4-key', uidsOf(await listTasks({ colors: ['red'] }), 'tasks'));

  const tkChange = await callTool(token, 'update_task', { uid: 't-e4-key', calendarId: taskCalId, color: '#088657' });
  eq('update_task color=#088657 → applied', true, tkChange.payload && tkChange.payload.applied, tkChange.toolText.slice(0, 160));
  eq('update_task 改为 HEX 后 colors=green 命中', 't-e4-key', uidsOf(await listTasks({ colors: ['green'] }), 'tasks'));

  const tkClear = await callTool(token, 'update_task', { uid: 't-e4-key', calendarId: taskCalId, color: '' });
  eq('update_task color="" → applied', true, tkClear.payload && tkClear.payload.applied, tkClear.toolText.slice(0, 160));
  eq('update_task 清除手动色后 colors=green 为空', '', uidsOf(await listTasks({ colors: ['green'] }), 'tasks'));

  const tkBad = await callTool(token, 'create_task', {
    calendarId: taskCalId, title: 'E4 非法颜色任务', due: isoAt(start), color: 123,
  });
  eq('create_task 非法 color（数字）→ -32602', -32602, tkBad.body && tkBad.body.error && tkBad.body.error.code);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n[1.0.22 m1022-e4] SUMMARY pass=${results.length - failures} failures=${failures}`);
