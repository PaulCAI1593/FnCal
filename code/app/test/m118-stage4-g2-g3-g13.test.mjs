#!/usr/bin/env node
/**
 * 1.0.19 阶段 4 收尾（G2 / G3 / G13 / H6）：
 *   G2 共享日历成员自动补进全部日程的锁定参与者（新成员接受补进、角色随日历档、退出/移除摘除）；
 *   G3 共享日历日程只允许日历成员作本地账号参与者，非成员由服务端拒绝（REST 与存储写路径一致）；
 *   G13/H6 共享日程参与人主动退出、待确认受邀人拒绝（保留灰色纯文字名）、最后一名降为个人日程；
 *       共享日历下的日程不能按参与人退出；非参与人 404；已接受不能拒绝。
 *
 * 用法（cwd = code）：node app/test/m118-stage4-g2-g3-g13.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-118-g2-g3-g13');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');
const { runWithContext } = await import('../lib/request-context.mjs');

let failures = 0;
let passes = 0;
function record(name, expected, actual, pass, detail = '') {
  if (pass) passes += 1;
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
const accountsList = await app.accounts.listPublic();
const adminId = accountsList.find((item) => item.role === 'admin').id;

async function mkUser(username, displayName) {
  const mk = await raw('/api/v1/admin/users', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { username, displayName, password: `${username}-pass-12345`, role: 'user' },
  });
  return { id: mk.body && mk.body.user && mk.body.user.id, mk };
}
const aliceInfo = await mkUser('alice118', '爱丽丝');
const bobInfo = await mkUser('bob118', '鲍勃');
const carolInfo = await mkUser('carol118', '卡罗尔');
const daveInfo = await mkUser('dave118', '戴夫');
const erinInfo = await mkUser('erin118', '艾琳');
const aliceId = aliceInfo.id;
const bobId = bobInfo.id;
const carolId = carolInfo.id;
const daveId = daveInfo.id;
const erinId = erinInfo.id;
ok('创建 5 个测试账号', aliceId && bobId && carolId && daveId && erinId);
const alice = await login('alice118', 'alice118-pass-12345');
const bob = await login('bob118', 'bob118-pass-12345');
const carol = await login('carol118', 'carol118-pass-12345');
const dave = await login('dave118', 'dave118-pass-12345');
const erin = await login('erin118', 'erin118-pass-12345');
eq('alice 登录', 200, alice.status);
eq('bob 登录', 200, bob.status);
eq('carol 登录', 200, carol.status);
eq('dave 登录', 200, dave.status);
eq('erin 登录', 200, erin.status);

function icsOf(userId, calendarId, uid) {
  const file = path.join(app.store.root, userId, calendarId, 'objects', `${uid}.ics`);
  return fs.readFileSync(file, 'utf8');
}
function unfolded(text) {
  return String(text || '').split(/\r?\n/).reduce((acc, line) => {
    if (/^[ \t]/.test(line) && acc.length) acc[acc.length - 1] += line.slice(1);
    else acc.push(line);
    return acc;
  }, []).join('\n');
}
function hasParticipant(userId, calendarId, uid, targetUid) {
  return new RegExp(`X-FNCAL-PARTICIPANT;UID="${targetUid}"`).test(unfolded(icsOf(userId, calendarId, uid)));
}
function participantLine(text, targetUid) {
  const lines = unfolded(text).split(/\r?\n/).filter((line) => line.includes('X-FNCAL-PARTICIPANT') && line.includes(`UID="${targetUid}"`));
  return lines[0] || '';
}
function readSettings(userId) {
  const file = path.join(app.store.root, userId, '.data', 'settings.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
function writeSettings(userId, data) {
  const file = path.join(app.store.root, userId, '.data', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

const start = Date.UTC(2026, 11, 20, 9);
const end = Date.UTC(2026, 11, 20, 10);

try {
  /* ------------------------------ 准备共享日历 ------------------------------ */
  const createdCal = await runWithContext({ userId: aliceId }, () => app.store.createCalendar('work118', { displayName: '团队日历 118' }));
  ok('alice 建团队日历 work118', createdCal);
  // 共享之前已存在的日程 e1（没有参与者行）。
  const e1 = await raw('/api/v1/kv/cal:work118:evt:e1-118', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: { title: '共享前已有日程', start, end },
  });
  eq('G2 共享前在团队日历建 e1 → 201', 201, e1.status);
  ok('G2 e1 共享前没有参与者行', !hasParticipant(aliceId, 'work118', 'e1-118', bobId));

  const invBob = await raw('/api/v1/calendars/work118/shares', {
    method: 'POST', cookie: alice.cookie, csrf: alice.csrf, body: { toUserId: bobId, role: 'write' },
  });
  const invCarol = await raw('/api/v1/calendars/work118/shares', {
    method: 'POST', cookie: alice.cookie, csrf: alice.csrf, body: { toUserId: carolId, role: 'read' },
  });
  eq('G2 邀请 bob(write) → 201', 201, invBob.status);
  eq('G2 邀请 carol(read) → 201', 201, invCarol.status);
  const accBob = await raw(`/api/v1/shares/invites/${invBob.body.invite.id}/accept`, { method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: {} });
  const accCarol = await raw(`/api/v1/shares/invites/${invCarol.body.invite.id}/accept`, { method: 'POST', cookie: carol.cookie, csrf: carol.csrf, body: {} });
  eq('G2 bob 接受 → 200', 200, accBob.status);
  eq('G2 carol 接受 → 200', 200, accCarol.status);

  const e1Text = unfolded(icsOf(aliceId, 'work118', 'e1-118'));
  ok('G2 接受后 e1 补进 bob 锁定参与者', participantLine(e1Text, bobId).includes('ROLE=write') && participantLine(e1Text, bobId).includes('STATUS=accepted'));
  ok('G2 接受后 e1 补进 carol 锁定参与者(只读)', participantLine(e1Text, carolId).includes('ROLE=read') && participantLine(e1Text, carolId).includes('STATUS=accepted'));
  ok('G2 接受后 e1 写出发起人行', e1Text.includes(`X-FNCAL-ORGANIZER-UID:${aliceId}`));
  const meta118 = await runWithContext({ userId: aliceId }, () => app.store.readCalendarMeta('work118'));
  ok('G2 共享名单保留成员显示名', (meta118.shares || []).some((item) => item.uid === bobId && item.name === '鲍勃'));

  /* ------------------------------ G2 新日程自动补进 ------------------------------ */
  const e2 = await raw('/api/v1/kv/cal:work118:evt:e2-118', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: { title: '共享后新建日程', start, end },
  });
  eq('G2 共享后发起人新建 e2 → 201', 201, e2.status);
  const e2Text = unfolded(icsOf(aliceId, 'work118', 'e2-118'));
  ok('G2 新日程自动带 bob 已接受', participantLine(e2Text, bobId).includes('ROLE=write') && participantLine(e2Text, bobId).includes('STATUS=accepted'));
  ok('G2 新日程自动带 carol 已接受', participantLine(e2Text, carolId).includes('ROLE=read') && participantLine(e2Text, carolId).includes('STATUS=accepted'));

  /* ------------------------------ G3 非成员拒绝 ------------------------------ */
  const nonMember = await raw('/api/v1/kv/cal:work118:evt:e2-118', {
    method: 'PUT', cookie: bob.cookie, csrf: bob.csrf,
    body: {
      title: '成员想加非成员', start, end,
      guests: [
        { uid: bobId, name: '鲍勃', role: 'write', status: 'accepted' },
        { uid: carolId, name: '卡罗尔', role: 'read', status: 'accepted' },
        { uid: erinId, name: '艾琳', role: 'read', status: 'accepted' },
      ],
    },
  });
  eq('G3 成员加非成员本地账号参与人 → 403', 403, nonMember.status);
  eq('G3 错误码 participant_not_member', 'participant_not_member', nonMember.body && nonMember.body.code);

  /* ------------------------------ G2 成员改参与者被锁定 ------------------------------ */
  const lockedTry = await raw('/api/v1/kv/cal:work118:evt:e2-118', {
    method: 'PUT', cookie: bob.cookie, csrf: bob.csrf,
    body: {
      title: '成员改标题并试图改参与者', start, end,
      guests: [
        { uid: bobId, name: '鲍勃', role: 'read', status: 'declined' },
        { uid: carolId, name: '卡罗尔', role: 'write', status: 'needs-action' },
      ],
    },
  });
  eq('G2 成员改标题（附带改成员行）→ 200', 200, lockedTry.status);
  const e2After = unfolded(icsOf(aliceId, 'work118', 'e2-118'));
  ok('G2 成员行权限被强制跟日历档（bob=write）', participantLine(e2After, bobId).includes('ROLE=write'));
  ok('G2 成员行状态被强制已接受（bob）', participantLine(e2After, bobId).includes('STATUS=accepted'));
  ok('G2 成员行权限被强制跟日历档（carol=read）', participantLine(e2After, carolId).includes('ROLE=read'));
  ok('G2 成员行状态被强制已接受（carol）', participantLine(e2After, carolId).includes('STATUS=accepted'));

  /* ------------------------------ G2 新成员接受补进已有日程 ------------------------------ */
  const invDave = await raw('/api/v1/calendars/work118/shares', {
    method: 'POST', cookie: alice.cookie, csrf: alice.csrf, body: { toUserId: daveId, role: 'write' },
  });
  eq('G2 邀请 dave → 201', 201, invDave.status);
  const accDave = await raw(`/api/v1/shares/invites/${invDave.body.invite.id}/accept`, { method: 'POST', cookie: dave.cookie, csrf: dave.csrf, body: {} });
  eq('G2 dave 接受 → 200', 200, accDave.status);
  ok('G2 dave 接受后补进已有日程 e1', participantLine(unfolded(icsOf(aliceId, 'work118', 'e1-118')), daveId).includes('STATUS=accepted'));
  ok('G2 dave 接受后补进已有日程 e2', participantLine(unfolded(icsOf(aliceId, 'work118', 'e2-118')), daveId).includes('STATUS=accepted'));

  /* ------------------------------ G2 改权限同步已有日程 ------------------------------ */
  const patchCarol = await raw(`/api/v1/calendars/work118/shares/${carolId}`, {
    method: 'PATCH', cookie: alice.cookie, csrf: alice.csrf, body: { role: 'write' },
  });
  eq('G2 改 carol 为 write → 200', 200, patchCarol.status);
  ok('G2 carol 改权限后 e1 参与者行 ROLE=write', participantLine(unfolded(icsOf(aliceId, 'work118', 'e1-118')), carolId).includes('ROLE=write'));
  ok('G2 carol 改权限后 e2 参与者行 ROLE=write', participantLine(unfolded(icsOf(aliceId, 'work118', 'e2-118')), carolId).includes('ROLE=write'));

  /* ------------------------------ G2 移除/退出摘除参与者 ------------------------------ */
  const delBob = await raw(`/api/v1/calendars/work118/shares/${bobId}`, {
    method: 'DELETE', cookie: alice.cookie, csrf: alice.csrf,
  });
  eq('G2 移除 bob → 200', 200, delBob.status);
  ok('G2 移除后 e1 摘掉 bob 参与者行', !hasParticipant(aliceId, 'work118', 'e1-118', bobId));
  ok('G2 移除后 e2 摘掉 bob 参与者行', !hasParticipant(aliceId, 'work118', 'e2-118', bobId));
  ok('G2 移除 bob 后 carol 行保留', hasParticipant(aliceId, 'work118', 'e2-118', carolId));

  const leaveDave = await raw(`/api/v1/calendars/work118/shares/${daveId}`, {
    method: 'DELETE', cookie: dave.cookie, csrf: dave.csrf,
  });
  eq('G2 dave 主动退出共享日历 → 200', 200, leaveDave.status);
  ok('G2 退出后 e1 摘掉 dave 参与者行', !hasParticipant(aliceId, 'work118', 'e1-118', daveId));
  ok('G2 退出后 e2 摘掉 dave 参与者行', !hasParticipant(aliceId, 'work118', 'e2-118', daveId));

  /* ------------------------------ G3 共享日历下日程不能按参与人退出 ------------------------------ */
  const lockedLeave = await raw('/api/v1/shared-events/e1-118/leave', { method: 'POST', cookie: carol.cookie, csrf: carol.csrf, body: {} });
  eq('G13 共享日历下的日程参与者退出 → 409', 409, lockedLeave.status);
  eq('G13 错误码 calendar_shared_event', 'calendar_shared_event', lockedLeave.body && lockedLeave.body.code);

  /* ------------------------------ G13 共享日程：拒绝 + 降级 ------------------------------ */
  const ownEv = await raw('/api/v1/kv/cal:default:evt:e-shared-118', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: {
      title: '共享日程 118', start, end,
      organizer: { uid: aliceId, name: '爱丽丝' },
      guests: [{ uid: daveId, name: '戴夫', role: 'write', status: 'needs-action' }],
    },
  });
  eq('G13 alice 建共享日程（待确认 dave）→ 201', 201, ownEv.status);
  ok('G13 共享日程写出了 dave 待确认行', participantLine(unfolded(icsOf(aliceId, 'default', 'e-shared-118')), daveId).includes('STATUS=needs-action'));

  const beforeOwned = await app.store.ownedSharedObjects(aliceId);
  ok('G13 拒绝前算共享日程', beforeOwned.events.some((item) => item.uid === 'e-shared-118'), JSON.stringify(beforeOwned.events));

  const declineDave = await raw('/api/v1/shared-events/e-shared-118/decline', { method: 'POST', cookie: dave.cookie, csrf: dave.csrf, body: {} });
  eq('G13 dave 拒绝待确认邀请 → 200', 200, declineDave.status);
  eq('G13 declined=true', true, declineDave.body && declineDave.body.declined);
  eq('G13 最后一名参与者拒绝后降级', true, declineDave.body && declineDave.body.downgraded);
  const declinedIcs = unfolded(icsOf(aliceId, 'default', 'e-shared-118'));
  ok('G13 拒绝后摘掉 dave 的 UID', !declinedIcs.includes(`UID="${daveId}"`));
  ok('G13 拒绝后保留灰色纯文字名（无 UID 参与者行）', /X-FNCAL-PARTICIPANT:.*戴夫/.test(declinedIcs));
  ok('G13 降级后不再写发起人行', !declinedIcs.includes('X-FNCAL-ORGANIZER-UID:'));
  const afterOwned = await app.store.ownedSharedObjects(aliceId);
  ok('G13 降级后不再算共享日程', !afterOwned.events.some((item) => item.uid === 'e-shared-118'), JSON.stringify(afterOwned.events));

  /* ------------------------------ G13 已接受不能拒绝，可退出 ------------------------------ */
  const ownEv2 = await raw('/api/v1/kv/cal:default:evt:e-shared-118b', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: {
      title: '共享日程 118b', start, end,
      organizer: { uid: aliceId, name: '爱丽丝' },
      guests: [
        { uid: daveId, name: '戴夫', role: 'write', status: 'needs-action' },
        { uid: erinId, name: '艾琳', role: 'read', status: 'accepted' },
      ],
    },
  });
  eq('G13 建共享日程 118b → 201', 201, ownEv2.status);
  const declineAccepted = await raw('/api/v1/shared-events/e-shared-118b/decline', { method: 'POST', cookie: erin.cookie, csrf: erin.csrf, body: {} });
  eq('G13 已接受参与人拒绝 → 409', 409, declineAccepted.status);
  eq('G13 错误码 participant_not_pending', 'participant_not_pending', declineAccepted.body && declineAccepted.body.code);

  // 退出者本地视图偏好被清理。
  writeSettings(erinId, {
    theme: 'dark',
    sharedView: {
      calendars: { 'cal:default': { color: '#111111' } },
      events: { 'cal:default:evt:e-shared-118b': { color: '#222222' }, 'cal:default:evt:other': { color: '#333333' } },
      reminders: { 'cal:default:evt:e-shared-118b': { on: true } },
    },
  });
  const leaveErin = await raw('/api/v1/shared-events/e-shared-118b/leave', { method: 'POST', cookie: erin.cookie, csrf: erin.csrf, body: {} });
  eq('G13 erin 主动退出共享日程 → 200', 200, leaveErin.status);
  eq('G13 left=true', true, leaveErin.body && leaveErin.body.left);
  eq('G13 还有其他参与者时不降级', false, leaveErin.body && leaveErin.body.downgraded);
  const ics118b = unfolded(icsOf(aliceId, 'default', 'e-shared-118b'));
  ok('G13 退出后摘掉 erin 参与者行', !hasParticipant(aliceId, 'default', 'e-shared-118b', erinId));
  ok('G13 退出后其他参与者 dave 保留', hasParticipant(aliceId, 'default', 'e-shared-118b', daveId));
  ok('G13 还有其他参与者时保留发起人行', ics118b.includes(`X-FNCAL-ORGANIZER-UID:${aliceId}`));
  const erinSettings = readSettings(erinId);
  ok('G13 退出后清理该日程的本地视图偏好', erinSettings && erinSettings.sharedView
    && !erinSettings.sharedView.events['cal:default:evt:e-shared-118b']
    && !erinSettings.sharedView.reminders['cal:default:evt:e-shared-118b']);
  ok('G13 清理只删该日程，其他偏好保留', erinSettings && erinSettings.sharedView
    && Boolean(erinSettings.sharedView.events['cal:default:evt:other'])
    && erinSettings.theme === 'dark');

  /* ------------------------------ G13 最后一名拒绝/退出 ------------ */
  const declineLast = await raw('/api/v1/shared-events/e-shared-118b/decline', { method: 'POST', cookie: dave.cookie, csrf: dave.csrf, body: {} });
  eq('G13 最后一名 dave 拒绝 → 200', 200, declineLast.status);
  eq('G13 最后一名拒绝后降级', true, declineLast.body && declineLast.body.downgraded);
  ok('G13 dave 拒绝后保留纯文字名', /X-FNCAL-PARTICIPANT:.*戴夫/.test(unfolded(icsOf(aliceId, 'default', 'e-shared-118b'))));

  /* ------------------------------ 非参与人 404 ------------ */
  const stranger = await raw('/api/v1/shared-events/e-shared-118b/leave', { method: 'POST', cookie: carol.cookie, csrf: carol.csrf, body: {} });
  eq('G13 非参与人调用退出 → 404', 404, stranger.status);
  eq('G13 错误码 participant_not_found', 'participant_not_found', stranger.body && stranger.body.code);
  const noAuth = await raw('/api/v1/shared-events/e-shared-118b/leave', { method: 'POST', body: {} });
  eq('G13 未登录调用退出 → 401', 401, noAuth.status);
} catch (err) {
  failures += 1;
  console.error('TEST ERROR', err && (err.stack || err.message || err));
} finally {
  await new Promise((resolve) => server.close(resolve));
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(`SUMMARY pass=${passes} failures=${failures}`);
process.exitCode = failures ? 1 : 0;
