/**
 * 0.8.55：MKCALENDAR 必须按请求里的 supported-calendar-component-set 建日历。
 *
 * 用户报「任务类客户端反复建出一堆同名 DEFAULT_TASK_CALENDAR 空日历」。
 * 根因：旧实现一律 type=vevent，客户端建完读回只看到 VEVENT，认为建失败就再建。
 *
 * 这里锁四件事：
 * ①只声明 VTODO → 落库 type=vtodo，PROPFIND 读回只有 VTODO；
 * ②只声明 VEVENT → 仍是 vevent；
 * ③同时声明两者 → 本版不支持混合集合，仍按 vevent 存；
 * ④任务日历能 PUT VTODO（201），拒 VEVENT（403）；事件日历反过来。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0855-mkcalendar-${process.pid}`);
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
const { runWithContext } = await import('../lib/request-context.mjs');

let pass = 0;
let fail = 0;
function ok(name, value) {
  if (value) { pass += 1; console.log(`[PASS] ${name}`); }
  else { fail += 1; console.log(`[FAIL] ${name}`); }
}
function eq(name, expected, actual) {
  if (Object.is(expected, actual)) { pass += 1; console.log(`[PASS] ${name}`); }
  else { fail += 1; console.log(`[FAIL] ${name} | expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`); }
}

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;
const BASIC = `Basic ${Buffer.from('admin:admin-pass-123').toString('base64')}`;

async function dav(method, pathname, { body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: { Authorization: BASIC, ...headers },
    body,
  });
  return { status: res.status, text: await res.text() };
}

async function login() {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin-pass-123' }),
  });
  const body = await res.json();
  return body;
}

function mkcalendar(comps) {
  const set = comps.map((name) => `<C:comp name="${name}"/>`).join('');
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop>'
    + `<D:displayname>列表-${comps.join('-')}</D:displayname>`
    + `<C:supported-calendar-component-set>${set}</C:supported-calendar-component-set>`
    + '</D:prop></D:set></C:mkcalendar>';
}

const PROPFIND_COMP = '<?xml version="1.0" encoding="utf-8"?>'
  + '<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">'
  + '<D:prop><C:supported-calendar-component-set/></D:prop></D:propfind>';

// 0.9.21：MKCALENDAR 的 IC:calendar-color / IC:calendar-order 透传。
function mkcalendarWithProps(comps, { color, order, name = 'prop-list' } = {}) {
  const set = comps.map((c) => `<C:comp name="${c}"/>`).join('');
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"'
    + ' xmlns:IC="http://apple.com/ns/ical/"><D:set><D:prop>'
    + `<D:displayname>${name}</D:displayname>`
    + `<C:supported-calendar-component-set>${set}</C:supported-calendar-component-set>`
    + (color ? `<IC:calendar-color>${color}</IC:calendar-color>` : '')
    + (order !== undefined ? `<IC:calendar-order>${order}</IC:calendar-order>` : '')
    + '</D:prop></D:set></C:mkcalendar>';
}

const PROPFIND_PROPS = '<?xml version="1.0" encoding="utf-8"?>'
  + '<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"'
  + ' xmlns:IC="http://apple.com/ns/ical/"><D:prop>'
  + '<C:supported-calendar-component-set/><IC:calendar-color/><IC:calendar-order/><D:displayorder/>'
  + '</D:prop></D:propfind>';

function proppatch(inner) {
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<D:propertyupdate xmlns:D="DAV:" xmlns:IC="http://apple.com/ns/ical/">'
    + inner
    + '</D:propertyupdate>';
}

function eventIcs(uid) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//t//EN',
    'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20261023T060000Z',
    'DTSTART:20261120T090000Z', 'DTEND:20261120T100000Z', 'SUMMARY:event',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function todoIcs(uid) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//t//EN',
    'BEGIN:VTODO', `UID:${uid}`, 'DTSTAMP:20261023T060000Z', 'SUMMARY:task',
    'END:VTODO', 'END:VCALENDAR', '',
  ].join('\r\n');
}

try {
  const admin = await login();
  const userId = admin.uid;
  const meta = (id) => runWithContext({ userId }, () => app.store.readCalendarMeta(id));

  // ①只声明 VTODO
  const todosOnly = await dav('MKCALENDAR', '/calendars/admin/task-list-1/', {
    body: mkcalendar(['VTODO']),
    headers: { 'Content-Type': 'application/xml' },
  });
  eq('A1 MKCALENDAR(VTODO) -> 201', 201, todosOnly.status);
  eq('A2 落库 type=vtodo', 'vtodo', (await meta('task-list-1'))?.type);
  const compsTodo = await dav('PROPFIND', '/calendars/admin/task-list-1/', {
    body: PROPFIND_COMP,
    headers: { Depth: '0', 'Content-Type': 'application/xml' },
  });
  ok('A3 PROPFIND 读回含 VTODO', compsTodo.text.includes('VTODO'));
  ok('A4 PROPFIND 读回不含 VEVENT', !compsTodo.text.includes('VEVENT'));

  // ②只声明 VEVENT
  await dav('MKCALENDAR', '/calendars/admin/event-list-1/', {
    body: mkcalendar(['VEVENT']),
    headers: { 'Content-Type': 'application/xml' },
  });
  eq('B1 MKCALENDAR(VEVENT) 落库 type=vevent', 'vevent', (await meta('event-list-1'))?.type);

  // ③两种都声明：本版不支持混合集合，仍按事件日历存
  await dav('MKCALENDAR', '/calendars/admin/mixed-list-1/', {
    body: mkcalendar(['VEVENT', 'VTODO']),
    headers: { 'Content-Type': 'application/xml' },
  });
  eq('C1 MKCALENDAR(VEVENT+VTODO) 落库 type=vevent', 'vevent', (await meta('mixed-list-1'))?.type);

  // ④写入按集合校验
  const putTodo = await dav('PUT', '/calendars/admin/task-list-1/todo-1.ics', {
    body: todoIcs('todo-1'), headers: { 'Content-Type': 'text/calendar' },
  });
  eq('D1 VTODO 写进任务日历 -> 201', 201, putTodo.status);
  const putEvtIntoTask = await dav('PUT', '/calendars/admin/task-list-1/evt-1.ics', {
    body: eventIcs('evt-1'), headers: { 'Content-Type': 'text/calendar' },
  });
  eq('D2 VEVENT 写进任务日历 -> 403', 403, putEvtIntoTask.status);
  const putEvt = await dav('PUT', '/calendars/admin/event-list-1/evt-2.ics', {
    body: eventIcs('evt-2'), headers: { 'Content-Type': 'text/calendar' },
  });
  eq('D3 VEVENT 写进事件日历 -> 201', 201, putEvt.status);
  const putTodoIntoEvt = await dav('PUT', '/calendars/admin/event-list-1/todo-2.ics', {
    body: todoIcs('todo-2'), headers: { 'Content-Type': 'text/calendar' },
  });
  eq('D4 VTODO 写进事件日历 -> 403', 403, putTodoIntoEvt.status);

  // ⑤读得回来：任务日历里的 VTODO 能被 REPORT/PROPFIND 列出
  const report = await dav('REPORT', '/calendars/admin/task-list-1/', {
    body: '<?xml version="1.0" encoding="utf-8"?>'
      + '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">'
      + '<D:prop><D:getetag/><C:calendar-data/></D:prop>'
      + '<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VTODO"/></C:comp-filter></C:filter>'
      + '</C:calendar-query>',
    headers: { Depth: '1', 'Content-Type': 'application/xml' },
  });
  eq('E1 REPORT calendar-query(VTODO) -> 207', 207, report.status);
  ok('E2 查询结果含 todo-1', report.text.includes('todo-1'));

  // ⑥ 属性透传（0.9.21）：MKCALENDAR 的 color/order 落库并 PROPFIND 读回；
  //    PROPPATCH 的 calendar-order 与 calendar-color 同构。
  const propTodo = await dav('MKCALENDAR', '/calendars/admin/prop-todo-1/', {
    body: mkcalendarWithProps(['VTODO'], { name: '属性-任务' }),
    headers: { 'Content-Type': 'application/xml' },
  });
  eq('F1 MKCALENDAR(VTODO-only) -> 201', 201, propTodo.status);
  eq('F2 落库 type=vtodo', 'vtodo', (await meta('prop-todo-1'))?.type);

  const propEvt = await dav('MKCALENDAR', '/calendars/admin/prop-evt-1/', {
    body: mkcalendarWithProps(['VEVENT'], { name: '属性-事件', color: '#112233ff', order: 7 }),
    headers: { 'Content-Type': 'application/xml' },
  });
  eq('G1 MKCALENDAR(VEVENT-only, color+order) -> 201', 201, propEvt.status);
  eq('G2 落库 type=vevent', 'vevent', (await meta('prop-evt-1'))?.type);
  eq('G3 落库 color', '#112233ff', (await meta('prop-evt-1'))?.color);
  eq('G4 落库 order', 7, (await meta('prop-evt-1'))?.order);
  const propRead = await dav('PROPFIND', '/calendars/admin/prop-evt-1/', {
    body: PROPFIND_PROPS,
    headers: { Depth: '0', 'Content-Type': 'application/xml' },
  });
  ok('G5 PROPFIND 读回 IC:calendar-color', propRead.text.includes('<IC:calendar-color>#112233ff</IC:calendar-color>'));
  ok('G6 PROPFIND 读回 IC:calendar-order=7', propRead.text.includes('<IC:calendar-order>7</IC:calendar-order>'));
  ok('G7 现有 displayorder 仍为 7', propRead.text.includes('<D:displayorder>7</D:displayorder>'));
  ok('G8 混合集合判断不受影响（仍只宣告 VEVENT）', !propRead.text.includes('VTODO'));

  const badColor = await dav('MKCALENDAR', '/calendars/admin/prop-bad-1/', {
    body: mkcalendarWithProps(['VEVENT'], { name: '属性-非法色', color: 'not-a-color' }),
    headers: { 'Content-Type': 'application/xml' },
  });
  eq('H1 非法 color 仍建库 -> 201', 201, badColor.status);
  eq('H2 非法 color 忽略（保留默认）', '#3272d9', (await meta('prop-bad-1'))?.color);

  const patchOk = await dav('PROPPATCH', '/calendars/admin/prop-evt-1/', {
    body: proppatch('<D:set><D:prop><IC:calendar-order>12</IC:calendar-order></D:prop></D:set>'),
    headers: { 'Content-Type': 'application/xml' },
  });
  eq('I1 PROPPATCH calendar-order -> 207', 207, patchOk.status);
  ok('I2 200 propstat 回 IC:calendar-order', patchOk.text.includes('<IC:calendar-order/>')
    && patchOk.text.includes('HTTP/1.1 200 OK'));
  eq('I3 落库 order=12', 12, (await meta('prop-evt-1'))?.order);

  const patchBad = await dav('PROPPATCH', '/calendars/admin/prop-evt-1/', {
    body: proppatch('<D:set><D:prop><IC:calendar-order>abc</IC:calendar-order></D:prop></D:set>'),
    headers: { 'Content-Type': 'application/xml' },
  });
  ok('I4 非法 order -> 403 propstat', patchBad.text.includes('HTTP/1.1 403 Forbidden'));
  eq('I5 非法 order 不改原值', 12, (await meta('prop-evt-1'))?.order);

  const patchRemove = await dav('PROPPATCH', '/calendars/admin/prop-evt-1/', {
    body: proppatch('<D:remove><D:prop><IC:calendar-order/></D:prop></D:remove>'),
    headers: { 'Content-Type': 'application/xml' },
  });
  eq('I6 PROPPATCH remove calendar-order -> 207', 207, patchRemove.status);
  eq('I7 remove 回默认 0', 0, (await meta('prop-evt-1'))?.order);
} catch (err) {
  fail += 1;
  console.log('[FAIL] 未捕获异常', err && err.stack ? err.stack : err);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`SUMMARY: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
