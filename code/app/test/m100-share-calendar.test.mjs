#!/usr/bin/env node
/**
 * 1.0.0 P1：日历共享后端（真服务 + 真文件 + 真会话）。
 *
 * 覆盖任务书 §7 八条：
 *   ① A 建日历邀请 B 只读 → B 列表出现 shared:true / role:read / sharedBy；
 *   ② B 只读档：读对象 200，写对象 403 calendar_read_only，改 meta 403 calendar_forbidden；
 *   ③ A 把 B 提到 write → B 写对象 201，改 meta 仍 403；
 *   ④ B 拒绝邀请 → 邀请消失、日历不出现在 B 的列表；
 *   ⑤ C 未受邀：列表看不到、直请改 meta 404；
 *   ⑥ 重复邀请 409；
 *   ⑦ GET /api/v1/users 只回 id + displayName，不含角色/密码；
 *   ⑧ CalDAV：共享集合出现在接受方 calendar-home，read 档 PUT 403；
 *   ⑨ 共享日历经 `cal:<id>:evt:` 前缀列表对接受方可见（月视图路径），
 *      read 档写该前缀 403，未接受者列表为空。
 *
 * Usage（cwd = code/）：node app/test/m100-share-calendar.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-100-share');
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
  return { status: res.status, text, body: parsed, headers: res.headers };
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

function basic(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

async function dav(user, pass, method, p, { body = '', depth = null, contentType = 'application/xml' } = {}) {
  const headers = { Authorization: basic(user, pass), 'Content-Type': contentType };
  if (depth != null) headers.Depth = String(depth);
  const res = await fetch(`${BASE}${p}`, { method, headers, body: method === 'PUT' ? body : body || undefined });
  return { status: res.status, text: await res.text() };
}

const ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//FnCal//Share//CN',
  'BEGIN:VEVENT',
  'UID:share-1@test',
  'DTSTAMP:20260801T000000Z',
  'DTSTART:20260802T010000Z',
  'DTEND:20260802T020000Z',
  'SUMMARY:共享日历事件',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n');

const admin = await login('admin', 'admin-pass-123');
eq('管理员登录', 200, admin.status);

async function createUser(username, displayName) {
  const res = await raw('/api/v1/admin/users', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { username, displayName, password: `${username}-pass-12345`, role: 'user' },
  });
  eq(`创建用户 ${username}`, 201, res.status);
  return res.body && res.body.user;
}

const bob = await createUser('bob100', '鲍勃');
const carol = await createUser('carol100', '卡罗尔');
const bSession = await login('bob100', 'bob100-pass-12345');
const cSession = await login('carol100', 'carol100-pass-12345');
eq('B 登录', 200, bSession.status);
eq('C 登录', 200, cSession.status);

const created = await raw('/api/v1/calendars', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { displayName: '团队项目', color: '#3272d9' },
});
eq('A 建日历', 201, created.status);
const calId = created.body && created.body.calendar && created.body.calendar.id;
ok('拿到日历 id', Boolean(calId), String(calId));

// A 先放一条事件，供 B 只读读取。
const putEvent = await raw(`/api/v1/kv/cal:${calId}:evt:share-1`, {
  method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
  body: { title: '共享日历事件', start: Date.UTC(2026, 7, 2, 1), end: Date.UTC(2026, 7, 2, 2) },
});
eq('A 写事件', 201, putEvent.status);

/* -------------------------------------------------- ① A 邀 B 只读 */
const inviteB = await raw(`/api/v1/calendars/${calId}/shares`, {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { toUserId: bob.id, role: 'read' },
});
eq('① A 邀 B（只读）→ 201', 201, inviteB.status);

const invitesB = await raw('/api/v1/shares/invites', { cookie: bSession.cookie });
eq('① B 收到 1 条邀请', 1, invitesB.body && invitesB.body.count);
const inviteId = invitesB.body && invitesB.body.invites && invitesB.body.invites[0] && invitesB.body.invites[0].id;
ok('① 邀请带日历名', Boolean(invitesB.body.invites[0].calendarName), invitesB.body.invites[0].calendarName);

const acceptB = await raw(`/api/v1/shares/invites/${inviteId}/accept`, {
  method: 'POST', cookie: bSession.cookie, csrf: bSession.csrf, body: {},
});
eq('① B 接受邀请 → 200', 200, acceptB.status);

const listB = await raw('/api/v1/calendars', { cookie: bSession.cookie });
const sharedCalB = (listB.body && listB.body.calendars || []).find((cal) => cal.id === calId);
ok('① B 列表出现共享日历', Boolean(sharedCalB));
eq('① shared=true', true, sharedCalB && sharedCalB.shared);
eq('① role=read', 'read', sharedCalB && sharedCalB.role);
eq('① sharedBy=管理员显示名', '管理员', sharedCalB && sharedCalB.sharedBy);

/* -------------------------------------------------- ② 只读档判权 */
const readEvent = await raw(`/api/v1/kv/cal:${calId}:evt:share-1`, { cookie: bSession.cookie });
eq('② B 读对象 200', 200, readEvent.status);
eq('② B 读到标题', '共享日历事件', readEvent.body && readEvent.body.value && readEvent.body.value.title);

const writeEvent = await raw(`/api/v1/kv/cal:${calId}:evt:share-2`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: 'B 想写', start: Date.UTC(2026, 7, 3, 1), end: Date.UTC(2026, 7, 3, 2) },
});
eq('② B 只读档写对象 → 403', 403, writeEvent.status);
eq('② 错误码 calendar_read_only', 'calendar_read_only', writeEvent.body && writeEvent.body.code);

const patchByB = await raw(`/api/v1/calendars/${calId}`, {
  method: 'PATCH', cookie: bSession.cookie, csrf: bSession.csrf, body: { displayName: 'B 改名' },
});
eq('② B 改 meta → 403', 403, patchByB.status);
eq('② 错误码 calendar_forbidden', 'calendar_forbidden', patchByB.body && patchByB.body.code);

/* -------------------------------------------------- ⑧ DAV（read 档，先测） */
const propfindHome = await dav('bob100', 'bob100-pass-12345', 'PROPFIND', '/calendars/bob100/', {
  depth: 1,
  body: '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>',
});
eq('⑧ B DAV 列表 207', 207, propfindHome.status);
ok('⑧ 共享集合出现在 home', propfindHome.text.includes(`/${calId}/`));

const propfindCal = await dav('bob100', 'bob100-pass-12345', 'PROPFIND', `/calendars/bob100/${calId}/`, {
  depth: 1,
  body: '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>',
});
eq('⑧ 共享集合可直接 PROPFIND 207', 207, propfindCal.status);

const davPutRead = await dav('bob100', 'bob100-pass-12345', 'PUT', `/calendars/bob100/${calId}/b100.ics`, {
  body: ICS, contentType: 'text/calendar; charset=utf-8',
});
eq('⑧ read 档 DAV PUT → 403', 403, davPutRead.status);
const davListAfter = await dav('bob100', 'bob100-pass-12345', 'PROPFIND', `/calendars/bob100/${calId}/`, {
  depth: 1,
  body: '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>',
});
ok('⑧ read 档写入被拦后集合里没有 b100.ics', !davListAfter.text.includes('b100.ics'));

/* -------------------------------------------------- ③ 提到 write */
const patchRole = await raw(`/api/v1/calendars/${calId}/shares/${bob.id}`, {
  method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf, body: { role: 'write' },
});
eq('③ A 把 B 提到 write → 200', 200, patchRole.status);
eq('③ 回写 role=write', 'write', patchRole.body && patchRole.body.role);

const listB2 = await raw('/api/v1/calendars', { cookie: bSession.cookie });
const sharedCalB2 = (listB2.body && listB2.body.calendars || []).find((cal) => cal.id === calId);
eq('③ B 列表 role=write', 'write', sharedCalB2 && sharedCalB2.role);
eq('③ write 档 readOnly 不为 true', false, Boolean(sharedCalB2 && sharedCalB2.readOnly));

// 1.0.19 G2：读写档成员不能新建日程（只能编辑已有内容）。
const writeEvent2 = await raw(`/api/v1/kv/cal:${calId}:evt:share-2`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: 'B 写入成功', start: Date.UTC(2026, 7, 3, 1), end: Date.UTC(2026, 7, 3, 2) },
});
eq('③ B write 档新建对象 → 403', 403, writeEvent2.status);
eq('③ 错误码 shared_create_forbidden', 'shared_create_forbidden', writeEvent2.body && writeEvent2.body.code);

const editEvent2 = await raw(`/api/v1/kv/cal:${calId}:evt:share-1`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: 'B 写入成功', start: Date.UTC(2026, 7, 2, 1), end: Date.UTC(2026, 7, 2, 2) },
});
eq('③ B write 档编辑已有日程 → 200', 200, editEvent2.status);

const readByA = await raw(`/api/v1/kv/cal:${calId}:evt:share-1`, { cookie: admin.cookie });
eq('③ A 能读到 B 改的事件', 200, readByA.status);
eq('③ 事件标题', 'B 写入成功', readByA.body && readByA.body.value && readByA.body.value.title);

const patchByB2 = await raw(`/api/v1/calendars/${calId}`, {
  method: 'PATCH', cookie: bSession.cookie, csrf: bSession.csrf, body: { displayName: 'B 改名' },
});
eq('③ write 档改 meta 仍 403', 403, patchByB2.status);

const davPutWrite = await dav('bob100', 'bob100-pass-12345', 'PUT', `/calendars/bob100/${calId}/b100.ics`, {
  body: ICS, contentType: 'text/calendar; charset=utf-8',
});
// 1.0.19 G2：读写档成员在 CalDAV 下同样不能新建日程（与 REST 同口径）。
ok('③ write 档 DAV 新建对象 → 403', davPutWrite.status === 403, String(davPutWrite.status));

/* -------------------------------------------------- ④ B 拒绝 / 收回 */
const inviteC = await raw(`/api/v1/calendars/${calId}/shares`, {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { toUserId: carol.id, role: 'read' },
});
eq('④ A 邀 C → 201', 201, inviteC.status);
const invitesC = await raw('/api/v1/shares/invites', { cookie: cSession.cookie });
eq('④ C 收到 1 条邀请', 1, invitesC.body && invitesC.body.count);
const cInviteId = invitesC.body.invites[0].id;
const rejectC = await raw(`/api/v1/shares/invites/${cInviteId}/reject`, {
  method: 'POST', cookie: cSession.cookie, csrf: cSession.csrf, body: {},
});
eq('④ C 拒绝 → 200', 200, rejectC.status);
const invitesC2 = await raw('/api/v1/shares/invites', { cookie: cSession.cookie });
eq('④ 拒绝后邀请消失', 0, invitesC2.body && invitesC2.body.count);
const listC = await raw('/api/v1/calendars', { cookie: cSession.cookie });
eq('④ C 列表没有该日历', false, Boolean((listC.body.calendars || []).find((cal) => cal.id === calId)));

/* -------------------------------------------------- ⑤ 未受邀 C 直请 */
const patchByC = await raw(`/api/v1/calendars/${calId}`, {
  method: 'PATCH', cookie: cSession.cookie, csrf: cSession.csrf, body: { displayName: 'C 改名' },
});
eq('⑤ C 改未受邀日历 → 404', 404, patchByC.status);

const sharesByC = await raw(`/api/v1/calendars/${calId}/shares`, { cookie: cSession.cookie });
eq('⑤ C 读共享名单 → 404', 404, sharesByC.status);

/* -------------------------------------------------- ⑥ 重复邀请 */
const againB = await raw(`/api/v1/calendars/${calId}/shares`, {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { toUserId: bob.id, role: 'read' },
});
eq('⑥ 重复邀请已在名单的 B → 409', 409, againB.status);
eq('⑥ 错误码 already_shared', 'already_shared', againB.body && againB.body.code);

const inviteC2 = await raw(`/api/v1/calendars/${calId}/shares`, {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { toUserId: carol.id, role: 'read' },
});
eq('⑥ 重新邀请 C（已拒绝过）→ 201', 201, inviteC2.status);
const inviteC3 = await raw(`/api/v1/calendars/${calId}/shares`, {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { toUserId: carol.id, role: 'read' },
});
eq('⑥ 待接受期间再邀 C → 409', 409, inviteC3.status);
eq('⑥ 错误码 invite_pending', 'invite_pending', inviteC3.body && inviteC3.body.code);

/* -------------------------------------------------- ⑦ 用户列表 */
const users = await raw('/api/v1/users', { cookie: bSession.cookie });
eq('⑦ 普通用户可读用户列表', 200, users.status);
const usersList = users.body && users.body.users || [];
ok('⑦ 列表非空且不含自己以外的敏感字段', usersList.length >= 2);
ok('⑦ 每项只有 id/displayName', usersList.every((item) => Object.keys(item).every((key) => ['id', 'displayName'].includes(key))));
eq('⑦ 不含 role', false, JSON.stringify(usersList).includes('"role"'));
eq('⑦ 不含 username 之外的凭证字段', false, JSON.stringify(usersList).includes('password'));

const usersByBasic = await raw('/api/v1/users', { headers: { authorization: basic('bob100', 'bob100-pass-12345') } });
eq('⑦ Basic 会话读用户列表 → 200', 200, usersByBasic.status);

/* -------------------------------------------------- 系统日历不可共享 */
const shareDefault = await raw('/api/v1/calendars/default/shares', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
  body: { toUserId: bob.id, role: 'read' },
});
eq('系统日历 default 不可共享 → 400', 400, shareDefault.status);
eq('错误码 calendar_not_shareable', 'calendar_not_shareable', shareDefault.body && shareDefault.body.code);

/* -------------------------------------------------- ⑨ 共享日历经前缀列表可见 */
// 前端月视图按 `cal:<calendarId>:evt:` 前缀逐日克拉（store.js loadSnapshot），
// 后端曾经用 calendarExists 判权限 → 共享日历返回空。这里锁死回归。
// ③ 把 B 提到 write 后一直保留；这里压回只读，验证列表可见 + 写仍被拒。
const backToRead = await raw(`/api/v1/calendars/${calId}/shares/${bob.id}`, {
  method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf, body: { role: 'read' },
});
eq('⑨ B 压回只读 → 200', 200, backToRead.status);

const prefix = `cal:${calId}:evt:`;
const listBModern = await raw(`/api/v1/kv?prefix=${encodeURIComponent(prefix)}`, { cookie: bSession.cookie });
eq('⑨ B 按前缀列表 → 200', 200, listBModern.status);
const bItems = (listBModern.body && listBModern.body.items) || [];
ok('⑨ B 看到共享日历事件 n≥1', bItems.length >= 1, `n=${bItems.length}`);
const bTitles = bItems.map((item) => item.value && item.value.title);
// 1.0.19：③ 中 B 以读写档改过标题（且 DAV 新建已被拦），这里按改后的标题核对列表可见性。
ok('⑨ B 读到的标题对得上', bTitles.includes('B 写入成功'), JSON.stringify(bTitles));

const listBAll = await raw('/api/v1/kv?prefix=cal%3A', { cookie: bSession.cookie });
const bAll = (listBAll.body && listBAll.body.items) || [];
ok('⑨ cal: 总列表也含共享日历事件', bAll.some((item) => item.value && item.value.title === 'B 写入成功'),
  `n=${bAll.length}`);

const writeByBRead = await raw(`/api/v1/kv/cal:${calId}:evt:b-read-denied`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: 'B 越权写', start: Date.UTC(2026, 7, 3, 1), end: Date.UTC(2026, 7, 3, 2) },
});
eq('⑨ B 只读档 PUT 前缀 → 403', 403, writeByBRead.status);
eq('⑨ 错误码 calendar_read_only', 'calendar_read_only', writeByBRead.body && writeByBRead.body.code);

const listCModern = await raw(`/api/v1/kv?prefix=${encodeURIComponent(prefix)}`, { cookie: cSession.cookie });
const cItems = (listCModern.body && listCModern.body.items) || [];
eq('⑨ C 只有 pending、同前缀 → 200', 200, listCModern.status);
eq('⑨ C 读到 0 条', 0, cItems.length);

/* -------------------------------------------------- ⑩ 1.0.0 P1 审查修复回归 */
const { runWithContext } = await import('../lib/request-context.mjs');

// H1：畸形百分号编码不能让请求把分发层打挂。
const badHref = await raw('/api/v1/calendars/%E0%A4%A/shares', { cookie: admin.cookie });
eq('⑩ H1 非法百分号编码 → 400', 400, badHref.status);
eq('⑩ H1 错误码 invalid_id', 'invalid_id', badHref.body && badHref.body.code);
const afterBad = await raw('/api/v1/calendars', { cookie: admin.cookie });
eq('⑩ H1 同进程紧接请求仍 200', 200, afterBad.status);

// M5：非法档位要被拒，read/write 正常。
const badRole = await raw(`/api/v1/calendars/${calId}/shares/${bob.id}`, {
  method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf, body: { role: 'rw' },
});
eq('⑩ M5 非法档位 rw → 400', 400, badRole.status);
eq('⑩ M5 错误码 invalid_role', 'invalid_role', badRole.body && badRole.body.code);
const readAgain = await raw(`/api/v1/calendars/${calId}/shares/${bob.id}`, {
  method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf, body: { role: 'read' },
});
eq('⑩ M5 合法档位 read → 200', 200, readAgain.status);

// M3：发起人自己的日历视图不能因为 meta.role 为 undefined 就丢掉 shares 名单。
const adminList = await raw('/api/v1/calendars', { cookie: admin.cookie });
const adminCal = (adminList.body && adminList.body.calendars || []).find((cal) => cal.id === calId) || {};
ok('⑩ M3 发起人视图仍带 shares 名单',
  Array.isArray(adminCal.shares) && adminCal.shares.some((item) => item.uid === bob.id),
  JSON.stringify(adminCal.shares || null));

// M1：共享权限缓存必须失效——read→write 之后下一次写立刻不再 403。
const cal3 = await raw('/api/v1/calendars', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { displayName: 'M1 缓存日历' },
});
const cal3Id = cal3.body && cal3.body.calendar && cal3.body.calendar.id;
const invite3 = await raw(`/api/v1/calendars/${cal3Id}/shares`, {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { toUserId: bob.id, role: 'read' },
});
eq('⑩ M1 邀请 B（read）→ 201', 201, invite3.status);
const invitesB3 = await raw('/api/v1/shares/invites', { cookie: bSession.cookie });
const invite3Id = (invitesB3.body.invites.find((item) => item.calendarId === cal3Id) || {}).id;
const accept3 = await raw(`/api/v1/shares/invites/${invite3Id}/accept`, {
  method: 'POST', cookie: bSession.cookie, csrf: bSession.csrf, body: {},
});
eq('⑩ M1 B 接受 → 200', 200, accept3.status);
const putBefore = await raw(`/api/v1/kv/cal:${cal3Id}:evt:m1-before`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: 'M1 前', start: Date.UTC(2026, 7, 4, 1), end: Date.UTC(2026, 7, 4, 2) },
});
eq('⑩ M1 read 档写 → 403', 403, putBefore.status);
const toWrite = await raw(`/api/v1/calendars/${cal3Id}/shares/${bob.id}`, {
  method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf, body: { role: 'write' },
});
eq('⑩ M1 A 提 B 到 write → 200', 200, toWrite.status);
const seedM1 = await raw(`/api/v1/kv/cal:${cal3Id}:evt:m1-edit`, {
  method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
  body: { title: 'M1 初始', start: Date.UTC(2026, 7, 4, 3), end: Date.UTC(2026, 7, 4, 4) },
});
eq('⑩ M1 发起人先建一条已有日程 → 201', 201, seedM1.status);
const putAfter = await raw(`/api/v1/kv/cal:${cal3Id}:evt:m1-edit`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: 'M1 后', start: Date.UTC(2026, 7, 4, 3), end: Date.UTC(2026, 7, 4, 4) },
});
eq('⑩ M1 改档后立刻可编辑已有日程 → 200', 200, putAfter.status);
const putCreateAfter = await raw(`/api/v1/kv/cal:${cal3Id}:evt:m1-after`, {
  method: 'PUT', cookie: bSession.cookie, csrf: bSession.csrf,
  body: { title: 'M1 后', start: Date.UTC(2026, 7, 4, 3), end: Date.UTC(2026, 7, 4, 4) },
});
eq('⑩ M1 改档后仍不能新建 → 403', 403, putCreateAfter.status);

// M4：同一对「用户+日历」并发发两次邀请，收件箱只能有一条。
const dave = await createUser('dave100', '戴夫');
const daveSession = await login('dave100', 'dave100-pass-12345');
const [daveInvite1, daveInvite2] = await Promise.all([
  raw(`/api/v1/calendars/${cal3Id}/shares`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { toUserId: dave.id, role: 'read' },
  }),
  raw(`/api/v1/calendars/${cal3Id}/shares`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { toUserId: dave.id, role: 'read' },
  }),
]);
const daveInbox = await raw('/api/v1/shares/invites', { cookie: daveSession.cookie });
eq('⑩ M4 并发两次发同一邀请 → 收件箱 1 条', 1, daveInbox.body && daveInbox.body.count,
  `status=${daveInvite1.status}/${daveInvite2.status}`);

// H2：两个用户同时接受同一日历的两条邀请，不能互相覆盖成员的读改写。
const cal2 = await raw('/api/v1/calendars', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { displayName: 'H2 并发接受' },
});
const cal2Id = cal2.body && cal2.body.calendar && cal2.body.calendar.id;
for (const uid of [bob.id, carol.id]) {
  const inv = await raw(`/api/v1/calendars/${cal2Id}/shares`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { toUserId: uid, role: 'read' },
  });
  eq(`⑩ H2 邀请 ${uid === bob.id ? 'B' : 'C'} → 201`, 201, inv.status);
}
const inboxB2 = await raw('/api/v1/shares/invites', { cookie: bSession.cookie });
const inboxC2 = await raw('/api/v1/shares/invites', { cookie: cSession.cookie });
const invB2 = inboxB2.body.invites.find((item) => item.calendarId === cal2Id);
const invC2 = inboxC2.body.invites.find((item) => item.calendarId === cal2Id);
const [accB2, accC2] = await Promise.all([
  raw(`/api/v1/shares/invites/${invB2.id}/accept`, {
    method: 'POST', cookie: bSession.cookie, csrf: bSession.csrf, body: {},
  }),
  raw(`/api/v1/shares/invites/${invC2.id}/accept`, {
    method: 'POST', cookie: cSession.cookie, csrf: cSession.csrf, body: {},
  }),
]);
eq('⑩ H2 B 接受 → 200', 200, accB2.status);
eq('⑩ H2 C 接受 → 200', 200, accC2.status);
const shares2 = await raw(`/api/v1/calendars/${cal2Id}/shares`, { cookie: admin.cookie });
const members2 = (shares2.body && shares2.body.shares) || [];
eq('⑩ H2 两次并发接受后成员 2 条（互不覆盖）', 2, members2.length,
  JSON.stringify(members2.map((item) => item.uid)));
ok('⑩ H2 两位成员都在', members2.some((item) => item.uid === bob.id) && members2.some((item) => item.uid === carol.id));

// M2：B 自己有 personal，A 也共享 personal 给 B → DAV home 两个集合，href 不同、内容各归各。
const adminAccount = (await app.accounts.listPublic()).find((item) => item.role === 'admin');
const mkA = await runWithContext({ userId: adminAccount.id }, () => app.store.createCalendar('personal', { displayName: 'A 个人' }));
const mkB = await runWithContext({ userId: bob.id }, () => app.store.createCalendar('personal', { displayName: 'B 个人' }));
ok('⑩ M2 A 建 personal', Boolean(mkA && mkA.created), JSON.stringify(mkA && mkA.error || ''));
ok('⑩ M2 B 建 personal', Boolean(mkB && mkB.created), JSON.stringify(mkB && mkB.error || ''));
const putPersonal = await raw('/api/v1/kv/cal:personal:evt:m2-a', {
  method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
  body: { title: '影子共享事件', start: Date.UTC(2026, 7, 5, 1), end: Date.UTC(2026, 7, 5, 2) },
});
eq('⑩ M2 A 写 personal 事件 → 201', 201, putPersonal.status);
const invM2 = await raw('/api/v1/calendars/personal/shares', {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: { toUserId: bob.id, role: 'read' },
});
eq('⑩ M2 A 共享 personal 给 B → 201', 201, invM2.status);
const inboxB3 = await raw('/api/v1/shares/invites', { cookie: bSession.cookie });
const invM2Id = (inboxB3.body.invites.find((item) => item.calendarId === 'personal') || {}).id;
const accM2 = await raw(`/api/v1/shares/invites/${invM2Id}/accept`, {
  method: 'POST', cookie: bSession.cookie, csrf: bSession.csrf, body: {},
});
eq('⑩ M2 B 接受 → 200', 200, accM2.status);
const home = await dav('bob100', 'bob100-pass-12345', 'PROPFIND', '/calendars/bob100/', { depth: 1 });
const homeHrefs = [...home.text.matchAll(/<D:href>([^<]+)<\/D:href>/g)].map((m) => m[1]);
const personalHrefs = homeHrefs.filter((href) => /\/personal(~[^/]+)?\/$/.test(href));
eq('⑩ M2 home 里两个 personal 集合', 2, personalHrefs.length, JSON.stringify(personalHrefs));
ok('⑩ M2 共享集合 href 带 ~owner 段', personalHrefs.some((href) => href.includes('personal~')));
const shadowHref = personalHrefs.find((href) => href.includes('~')) || '';
const ownHref = personalHrefs.find((href) => !href.includes('~')) || '';
const shadowGet = await dav('bob100', 'bob100-pass-12345', 'GET', `${shadowHref}m2-a.ics`);
eq('⑩ M2 影子集合 GET 事件 → 200', 200, shadowGet.status);
ok('⑩ M2 影子集合读到 A 的事件', shadowGet.text.includes('影子共享事件'));
const ownList = await dav('bob100', 'bob100-pass-12345', 'PROPFIND', ownHref, { depth: 1 });
ok('⑩ M2 自己的 personal 不含 A 的事件', !ownList.text.includes('影子共享事件'));

/* -------------------------------------------------- 收尾 */
await new Promise((resolve) => server.close(resolve));
const passed = results.filter((item) => item.pass).length;
console.log(`SUMMARY checks=${results.length} failed=${failures} passed=${passed}`);
if (failures > 0) process.exitCode = 1;
