#!/usr/bin/env node
/**
 * 1.0.18：MCP 搜索筛选与网页搜索框同口径。
 *
 * 覆盖 `list_events` / `list_tasks` 新增的 q / noTag / colors：
 *   ① 关键词 q：不区分大小写子串，事件匹配标题 / 地点 / 描述，任务匹配标题 / 备注；
 *      地点、描述（备注）只在凭据字段掩码允许时参与匹配；
 *   ② 标签：tags 并集，noTag 只返回无标签（未登记的旧分类不算标签）；tags 与 noTag 互斥；
 *   ③ 颜色 colors：调色板键，多个取并集；手动颜色（X-FNCAL-COLOR）优先于日历颜色；
 *   ④ 组合：不同条件取交集；时间范围、日历、完成状态（done）照旧；
 *   ⑤ 参数错误：未知颜色键、limit 越界 → -32602；
 *   ⑥ 返回条数：默认前 10 条，limit 可调；结果带 total / truncated；
 *   ⑦ 排序：带 q 时与网页搜索一致（标题前缀 → 标题包含 → 其余；
 *      当前/未来在前按时间正序，已过去在后按时间倒序）。
 *
 * 跑法（cwd 必须是 `code`）：
 *   node app/test/m109-mcp-search.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-1018-mcp-search');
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
  return { status: res.status, text, body: parsed };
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

/** 给已落盘的记录注入手动颜色（X-FNCAL-COLOR），与网页里手动改色写出的格式一致。 */
function injectColor(userId, calendarId, uid, value) {
  const icsPath = path.join(TMP, 'calendars', userId, calendarId, 'objects', `${uid}.ics`);
  const text = fs.readFileSync(icsPath, 'utf8');
  const marker = /\r?\nEND:(?:VEVENT|VTODO)/.exec(text);
  if (!marker) throw new Error(`找不到 END 行：${icsPath}`);
  const at = marker.index;
  fs.writeFileSync(icsPath, `${text.slice(0, at)}\nX-FNCAL-COLOR:${value}${text.slice(at)}`, 'utf8');
}

/** 测试里只有事件/任务需要稳定 id，显式传 uid。 */
// 1.0.21：列表默认范围与排序用日期改按当前时间动态生成，避免写死日期过期后落入「已过去」档。
const TEST_NOW = Date.now();
const DAY_MS = 24 * 60 * 60 * 1000;
const isoAt = (ms) => new Date(ms).toISOString();
const ymdUtc = (ms) => isoAt(ms).slice(0, 10);
const uidOf = (rows) => rows.map((row) => row.uid).sort().join(',');
const listEvents = (token, extra = {}) => callTool(token, 'list_events', {
  from: isoAt(TEST_NOW - DAY_MS), to: isoAt(TEST_NOW + 10 * DAY_MS), ...extra,
});
const listTasks = (token, extra = {}) => callTool(token, 'list_tasks', {
  from: isoAt(TEST_NOW - DAY_MS), to: isoAt(TEST_NOW + 10 * DAY_MS), ...extra,
});
const eventsOf = (res) => (res.payload && res.payload.events) || [];
const tasksOf = (res) => (res.payload && res.payload.tasks) || [];

try {
  const admin = await login('admin', 'admin-pass-123');
  eq('管理员登录成功', 200, admin.status);
  const userId = admin.body.uid;

  /* ------------------------------------------------------------ 准备日历与任务日历 */

  const blueCal = await raw('/api/v1/calendars', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { displayName: '蓝色历', color: '#3171e0' },
  });
  eq('创建蓝色日历 → 201', 201, blueCal.status, blueCal.text.slice(0, 120));
  const blueId = blueCal.body?.calendar?.id || blueCal.body?.id || '';
  ok('蓝色日历有 id', Boolean(blueId), blueId);

  const redCal = await raw('/api/v1/calendars', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { displayName: '红色历', color: '#d73b3c' },
  });
  eq('创建红色日历 → 201', 201, redCal.status, redCal.text.slice(0, 120));
  const redId = redCal.body?.calendar?.id || redCal.body?.id || '';
  ok('红色日历有 id', Boolean(redId), redId);

  // 任务日历：API 只建 vevent，测试里按磁盘 meta 造一个 vtodo 日历（颜色取调色板蓝）。
  const taskCalId = 'tasks-search';
  {
    const dir = path.join(TMP, 'calendars', userId, taskCalId);
    fs.mkdirSync(path.join(dir, 'objects'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      id: taskCalId,
      displayName: '搜索任务',
      color: '#3171e0',
      ctag: 0,
      syncUuid: `test-${taskCalId}-${Date.now()}`,
      tombstones: [],
      type: 'vtodo',
      order: 3,
      visible: true,
      davAccess: 'rw',
    }, null, 2));
  }

  const enabled = await raw('/api/v1/ai/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { enabled: true },
  });
  eq('管理员开启 AI（MCP）→ 200', 200, enabled.status);

  /* ------------------------------------------------------------ 凭据 */

  const baseCred = {
    grants: { default: 'write', tasks: 'write', [taskCalId]: 'write', [blueId]: 'write', [redId]: 'write' },
    writeMode: 'direct',
    timeWindow: { pastDays: null, futureDays: null },
  };
  const writer = await mintCredential(admin, { label: 'MCP 搜索-默认掩码', ...baseCred });
  const token = writer.token;
  ok('默认掩码凭据已签发', Boolean(token));
  eq('默认掩码：location=true', true, writer.credential.fieldMask.location);
  eq('默认掩码：description=false', false, writer.credential.fieldMask.description);

  const descReader = await mintCredential(admin, {
    label: 'MCP 搜索-描述可见', ...baseCred,
    fieldMask: { location: true, description: true, attendees: false },
  });
  const tokenDesc = descReader.token;
  eq('描述可见凭据：description=true', true, descReader.credential.fieldMask.description);

  const noLocation = await mintCredential(admin, {
    label: 'MCP 搜索-地点隐藏', ...baseCred,
    fieldMask: { location: false, description: true, attendees: false },
  });
  const tokenNoLoc = noLocation.token;
  eq('地点隐藏凭据：location=false', false, noLocation.credential.fieldMask.location);

  /* ------------------------------------------------------------ 标签 */

  const tagRes = await raw('/api/v1/tags', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { emoji: '💼', name: '会议' },
  });
  eq('创建标签「会议」→ 201', 201, tagRes.status, tagRes.text.slice(0, 120));
  const sportRes = await raw('/api/v1/tags', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { emoji: '🏃', name: '运动' },
  });
  eq('创建标签「运动」→ 201', 201, sportRes.status, sportRes.text.slice(0, 120));

  /* ------------------------------------------------------------ 事件数据 */

  const mkEvent = async (args) => {
    const res = await callTool(token, 'create_event', args);
    eq(`create_event ${args.uid} → applied`, true, res.payload && res.payload.applied,
      res.toolText.slice(0, 160));
  };

  await mkEvent({
    calendarId: blueId, uid: 'ev-alpha', title: 'Alpha Kickoff',
    start: isoAt(TEST_NOW + DAY_MS), end: isoAt(TEST_NOW + DAY_MS + 60 * 60 * 1000),
    location: 'Room 101', description: 'Quarterly Plan Secret', tag: '会议',
  });
  await mkEvent({
    calendarId: redId, uid: 'ev-beta', title: 'Beta Review',
    start: isoAt(TEST_NOW + 2 * DAY_MS), end: isoAt(TEST_NOW + 2 * DAY_MS + 60 * 60 * 1000),
    location: 'Hall B', description: 'Budget review',
  });
  await mkEvent({
    calendarId: blueId, uid: 'ev-gamma', title: 'Gamma Gym',
    start: isoAt(TEST_NOW + 3 * DAY_MS), end: isoAt(TEST_NOW + 3 * DAY_MS + 60 * 60 * 1000),
    tag: '运动',
  });
  await mkEvent({
    calendarId: blueId, uid: 'ev-delta', title: 'Delta Manual',
    start: isoAt(TEST_NOW + 4 * DAY_MS), end: isoAt(TEST_NOW + 4 * DAY_MS + 60 * 60 * 1000),
  });
  // 手动绿色优先于日历蓝：颜色筛选里只算绿色。
  injectColor(userId, blueId, 'ev-delta', 'green');

  /* ------------------------------------------------------------ 任务数据 */

  const mkTask = async (args) => {
    const res = await callTool(token, 'create_task', args);
    eq(`create_task ${args.uid} → applied`, true, res.payload && res.payload.applied,
      res.toolText.slice(0, 160));
  };

  await mkTask({
    calendarId: taskCalId, uid: 'tk-alpha', title: 'Task Alpha',
    due: isoAt(TEST_NOW + DAY_MS), notes: 'Prepare slides', tag: '会议',
  });
  await mkTask({
    calendarId: taskCalId, uid: 'tk-beta', title: 'Task Beta',
    due: isoAt(TEST_NOW + 2 * DAY_MS), notes: 'Secret notes',
  });
  await mkTask({
    calendarId: taskCalId, uid: 'tk-gamma', title: 'Task Gamma',
    due: isoAt(TEST_NOW + 3 * DAY_MS), notes: 'buy milk', tag: '运动',
  });
  await mkTask({
    calendarId: taskCalId, uid: 'tk-done', title: 'Task Done',
    due: isoAt(TEST_NOW + 4 * DAY_MS), notes: 'finished item',
  });
  const completed = await callTool(token, 'complete_task', { uid: 'tk-done', calendarId: taskCalId });
  eq('complete_task tk-done → 完成', true, completed.payload && completed.payload.applied,
    completed.toolText.slice(0, 160));
  // 手动红色优先于任务日历蓝。
  injectColor(userId, taskCalId, 'tk-beta', 'red');

  const ALL_EVENTS = 'ev-alpha,ev-beta,ev-delta,ev-gamma';
  const ALL_TASKS = 'tk-alpha,tk-beta,tk-done,tk-gamma';

  /* ------------------------------------------------------------ ① 基础：不传筛选取全部 */

  const allEvents = await listEvents(token);
  eq('不传搜索条件：4 条事件全部返回', ALL_EVENTS, uidOf(eventsOf(allEvents)),
    allEvents.toolText.slice(0, 200));
  const allTasks = await listTasks(token);
  eq('不传搜索条件：4 条任务全部返回', ALL_TASKS, uidOf(tasksOf(allTasks)),
    allTasks.toolText.slice(0, 200));

  /* ------------------------------------------------------------ ② 关键词 q */

  eq('事件 q 不区分大小写（KICKOFF）', 'ev-alpha', uidOf(eventsOf(await listEvents(token, { q: 'KICKOFF' }))));
  eq('事件 q 匹配地点（room 101）', 'ev-alpha', uidOf(eventsOf(await listEvents(token, { q: 'room 101' }))));
  eq('事件 q 前后空格被裁掉（  alpha  ）', 'ev-alpha', uidOf(eventsOf(await listEvents(token, { q: '  alpha  ' }))));
  eq('事件 q 只有空格 = 不筛', ALL_EVENTS, uidOf(eventsOf(await listEvents(token, { q: '   ' }))));
  eq('事件 q 无命中 → 空数组', '', uidOf(eventsOf(await listEvents(token, { q: 'zzz-nomatch' }))));

  eq('默认掩码下描述不参与关键词（quarterly）→ 0 条', '',
    uidOf(eventsOf(await listEvents(token, { q: 'quarterly' }))));
  eq('描述可见 + 所在日历可见：quarterly → ev-alpha', 'ev-alpha',
    uidOf(eventsOf(await listEvents(tokenDesc, { q: 'quarterly' }))));
  eq('描述可见：budget → ev-beta', 'ev-beta',
    uidOf(eventsOf(await listEvents(tokenDesc, { q: 'budget' }))));
  eq('地点隐藏：room 101 → 0 条', '',
    uidOf(eventsOf(await listEvents(tokenNoLoc, { q: 'room 101' }))));
  eq('地点隐藏但描述可见：quarterly 仍命中', 'ev-alpha',
    uidOf(eventsOf(await listEvents(tokenNoLoc, { q: 'quarterly' }))));

  eq('任务 q 匹配标题（alpha）', 'tk-alpha', uidOf(tasksOf(await listTasks(token, { q: 'alpha' }))));
  eq('默认掩码下任务备注不参与关键词（slides）→ 0 条', '',
    uidOf(tasksOf(await listTasks(token, { q: 'slides' }))));
  eq('描述可见：任务备注 slides → tk-alpha', 'tk-alpha',
    uidOf(tasksOf(await listTasks(tokenDesc, { q: 'slides' }))));
  eq('描述可见：任务备注 secret → tk-beta', 'tk-beta',
    uidOf(tasksOf(await listTasks(tokenDesc, { q: 'secret' }))));
  eq('任务 q 不区分大小写（TASK ALPHA）', 'tk-alpha',
    uidOf(tasksOf(await listTasks(token, { q: 'TASK ALPHA' }))));

  /* ------------------------------------------------------------ ③ 标签：tags / noTag */

  eq('事件 tags=会议 → ev-alpha', 'ev-alpha',
    uidOf(eventsOf(await listEvents(token, { tags: ['会议'] }))));
  eq('事件 tags=运动 → ev-gamma', 'ev-gamma',
    uidOf(eventsOf(await listEvents(token, { tags: ['运动'] }))));
  eq('事件 tags 并集 → 会议 + 运动', 'ev-alpha,ev-gamma',
    uidOf(eventsOf(await listEvents(token, { tags: ['会议', '运动'] }))));
  eq('事件 noTag → ev-beta,ev-delta', 'ev-beta,ev-delta',
    uidOf(eventsOf(await listEvents(token, { noTag: true }))));

  eq('任务 tags=会议 → tk-alpha', 'tk-alpha',
    uidOf(tasksOf(await listTasks(token, { tags: ['会议'] }))));
  eq('任务 noTag → tk-beta,tk-done', 'tk-beta,tk-done',
    uidOf(tasksOf(await listTasks(token, { noTag: true }))));

  const conflictEvents = await listEvents(token, { tags: ['会议'], noTag: true });
  eq('事件 tags + noTag 同时给 → JSON-RPC -32602', -32602,
    conflictEvents.body && conflictEvents.body.error && conflictEvents.body.error.code);
  const conflictTasks = await listTasks(token, { tags: ['会议'], noTag: true });
  eq('任务 tags + noTag 同时给 → JSON-RPC -32602', -32602,
    conflictTasks.body && conflictTasks.body.error && conflictTasks.body.error.code);

  /* ------------------------------------------------------------ ④ 颜色 colors */

  eq('事件 colors=blue → ev-alpha,ev-gamma（ev-delta 手动绿不继承蓝）', 'ev-alpha,ev-gamma',
    uidOf(eventsOf(await listEvents(token, { colors: ['blue'] }))));
  eq('事件 colors=red（日历色）→ ev-beta', 'ev-beta',
    uidOf(eventsOf(await listEvents(token, { colors: ['red'] }))));
  eq('事件 colors=green（手动色）→ ev-delta', 'ev-delta',
    uidOf(eventsOf(await listEvents(token, { colors: ['green'] }))));
  eq('事件 colors 并集 blue+red → ev-alpha,ev-beta,ev-gamma', 'ev-alpha,ev-beta,ev-gamma',
    uidOf(eventsOf(await listEvents(token, { colors: ['blue', 'red'] }))));
  eq('事件 colors=teal（无人用）→ 空', '',
    uidOf(eventsOf(await listEvents(token, { colors: ['teal'] }))));

  eq('任务 colors=blue → tk-alpha,tk-done,tk-gamma（tk-beta 手动红）', 'tk-alpha,tk-done,tk-gamma',
    uidOf(tasksOf(await listTasks(token, { colors: ['blue'] }))));
  eq('任务 colors=red（手动色）→ tk-beta', 'tk-beta',
    uidOf(tasksOf(await listTasks(token, { colors: ['red'] }))));
  eq('任务 colors 并集 blue+red → 全部 4 条', ALL_TASKS,
    uidOf(tasksOf(await listTasks(token, { colors: ['blue', 'red'] }))));

  const badColorEvents = await listEvents(token, { colors: ['purple'] });
  eq('事件 colors 未知键 → JSON-RPC -32602', -32602,
    badColorEvents.body && badColorEvents.body.error && badColorEvents.body.error.code);
  const badColorTasks = await listTasks(token, { colors: ['purple'] });
  eq('任务 colors 未知键 → JSON-RPC -32602', -32602,
    badColorTasks.body && badColorTasks.body.error && badColorTasks.body.error.code);

  /* ------------------------------------------------------------ ⑤ 组合条件 */

  eq('组合：q=alpha + colors=blue + tags=会议 → ev-alpha', 'ev-alpha',
    uidOf(eventsOf(await listEvents(token, { q: 'alpha', colors: ['blue'], tags: ['会议'] }))));
  eq('组合：q=alpha + colors=red → 空', '',
    uidOf(eventsOf(await listEvents(token, { q: 'alpha', colors: ['red'] }))));
  eq('组合：q=kickoff + noTag → 空（ev-alpha 有标签）', '',
    uidOf(eventsOf(await listEvents(token, { q: 'kickoff', noTag: true }))));
  eq('组合：calendar=红色历 + q=beta → ev-beta', 'ev-beta',
    uidOf(eventsOf(await listEvents(token, { calendar: redId, q: 'beta' }))));
  eq('组合：calendar=红色历 + q=alpha → 空', '',
    uidOf(eventsOf(await listEvents(token, { calendar: redId, q: 'alpha' }))));
  eq('组合：colors=blue + calendar=蓝色历 → ev-alpha,ev-gamma', 'ev-alpha,ev-gamma',
    uidOf(eventsOf(await listEvents(token, { colors: ['blue'], calendar: blueId }))));

  eq('组合：任务 q=task + colors=red → tk-beta', 'tk-beta',
    uidOf(tasksOf(await listTasks(token, { q: 'task', colors: ['red'] }))));
  eq('组合：任务 done=true + noTag → tk-done', 'tk-done',
    uidOf(tasksOf(await listTasks(token, { done: true, noTag: true }))));
  eq('组合：任务 done=false + noTag → tk-beta', 'tk-beta',
    uidOf(tasksOf(await listTasks(token, { done: false, noTag: true }))));
  eq('组合：任务 done=true + q=alpha → 空', '',
    uidOf(tasksOf(await listTasks(token, { done: true, q: 'alpha' }))));
  eq('组合：任务 tags=会议 + colors=blue + q=alpha → tk-alpha', 'tk-alpha',
    uidOf(tasksOf(await listTasks(token, { tags: ['会议'], colors: ['blue'], q: 'alpha' }))));

  /* ------------------------------------------------------------ ⑥ 返回条数（默认前十条） */

  // 限流是每个凭据 60 次/60 秒：⑥⑦ 的批量调用换一枚新凭据，避免与前文共用同一个桶。
  const bulkWriter = await mintCredential(admin, { label: 'MCP 搜索-批量读写', ...baseCred });
  const tokenBulk = bulkWriter.token;
  ok('批量测试凭据已签发', Boolean(tokenBulk));
  const mkEventAs = async (args) => {
    const res = await callTool(tokenBulk, 'create_event', args);
    eq(`create_event ${args.uid} → applied`, true, res.payload && res.payload.applied,
      `${res.status} ${res.toolText || JSON.stringify(res.body || {}).slice(0, 300)}`);
  };
  const mkTaskAs = async (args) => {
    const res = await callTool(tokenBulk, 'create_task', args);
    eq(`create_task ${args.uid} → applied`, true, res.payload && res.payload.applied,
      `${res.status} ${res.toolText || JSON.stringify(res.body || {}).slice(0, 300)}`);
  };

  for (let i = 1; i <= 12; i += 1) {
    const nn = String(i).padStart(2, '0');
    await mkEventAs({
      calendarId: blueId, uid: `bulk-${nn}`, title: `Bulk Item ${nn}`,
      start: isoAt(TEST_NOW + i * 60 * 1000), end: isoAt(TEST_NOW + i * 60 * 1000 + 30 * 1000),
    });
  }
  const bulkEvents = await listEvents(tokenBulk, { q: 'bulk' });
  eq('事件默认返回前 10 条', 10, eventsOf(bulkEvents).length);
  eq('事件 total 为符合条件总数 12', 12, bulkEvents.payload && bulkEvents.payload.total);
  eq('事件 truncated=true', true, bulkEvents.payload && bulkEvents.payload.truncated);
  eq('事件前十条按时间升序为 bulk-01…bulk-10', 'bulk-01,bulk-02,bulk-03,bulk-04,bulk-05,bulk-06,bulk-07,bulk-08,bulk-09,bulk-10',
    uidOf(eventsOf(bulkEvents).slice(0, 10)));
  const bulkEvents3 = await listEvents(tokenBulk, { q: 'bulk', limit: 3 });
  eq('事件 limit=3 → 3 条', 3, eventsOf(bulkEvents3).length);
  eq('事件 limit=3 仍带 total=12 / truncated=true', '12,true',
    `${bulkEvents3.payload && bulkEvents3.payload.total},${bulkEvents3.payload && bulkEvents3.payload.truncated}`);
  const bulkEvents100 = await listEvents(tokenBulk, { q: 'bulk', limit: 100 });
  eq('事件 limit=100 → 12 条、truncated=false', '12,false',
    `${eventsOf(bulkEvents100).length},${bulkEvents100.payload && bulkEvents100.payload.truncated}`);
  const overCapEvents = await listEvents(tokenBulk);
  eq('事件不传 q：默认仍只返回前 10 条', 10, eventsOf(overCapEvents).length);
  eq('事件不传 q：total=16、truncated=true', '16,true',
    `${overCapEvents.payload && overCapEvents.payload.total},${overCapEvents.payload && overCapEvents.payload.truncated}`);
  eq('事件不传 q：前十条按时间升序为 bulk-01…bulk-10',
    'bulk-01,bulk-02,bulk-03,bulk-04,bulk-05,bulk-06,bulk-07,bulk-08,bulk-09,bulk-10',
    uidOf(eventsOf(overCapEvents)));

  for (const bad of [0, 101, 'abc', 1.5]) {
    const res = await listEvents(tokenBulk, { q: 'bulk', limit: bad });
    eq(`事件 limit=${JSON.stringify(bad)} → JSON-RPC -32602`, -32602,
      res.body && res.body.error && res.body.error.code);
  }

  for (let i = 1; i <= 12; i += 1) {
    const nn = String(i).padStart(2, '0');
    await mkTaskAs({
      calendarId: taskCalId, uid: `tkbulk-${nn}`, title: `Task Bulk ${nn}`,
      due: isoAt(TEST_NOW + i * 60 * 1000),
    });
  }
  const bulkTasks = await listTasks(tokenBulk, { q: 'bulk' });
  eq('任务默认返回前 10 条', 10, tasksOf(bulkTasks).length);
  eq('任务 total=12、truncated=true', '12,true',
    `${bulkTasks.payload && bulkTasks.payload.total},${bulkTasks.payload && bulkTasks.payload.truncated}`);
  eq('任务前十条按到期时间升序为 tkbulk-01…tkbulk-10',
    'tkbulk-01,tkbulk-02,tkbulk-03,tkbulk-04,tkbulk-05,tkbulk-06,tkbulk-07,tkbulk-08,tkbulk-09,tkbulk-10',
    uidOf(tasksOf(bulkTasks)));
  const bulkTasks5 = await listTasks(tokenBulk, { q: 'bulk', limit: 5 });
  eq('任务 limit=5 → 5 条、total=12、truncated=true', '5,12,true',
    `${tasksOf(bulkTasks5).length},${bulkTasks5.payload && bulkTasks5.payload.total},${bulkTasks5.payload && bulkTasks5.payload.truncated}`);
  const bulkTasks100 = await listTasks(tokenBulk, { q: 'bulk', limit: 100 });
  eq('任务 limit=100 → 12 条、truncated=false', '12,false',
    `${tasksOf(bulkTasks100).length},${bulkTasks100.payload && bulkTasks100.payload.truncated}`);
  const overCapTasks = await listTasks(tokenBulk);
  eq('任务不传 q：默认仍只返回前 10 条', 10, tasksOf(overCapTasks).length);
  eq('任务不传 q：total=16、truncated=true', '16,true',
    `${overCapTasks.payload && overCapTasks.payload.total},${overCapTasks.payload && overCapTasks.payload.truncated}`);

  const badTaskLimit = await listTasks(tokenBulk, { q: 'bulk', limit: 0 });
  eq('任务 limit=0 → JSON-RPC -32602', -32602,
    badTaskLimit.body && badTaskLimit.body.error && badTaskLimit.body.error.code);

  /* ------------------------------------------------------------ ⑦ 关键词排序（网页搜索口径） */

  await mkEventAs({
    calendarId: blueId, uid: 'ev-ord-a', title: 'Zeta Alpha', location: 'Hall Z',
    start: isoAt(TEST_NOW + 4 * DAY_MS + 2 * 60 * 60 * 1000), end: isoAt(TEST_NOW + 4 * DAY_MS + 2.5 * 60 * 60 * 1000),
  });
  await mkEventAs({
    calendarId: blueId, uid: 'ev-ord-b', title: 'Alpha Zeta', location: 'Hall Z',
    start: isoAt(TEST_NOW + 4 * DAY_MS + 3 * 60 * 60 * 1000), end: isoAt(TEST_NOW + 4 * DAY_MS + 3.5 * 60 * 60 * 1000),
  });
  await mkEventAs({
    calendarId: blueId, uid: 'ev-ord-c', title: 'Zeta', location: 'Alpha Room',
    start: isoAt(TEST_NOW + 4 * DAY_MS + 60 * 60 * 1000), end: isoAt(TEST_NOW + 4 * DAY_MS + 1.5 * 60 * 60 * 1000),
  });
  const rankedEvents = await listEvents(tokenBulk, { q: 'alpha' });
  // ev-alpha 建时有标签「会议」，标题落盘为「💼 Alpha Kickoff」：按网页 matchRank 口径，
  // 标题以 emoji 开头时属于「标题包含」档；ev-ord-b「Alpha Zeta」才是「标题前缀」档。
  eq('事件排序：标题前缀 → 标题包含 → 仅地点命中；同档按时间正序',
    'ev-ord-b,ev-alpha,ev-ord-a,ev-ord-c',
    eventsOf(rankedEvents).map((row) => row.uid).join(','));

  const nowMs = Date.now();
  const at = (deltaMs) => new Date(nowMs + deltaMs).toISOString();
  await mkEventAs({
    calendarId: redId, uid: 'recency-past', title: 'Recency Past',
    start: at(-2 * 3600 * 1000), end: at(-1 * 3600 * 1000),
  });
  await mkEventAs({
    calendarId: redId, uid: 'recency-future', title: 'Recency Future',
    start: at(1 * 3600 * 1000), end: at(2 * 3600 * 1000),
  });
  const recency = await callTool(tokenBulk, 'list_events', {
    from: at(-3 * 3600 * 1000), to: at(3 * 3600 * 1000), q: 'recency',
  });
  eq('事件排序：同为当前/未来的在前（时间正序），已过去的在后',
    'recency-future,recency-past',
    eventsOf(recency).map((row) => row.uid).join(','));

  await mkTaskAs({
    calendarId: taskCalId, uid: 'tk-prefix', title: 'Alpha Prefix',
    due: isoAt(TEST_NOW + 3 * DAY_MS),
  });
  const rankedTasks = await listTasks(tokenBulk, { q: 'alpha' });
  eq('任务排序：标题前缀（tk-prefix）在标题包含（tk-alpha）之前',
    'tk-prefix,tk-alpha',
    tasksOf(rankedTasks).map((row) => row.uid).join(','));
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n[1.0.18 m109] ${results.length - failures}/${results.length} passed, failures=${failures}`);
process.exit(failures === 0 ? 0 : 1);
