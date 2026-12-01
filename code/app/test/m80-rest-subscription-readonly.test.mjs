#!/usr/bin/env node
/**
 * 0.9.5（复核 P1）：REST 导入 / 导出遇到订阅日历必须拒绝。
 *
 * 背景：0.8.45 给 `api/data.mjs` 的导入加了订阅只读守卫，0.9.4 合并时漏回填，
 * `POST /api/v1/import?calendar=<订阅日历>` 返回 200 并写入。m76/m78 只测
 * AI 与 MCP 路径，REST 导入无人覆盖，所以这个洞出厂了。
 *
 * 四条：
 *   R1 订阅日历导入 → 403 `calendar_read_only`，对象数不变；
 *   R2 普通日历同一请求 → 200 `imported=1`（证明不是全局拒绝）；
 *   R3 任务日历导入事件 → 400 `calendar_type_mismatch`（原有行为未被带坏）；
 *   R4 不存在的日历 → 404 `calendar_not_found`。
 *
 * 跑法（cwd = 仓库根）：
 *   node app/test/m80-rest-subscription-readonly.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0950-rest-sub-readonly-${process.pid}`);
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

const { createApp, resolveConfig } = await import('../server.mjs');

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);

function ics(uid, { todo = false, summary = '测试' } = {}) {
  const body = todo
    ? ['BEGIN:VTODO', `UID:${uid}`, `SUMMARY:${summary}`, 'DUE:20261210T030000Z', 'END:VTODO']
    : ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${summary}`, 'DTSTART:20261210T010000Z', 'DTEND:20261210T020000Z', 'END:VEVENT'];
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN', ...body, 'END:VCALENDAR', ''].join('\r\n');
}

/* ---------------- 远端订阅源 ---------------- */
const remoteServer = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://example.com').pathname;
  if (pathname === '/feed.ics') {
    res.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8', ETag: '"v1"' });
    res.end(ics('feed-1', { summary: '订阅事件' }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise((resolve) => remoteServer.listen(0, '127.0.0.1', resolve));
const FEED = `http://127.0.0.1:${remoteServer.address().port}`;

/* ---------------- 本机服务 ---------------- */
const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function login() {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin-pass-123' }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : [])
    .map((item) => item.split(';')[0]).join('; ');
  return { body, cookie, csrf: body.csrf || '' };
}

async function api(p, { method = 'GET', body, session, contentType = 'application/json', raw = false } = {}) {
  const init = { method, headers: {} };
  if (session) {
    init.headers.cookie = session.cookie;
    if (session.csrf) init.headers['x-csrf-token'] = session.csrf;
  }
  if (body !== undefined) {
    init.headers['content-type'] = contentType;
    init.body = raw ? body : JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${p}`, init);
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, text, body: parsed };
}

const objectCount = (userId, calendarId) => {
  const dir = path.join(TMP, 'calendars', userId, calendarId, 'objects');
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.ics')).length;
  } catch {
    return 0;
  }
};

/** 直接用 store 建任务日历：REST 建日历只支持事件日历。 */
async function createTaskCalendar(userId, id) {
  await app.store.createCalendar(userId, id, { displayName: '任务', type: 'vtodo' });
}

try {
  const admin = await login();
  const userId = admin.body.uid;

  const sub = await api('/api/v1/calendars', {
    method: 'POST', session: admin, body: { displayName: '订阅日历', subscriptionUrl: `${FEED}/feed.ics` },
  });
  eq('准备：订阅日历建成', 201, sub.status);
  const subId = sub.body && sub.body.calendar && sub.body.calendar.id;
  eq('准备：订阅只读', true, Boolean(sub.body && sub.body.calendar && sub.body.calendar.readOnly));
  // 建订阅后的首次同步是异步的（调度器），显式同步一次再计数：
  // R1 的「对象数不变」才有意义。
  const syncSub = await api(`/api/v1/calendars/${subId}/sync`, { method: 'POST', session: admin });
  eq('准备：订阅显式同步 → 200', 200, syncSub.status);
  eq('准备：同步导入 1 条', 1, syncSub.body && syncSub.body.imported);
  const subBefore = objectCount(userId, subId);
  eq('准备：订阅库内 1 个对象', 1, subBefore);

  const plain = await api('/api/v1/calendars', {
    method: 'POST', session: admin, body: { displayName: '普通日历' },
  });
  eq('准备：普通日历建成', 201, plain.status);
  const plainId = plain.body && plain.body.calendar && plain.body.calendar.id;
  const plainBefore = objectCount(userId, plainId);

  await createTaskCalendar(userId, 'taskcal1');

  /* ==================================================== R1 订阅日历 */
  const importSub = await api(`/api/v1/import?calendar=${subId}`, {
    method: 'POST', session: admin, body: ics('import-into-sub'), contentType: 'text/calendar', raw: true,
  });
  eq('R1 订阅日历导入 → 403', 403, importSub.status);
  eq('R1 错误码 calendar_read_only', 'calendar_read_only', importSub.body && importSub.body.code);
  eq('R1 文案与 0.8.57 一致', '订阅日历只读，请在订阅源修改', importSub.body && importSub.body.message);
  eq('R1 库内对象数不变', subBefore, objectCount(userId, subId));

  /* ==================================================== R2 普通日历 */
  const importPlain = await api(`/api/v1/import?calendar=${plainId}`, {
    method: 'POST', session: admin, body: ics('import-into-plain'), contentType: 'text/calendar', raw: true,
  });
  eq('R2 普通日历导入 → 200', 200, importPlain.status);
  eq('R2 imported=1', 1, importPlain.body && importPlain.body.imported);
  eq('R2 普通日历对象数 +1', plainBefore + 1, objectCount(userId, plainId));

  /* ==================================================== R3 任务日历 */
  const importTask = await api('/api/v1/import?calendar=taskcal1', {
    method: 'POST', session: admin, body: ics('import-into-task'), contentType: 'text/calendar', raw: true,
  });
  eq('R3 任务日历导事件 → 400', 400, importTask.status);
  eq('R3 错误码 calendar_type_mismatch', 'calendar_type_mismatch', importTask.body && importTask.body.code);
  eq('R3 任务日历未写入', 0, objectCount(userId, 'taskcal1'));

  /* ==================================================== R4 不存在 */
  const importMissing = await api('/api/v1/import?calendar=no-such-calendar', {
    method: 'POST', session: admin, body: ics('import-into-missing'), contentType: 'text/calendar', raw: true,
  });
  eq('R4 不存在日历 → 404', 404, importMissing.status);
  eq('R4 错误码 calendar_not_found', 'calendar_not_found', importMissing.body && importMissing.body.code);
} catch (err) {
  failures += 1;
  console.error('[FATAL]', err && err.stack ? err.stack : err);
} finally {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => remoteServer.close(resolve));
  console.log(`SUMMARY: pass=${results.length - failures} fail=${failures} total=${results.length}`);
  process.exit(failures === 0 ? 0 : 1);
}
