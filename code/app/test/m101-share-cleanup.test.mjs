#!/usr/bin/env node
/**
 * 1.0.0 P1「共享残留与刷新」后端测试（真服务 + 真文件 + 真会话）。
 *
 * 覆盖任务书（1.0.0-P1-共享残留与刷新-任务书-开发.md）两条后端必修：
 *   ① 删除账号：别人日历 shares 里摘掉该 uid、删他的邀请收件箱、删他发出仍在别人收件箱里的邀请；
 *   ② 删除日历：删指向它的「待接受」邀请；恢复后 meta.shares 与删除前一致。
 *
 * Usage（cwd = code/）：node app/test/m101-share-cleanup.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-101-share-cleanup');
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
// store root = config.calendarsDir = path.join(varDir, 'calendars')（见 app/server.mjs:265-267）
const INVITES_ROOT = path.join(TMP, 'calendars', '.invites');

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

const bob = await createUser('bob101', '鲍勃');
const carol = await createUser('carol101', '卡罗尔');
const dave = await createUser('dave101', '戴夫');
const erin = await createUser('erin101', '艾琳');
const bSession = await login('bob101', 'bob101-pass-12345');
const cSession = await login('carol101', 'carol101-pass-12345');
const dSession = await login('dave101', 'dave101-pass-12345');
const eSession = await login('erin101', 'erin101-pass-12345');
eq('B 登录', 200, bSession.status);
eq('E 登录', 200, eSession.status);

async function createCalendar(session, displayName) {
  const res = await raw('/api/v1/calendars', {
    method: 'POST', cookie: session.cookie, csrf: session.csrf,
    body: { displayName, color: '#3272d9' },
  });
  return { status: res.status, id: res.body && res.body.calendar && res.body.calendar.id };
}

async function invite(session, calendarId, toUserId, role = 'read') {
  return raw(`/api/v1/calendars/${calendarId}/shares`, {
    method: 'POST', cookie: session.cookie, csrf: session.csrf,
    body: { toUserId, role },
  });
}

async function invitesFor(session) {
  return raw('/api/v1/shares/invites', { cookie: session.cookie });
}

async function acceptInvite(calendarId, session) {
  const list = await invitesFor(session);
  const item = (list.body && list.body.invites || []).find((entry) => entry.calendarId === calendarId);
  if (!item) return { status: 0, body: null };
  return raw(`/api/v1/shares/invites/${item.id}/accept`, {
    method: 'POST', cookie: session.cookie, csrf: session.csrf, body: {},
  });
}

const adminCalendars = async () => raw('/api/v1/calendars', { cookie: admin.cookie });
const sharesOf = (list, calendarId) => {
  const cal = (list.body && list.body.calendars || []).find((item) => item.id === calendarId);
  return (cal && Array.isArray(cal.shares) ? cal.shares : []).map((item) => item.uid);
};
const invitesOf = (list, calendarId) => (list.body && list.body.invites || []).filter((item) => item.calendarId === calendarId);

/* ------------------------------------------------ ① 删 B：摘掉 shares 引用 */
const calX = await createCalendar(admin, '清理用日历 X');
eq('① A 建日历 X', 201, calX.status);
eq('① A 邀 B（只读）→ 201', 201, (await invite(admin, calX.id, bob.id)).status);
eq('① B 接受 → 200', 200, (await acceptInvite(calX.id, bSession)).status);
let listA = await adminCalendars();
eq('① 删除前 A 的日历 X 含 B', true, sharesOf(listA, calX.id).includes(bob.id));

/* ------------------------------------------------ ② 删 B：收件箱整目录 */
const calY = await createCalendar(admin, '清理用日历 Y');
eq('② A 建日历 Y', 201, calY.status);
eq('② A 邀 B（待接受）→ 201', 201, (await invite(admin, calY.id, bob.id)).status);
let listB = await invitesFor(bSession);
eq('② 删除前 B 收件箱有日历 Y 的邀请', 1, invitesOf(listB, calY.id).length);
ok('② 删除前 B 的收件箱目录存在', fs.existsSync(path.join(INVITES_ROOT, bob.id)));

/* ------------------------------------------------ ③ 删发起人：他发出的邀请消失 */
const calD = await createCalendar(dSession, '戴夫的日历 D');
eq('③ 戴夫建日历 D', 201, calD.status);
eq('③ 戴夫邀 B（待接受）→ 201', 201, (await invite(dSession, calD.id, bob.id)).status);
listB = await invitesFor(bSession);
eq('③ 删除前 B 收到戴夫的邀请', 1, invitesOf(listB, calD.id).length);

const delDave = await raw(`/api/v1/admin/users/${dave.id}`, {
  method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
});
eq('③ 删除账号戴夫 → 200', 200, delDave.status);
listB = await invitesFor(bSession);
eq('③ 删除后 B 不再看到戴夫的邀请', 0, invitesOf(listB, calD.id).length);
eq('③ 删除后 B 仍看到日历 Y 的邀请', 1, invitesOf(listB, calY.id).length);
ok('③ 戴夫的数据目录已删', !fs.existsSync(path.join(TMP, dave.id)));

/* ------------------------------------------------ ④ 删 B：两件事一起做 */
const delBob = await raw(`/api/v1/admin/users/${bob.id}`, {
  method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
});
eq('④ 删除账号 B → 200', 200, delBob.status);
listA = await adminCalendars();
eq('④ A 的日历 X 不再含 B', 0, sharesOf(listA, calX.id).filter((uid) => uid === bob.id).length);
eq('④ A 的日历 Y 的 shares 为空', 0, sharesOf(listA, calY.id).length);
ok('④ B 的收件箱目录已删', !fs.existsSync(path.join(INVITES_ROOT, bob.id)));

const writeAfter = await raw(`/api/v1/kv/cal:${calX.id}:evt:after-delete`, {
  method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
  body: { title: '删人后 A 仍能写', start: Date.UTC(2026, 7, 5, 1), end: Date.UTC(2026, 7, 5, 2) },
});
eq('④ A 仍能写自己的日历 X → 201', 201, writeAfter.status);
const readAfter = await raw(`/api/v1/kv/cal:${calX.id}:evt:after-delete`, { cookie: admin.cookie });
eq('④ A 仍能读自己的日历 X → 200', 200, readAfter.status);
eq('④ 读到刚写的事件标题', '删人后 A 仍能写', readAfter.body && readAfter.body.value && readAfter.body.value.title);

/* ------------------------------------------------ ⑤ 删日历：清邀请、恢复保 shares */
const calW = await createCalendar(admin, '清理用日历 W');
eq('⑤ A 建日历 W', 201, calW.status);
eq('⑤ A 把 W 共享给 C → 201', 201, (await invite(admin, calW.id, carol.id)).status);
eq('⑤ C 接受 W → 200', 200, (await acceptInvite(calW.id, cSession)).status);
eq('⑤ A 把 W 邀 E（待接受）→ 201', 201, (await invite(admin, calW.id, erin.id)).status);
let listE = await invitesFor(eSession);
eq('⑤ 删除前 E 收件箱有 W 的邀请', 1, invitesOf(listE, calW.id).length);
listA = await adminCalendars();
eq('⑤ 删除前 W 的 shares 含 C', true, sharesOf(listA, calW.id).includes(carol.id));

const delCal = await raw(`/api/v1/calendars/${calW.id}?confirm=1`, {
  method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
});
eq('⑤ A 删日历 W → 200', 200, delCal.status);
listE = await invitesFor(eSession);
eq('⑤ 删除后 E 收件箱不再有 W 的邀请', 0, invitesOf(listE, calW.id).length);

const restoreCal = await raw(`/api/v1/calendars/${calW.id}/restore`, {
  method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: {},
});
eq('⑤ 恢复日历 W → 200', 200, restoreCal.status);
listA = await adminCalendars();
eq('⑤ 恢复后 W 的 shares 仍含 C', true, sharesOf(listA, calW.id).includes(carol.id));
const cList = await raw('/api/v1/calendars', { cookie: cSession.cookie });
ok('⑤ 恢复后 C 仍能看到共享日历 W', Boolean((cList.body && cList.body.calendars || []).find((cal) => cal.id === calW.id)));

/* ------------------------------------------------ 汇总 */
console.log(`SUMMARY checks=${results.length} failed=${failures} passed=${results.length - failures}`);
await new Promise((resolve) => server.close(resolve));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failures === 0 ? 0 : 1);
