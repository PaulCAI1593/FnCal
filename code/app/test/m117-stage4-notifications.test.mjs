#!/usr/bin/env node
/**
 * 1.0.19 阶段 4：最小通知存储（G10/G11/G7）与成员本地视图偏好清理（G14/H6）。
 *
 * 覆盖：
 *   - 邀请接受/拒绝/撤回、成员退出/被移除/改权限、日程被删、日历被删、
 *     账号被强制删除、交接同意/拒绝/撤回 → 对应通知（类型、actorName、calendarName）。
 *   - settings.sharedView 清理：成员退出/被移除/日历被删清整个日历；
 *     日程被删只清该日程键，其他日历与其他日程保留。
 *   - 通知接口：GET /api/v1/notifications、POST /api/v1/notifications/read。
 *
 * 用法（cwd = code）：node app/test/m117-stage4-notifications.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-117-notify');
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
function record(name, expected, actual, pass, detail = '') {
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

async function mkUser(username, displayName) {
  const mk = await raw('/api/v1/admin/users', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { username, displayName, password: `${username}-pass-12345`, role: 'user' },
  });
  return { id: mk.body && mk.body.user && mk.body.user.id, mk };
}
const aliceInfo = await mkUser('alice117', '爱丽丝');
const bobInfo = await mkUser('bob117', '鲍勃');
const carolInfo = await mkUser('carol117', '卡罗尔');
const daveInfo = await mkUser('dave117', '戴夫');
const erinInfo = await mkUser('erin117', '艾琳');
const frankInfo = await mkUser('frank117', '弗兰克');
const aliceId = aliceInfo.id;
const bobId = bobInfo.id;
const carolId = carolInfo.id;
const daveId = daveInfo.id;
const erinId = erinInfo.id;
const frankId = frankInfo.id;
ok('创建 6 个测试账号', aliceId && bobId && carolId && daveId && erinId && frankId);
const alice = await login('alice117', 'alice117-pass-12345');
const bob = await login('bob117', 'bob117-pass-12345');
const carol = await login('carol117', 'carol117-pass-12345');
const dave = await login('dave117', 'dave117-pass-12345');
const erin = await login('erin117', 'erin117-pass-12345');
const frank = await login('frank117', 'frank117-pass-12345');
eq('alice 登录', 200, alice.status);
eq('bob 登录', 200, bob.status);
eq('carol 登录', 200, carol.status);
eq('dave 登录', 200, dave.status);
eq('erin 登录', 200, erin.status);
eq('frank 登录', 200, frank.status);

async function listNotifications(user) {
  const r = await raw('/api/v1/notifications', { cookie: user.cookie });
  return { status: r.status, list: (r.body && r.body.notifications) || [], unread: r.body && r.body.unread, body: r.body };
}

async function readSettings(user) {
  const r = await raw('/api/v1/kv/cal:settings', { cookie: user.cookie });
  const value = r.body && r.body.value !== undefined ? r.body.value : r.body;
  return value || {};
}

async function putSettings(user, settings) {
  return raw('/api/v1/kv/cal:settings', { method: 'PUT', cookie: user.cookie, csrf: user.csrf, body: settings });
}

async function invite(owner, calendarId, toUserId, role) {
  const r = await raw(`/api/v1/calendars/${calendarId}/shares`, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf, body: { toUserId, role },
  });
  return { status: r.status, inviteId: r.body && r.body.invite && r.body.invite.id, body: r.body };
}

async function acceptInvite(user, inviteId) {
  return raw(`/api/v1/shares/invites/${inviteId}/accept`, { method: 'POST', cookie: user.cookie, csrf: user.csrf, body: {} });
}

async function rejectInvite(user, inviteId) {
  return raw(`/api/v1/shares/invites/${inviteId}/reject`, { method: 'POST', cookie: user.cookie, csrf: user.csrf, body: {} });
}

const start = Date.UTC(2026, 11, 20, 9);
const end = Date.UTC(2026, 11, 20, 10);

try {
  /* --------------------------- 建日历与成员 --------------------------- */
  const cal = await runWithContext({ userId: aliceId }, () => app.store.createCalendar('team117', { displayName: '团队周会' }));
  ok('alice 建日历 team117', cal);
  const invBob = await invite(alice, 'team117', bobId, 'write');
  const invCarol = await invite(alice, 'team117', carolId, 'read');
  eq('邀请 bob → 201', 201, invBob.status);
  eq('邀请 carol → 201', 201, invCarol.status);
  eq('bob 接受 → 200', 200, (await acceptInvite(bob, invBob.inviteId)).status);
  eq('carol 接受 → 200', 200, (await acceptInvite(carol, invCarol.inviteId)).status);

  /* --------------------------- 1. 邀请通知 --------------------------- */
  const aliceN1 = await listNotifications(alice);
  eq('alice 收到 2 条邀请接受通知', 2, aliceN1.list.filter((n) => n.type === 'invite_accepted').length);
  const accNote = aliceN1.list.find((n) => n.type === 'invite_accepted' && n.actorId === bobId);
  ok('邀请接受通知带 actorName=鲍勃', accNote && accNote.actorName === '鲍勃', JSON.stringify(accNote));
  ok('邀请接受通知带 calendarName=团队周会', accNote && accNote.calendarName === '团队周会', JSON.stringify(accNote));
  eq('邀请接受通知 read=false', false, accNote && accNote.read);
  inner: {
    const carolAccepted = aliceN1.list.find((n) => n.type === 'invite_accepted' && n.actorId === carolId);
    eq('carol 的通知角色为 read', 'read', carolAccepted && carolAccepted.role);
    break inner;
  }

  const invDave = await invite(alice, 'team117', daveId, 'read');
  eq('邀请 dave → 201', 201, invDave.status);
  eq('dave 拒绝 → 200', 200, (await rejectInvite(dave, invDave.inviteId)).status);
  const aliceN2 = await listNotifications(alice);
  const rejNote = aliceN2.list.find((n) => n.type === 'invite_rejected' && n.actorId === daveId);
  ok('拒绝通知带 actorName=戴夫', rejNote && rejNote.actorName === '戴夫', JSON.stringify(rejNote));

  const invErin = await invite(alice, 'team117', erinId, 'read');
  eq('邀请 erin → 201', 201, invErin.status);
  const revInv = await raw(`/api/v1/shares/invites/${invErin.inviteId}`, {
    method: 'DELETE', cookie: alice.cookie, csrf: alice.csrf,
  });
  eq('alice 撤回 erin 的邀请 → 200', 200, revInv.status);
  const erinN1 = await listNotifications(erin);
  const revNote = erinN1.list.find((n) => n.type === 'invite_revoked');
  ok('被撤回者收到 invite_revoked，带发起人名称与日历名', revNote && revNote.actorName === '爱丽丝' && revNote.calendarName === '团队周会', JSON.stringify(revNote));

  /* --------------------------- 2. 本地视图偏好（成员退出） --------------------------- */
  // bob 写入 sharedView：team117 颜色、两条 team117 日程、另一日历另一日程。
  const bobPrefs = {
    sharedView: {
      calendars: { team117: { color: '#123456' }, other117: { color: '#654321' } },
      events: {
        'cal:team117:evt:e117-a': { color: 'teal' },
        'cal:team117:evt:e117-b': { color: 'indigo' },
        'cal:other117:evt:e117-c': { color: 'red' },
      },
      reminders: { 'cal:team117:evt:e117-a': [10], 'cal:other117:evt:e117-c': [5] },
    },
  };
  const putBob = await putSettings(bob, bobPrefs);
  ok('bob 写入 sharedView（独立于系统字段）', putBob.status === 200 || putBob.status === 201, `status=${putBob.status}`);
  const bobView = (await readSettings(bob)).sharedView || {};
  ok('bob 读回 sharedView.calendars.team117', Boolean(bobView.calendars && bobView.calendars.team117), JSON.stringify(bobView.calendars));
  ok('bob 读回 sharedView.events 3 项', Object.keys(bobView.events || {}).length === 3, JSON.stringify(Object.keys(bobView.events || {})));
  eq('bob 读回 sharedView.reminders 2 项', 2, Object.keys(bobView.reminders || {}).length);

  // bob 主动退出（H6）
  const leftBob = await raw(`/api/v1/calendars/team117/shares/${bobId}`, {
    method: 'DELETE', cookie: bob.cookie, csrf: bob.csrf,
  });
  eq('bob 主动退出 → 200', 200, leftBob.status);
  const aliceN3 = await listNotifications(alice);
  const leftNote = aliceN3.list.find((n) => n.type === 'member_left' && n.actorId === bobId);
  ok('发起人收到 member_left，带成员名与角色', leftNote && leftNote.actorName === '鲍勃' && leftNote.role === 'write', JSON.stringify(leftNote));
  const bobViewAfterLeave = (await readSettings(bob)).sharedView || {};
  ok('退出后 sharedView.calendars.team117 已清', !(bobViewAfterLeave.calendars && bobViewAfterLeave.calendars.team117), JSON.stringify(bobViewAfterLeave.calendars));
  ok('退出后 sharedView.calendars.other117 保留', Boolean(bobViewAfterLeave.calendars && bobViewAfterLeave.calendars.other117));
  const bobEventKeys = Object.keys(bobViewAfterLeave.events || {});
  ok('退出后 sharedView.events 只留 other117 的键', bobEventKeys.length === 1 && bobEventKeys[0] === 'cal:other117:evt:e117-c', JSON.stringify(bobEventKeys));
  const bobRemKeys = Object.keys(bobViewAfterLeave.reminders || {});
  ok('退出后 sharedView.reminders 只留 other117 的键', bobRemKeys.length === 1 && bobRemKeys[0] === 'cal:other117:evt:e117-c', JSON.stringify(bobRemKeys));

  /* --------------------------- 3. 改权限通知、被移除通知 --------------------------- */
  const invBob2 = await invite(alice, 'team117', bobId, 'write');
  eq('重新邀请 bob → 201', 201, invBob2.status);
  eq('bob 再次接受 → 200', 200, (await acceptInvite(bob, invBob2.inviteId)).status);
  const roleBob = await raw(`/api/v1/calendars/team117/shares/${bobId}`, {
    method: 'PATCH', cookie: alice.cookie, csrf: alice.csrf, body: { role: 'read' },
  });
  eq('alice 把 bob 改为只读 → 200', 200, roleBob.status);
  const bobN1 = await listNotifications(bob);
  const roleNote = bobN1.list.find((n) => n.type === 'role_changed');
  ok('bob 收到 role_changed 且 role=read', roleNote && roleNote.role === 'read' && roleNote.actorName === '爱丽丝', JSON.stringify(roleNote));

  // 再写入 bob 的 sharedView 供移除测试
  await putSettings(bob, bobPrefs);
  const removedBob = await raw(`/api/v1/calendars/team117/shares/${bobId}`, {
    method: 'DELETE', cookie: alice.cookie, csrf: alice.csrf,
  });
  eq('alice 移除 bob → 200', 200, removedBob.status);
  const bobN2 = await listNotifications(bob);
  const remNote = bobN2.list.find((n) => n.type === 'share_removed');
  ok('bob 收到 share_removed 且带发起人与日历名', remNote && remNote.actorName === '爱丽丝' && remNote.calendarName === '团队周会', JSON.stringify(remNote));
  const bobViewAfterRemove = (await readSettings(bob)).sharedView || {};
  ok('被移除后 sharedView.calendars.team117 已清', !(bobViewAfterRemove.calendars && bobViewAfterRemove.calendars.team117));
  ok('被移除后 other117 与 its events 保留', Boolean(bobViewAfterRemove.calendars && bobViewAfterRemove.calendars.other117)
    && Object.keys(bobViewAfterRemove.events || {}).length === 1);

  /* --------------------------- 4. 日程被删通知与按事件清理 --------------------------- */
  eq('重新邀请 bob → 201', 201, (await invite(alice, 'team117', bobId, 'write')).status);
  const invBob3 = await invite(alice, 'team117', bobId, 'write'); // 已存在会 409，这里改用既有 pending 查询兜底
  let bobPendingId = invBob3.status === 409 ? null : (invBob3.body && invBob3.body.invite && invBob3.body.invite.id);
  if (!bobPendingId) {
    const list = await raw('/api/v1/calendars/team117/shares', { cookie: alice.cookie });
    const pending = (list.body && list.body.pending) || [];
    bobPendingId = (pending.find((item) => item.toUserId === bobId) || {}).inviteId;
  }
  eq('bob 接受邀请（第三次） → 200', 200, (await acceptInvite(bob, bobPendingId)).status);

  const evA = await raw('/api/v1/kv/cal:team117:evt:e117-a', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: { title: '团队周会 A', start, end },
  });
  const evB = await raw('/api/v1/kv/cal:team117:evt:e117-b', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: { title: '团队周会 B', start: start + 3600000, end: end + 3600000 },
  });
  ok('alice 建两条日程', (evA.status === 200 || evA.status === 201) && (evB.status === 200 || evB.status === 201), `A=${evA.status} B=${evB.status}`);

  await putSettings(bob, {
    sharedView: {
      calendars: { team117: { color: '#123456' } },
      events: {
        'cal:team117:evt:e117-a': { color: 'teal' },
        'cal:team117:evt:e117-b': { color: 'indigo' },
        'cal:other117:evt:e117-c': { color: 'red' },
      },
      reminders: { 'cal:team117:evt:e117-a': [10], 'cal:team117:evt:e117-b': [15], 'cal:other117:evt:e117-c': [5] },
    },
  });
  const delEvA = await raw('/api/v1/kv/cal:team117:evt:e117-a', {
    method: 'DELETE', cookie: alice.cookie, csrf: alice.csrf,
  });
  eq('alice 删除日程 e117-a → 200', 200, delEvA.status);
  const bobN3 = await listNotifications(bob);
  const evNote = bobN3.list.find((n) => n.type === 'event_deleted');
  ok('bob 收到 event_deleted，带标题与日历名', evNote && evNote.objectTitle === '团队周会 A' && evNote.calendarName === '团队周会' && evNote.objectUid === 'e117-a', JSON.stringify(evNote));
  ok('event_deleted 记录带 actorId', evNote && evNote.actorId === aliceId, JSON.stringify(evNote));
  const bobViewAfterEvent = (await readSettings(bob)).sharedView || {};
  const evKeys = Object.keys(bobViewAfterEvent.events || {});
  ok('删除 e117-a 后 events 保留 e117-b 与 other117', evKeys.includes('cal:team117:evt:e117-b') && evKeys.includes('cal:other117:evt:e117-c') && !evKeys.includes('cal:team117:evt:e117-a'), JSON.stringify(evKeys));
  const remKeys2 = Object.keys(bobViewAfterEvent.reminders || {});
  ok('删除 e117-a 后 reminders 只清 e117-a', !remKeys2.includes('cal:team117:evt:e117-a') && remKeys2.includes('cal:team117:evt:e117-b') && remKeys2.includes('cal:other117:evt:e117-c'), JSON.stringify(remKeys2));
  ok('删除一条日程后日历级 sharedView.calendars.team117 保留', Boolean(bobViewAfterEvent.calendars && bobViewAfterEvent.calendars.team117));

  /* --------------------------- 5. 日历被删通知（发起人删除） --------------------------- */
  // 给 carol 也写一份 sharedView，验证据日历被删整个日历偏好被清。
  await putSettings(carol, {
    sharedView: {
      calendars: { team117: { color: '#abcdef' } },
      events: { 'cal:team117:evt:e117-b': { color: 'teal' } },
    },
  });
  const delCal = await runWithContext({ userId: aliceId }, () => app.store.deleteCalendar('team117'));
  ok('alice 删除日历 team117', delCal && delCal.deleted === true, JSON.stringify(delCal));
  const carolN1 = await listNotifications(carol);
  const calDelNote = carolN1.list.find((n) => n.type === 'calendar_deleted');
  ok('carol 收到 calendar_deleted，带日历名', calDelNote && calDelNote.calendarName === '团队周会' && calDelNote.actorId === aliceId, JSON.stringify(calDelNote));
  const carolViewAfter = (await readSettings(carol)).sharedView || {};
  ok('carol 的 sharedView 已清空 team117 相关内容', !(carolViewAfter.calendars && carolViewAfter.calendars.team117)
    && Object.keys(carolViewAfter.events || {}).length === 0, JSON.stringify(carolViewAfter));

  /* --------------------------- 6. 交接通知（同意/拒绝/撤回） --------------------------- */
  const trCal = await runWithContext({ userId: aliceId }, () => app.store.createCalendar('tr117', { displayName: '交接测试日历' }));
  ok('alice 建日历 tr117', trCal);
  eq('邀请 bob 加入 tr117 → 201', 201, (await invite(alice, 'tr117', bobId, 'write')).status);
  const trList = await raw('/api/v1/calendars/tr117/shares', { cookie: alice.cookie });
  const trBobPending = ((trList.body && trList.body.pending) || []).find((item) => item.toUserId === bobId);
  eq('bob 接受 tr117 邀请 → 200', 200, (await acceptInvite(bob, trBobPending.inviteId)).status);

  async function requestCalendarTransfer() {
    const r = await raw('/api/v1/calendars/tr117/share-transfer', {
      method: 'POST', cookie: alice.cookie, csrf: alice.csrf, body: { toUid: bobId },
    });
    return { status: r.status, id: r.body && r.body.transferId, body: r.body };
  }
  const tr1 = await requestCalendarTransfer();
  eq('alice 发起日历交接 → 201', 201, tr1.status);
  const wd = await raw(`/api/v1/share-transfers/${tr1.id}`, { method: 'DELETE', cookie: alice.cookie, csrf: alice.csrf });
  eq('alice 撤回交接 → 200', 200, wd.status);
  const bobN4 = await listNotifications(bob);
  const wdNote = bobN4.list.find((n) => n.type === 'transfer_withdrawn');
  ok('bob 收到 transfer_withdrawn，带发起人名称', wdNote && wdNote.actorName === '爱丽丝' && wdNote.transferId === tr1.id, JSON.stringify(wdNote));

  const tr2 = await requestCalendarTransfer();
  eq('alice 再次发起日历交接 → 201', 201, tr2.status);
  const dc = await raw(`/api/v1/share-transfers/${tr2.id}/decline`, { method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: {} });
  eq('bob 拒绝交接 → 200', 200, dc.status);
  const aliceN4 = await listNotifications(alice);
  const dcNote = aliceN4.list.find((n) => n.type === 'transfer_declined' && n.transferId === tr2.id);
  ok('alice 收到 transfer_declined，带被交接人名称', dcNote && dcNote.actorName === '鲍勃', JSON.stringify(dcNote));

  const tr3 = await requestCalendarTransfer();
  eq('alice 第三次发起日历交接 → 201', 201, tr3.status);
  const ac = await raw(`/api/v1/share-transfers/${tr3.id}/accept`, { method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: {} });
  eq('bob 同意交接 → 200', 200, ac.status);
  const aliceN5 = await listNotifications(alice);
  const acNote = aliceN5.list.find((n) => n.type === 'transfer_accepted' && n.transferId === tr3.id);
  ok('alice 收到 transfer_accepted，带新发起人名称', acNote && acNote.actorName === '鲍勃', JSON.stringify(acNote));

  // 交接后 tr117 归 bob，alice 是读写成员；用 bob 删掉它，alice 收到 calendar_deleted。
  const delTr = await runWithContext({ userId: bobId }, () => app.store.deleteCalendar('tr117'));
  eq('bob 删除 tr117', true, delTr && delTr.deleted);
  const aliceN6 = await listNotifications(alice);
  ok('alice 收到 tr117 的 calendar_deleted', aliceN6.list.some((n) => n.type === 'calendar_deleted' && n.calendarId === 'tr117'));

  /* --------------------------- 7. 账号强制删除通知（G11） --------------------------- */
  // dave 的日历 dcal117 共享给 frank（已接受）；alice 的日历 mcal117 共享给 dave（已接受）；
  // dave 的日历 dcal117b 有一份 pending 邀请给 erin。
  await runWithContext({ userId: daveId }, () => app.store.createCalendar('dcal117', { displayName: '戴夫的团队' }));
  const invFrank = await invite(dave, 'dcal117', frankId, 'write');
  eq('dave 邀请 frank → 201', 201, invFrank.status);
  eq('frank 接受 → 200', 200, (await acceptInvite(frank, invFrank.inviteId)).status);
  await runWithContext({ userId: aliceId }, () => app.store.createCalendar('mcal117', { displayName: '爱丽丝的共享' }));
  const invDave2 = await invite(alice, 'mcal117', daveId, 'read');
  eq('alice 邀请 dave → 201', 201, invDave2.status);
  eq('dave 接受 → 200', 200, (await acceptInvite(dave, invDave2.inviteId)).status);
  await runWithContext({ userId: daveId }, () => app.store.createCalendar('dcal117b', { displayName: '待接受邀请日历' }));
  const invErin2 = await invite(dave, 'dcal117b', erinId, 'read');
  eq('dave 邀请 erin（保持待接受）→ 201', 201, invErin2.status);
  await putSettings(frank, { sharedView: { calendars: { dcal117: { color: '#111111' } }, events: { 'cal:dcal117:evt:x': { color: 'teal' } } } });

  const delDave = await raw(`/api/v1/admin/users/${daveId}?force=1`, {
    method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
  });
  eq('管理员 force 删除 dave → 200', 200, delDave.status);

  const frankN = await listNotifications(frank);
  const ownerDelNote = frankN.list.find((n) => n.type === 'share_owner_account_deleted' && n.calendarId === 'dcal117');
  ok('frank 收到 share_owner_account_deleted，带日历名', ownerDelNote && ownerDelNote.calendarName === '戴夫的团队', JSON.stringify(ownerDelNote));
  const frankView = (await readSettings(frank)).sharedView || {};
  ok('frank 的 dcal117 本地视图偏好已清', !(frankView.calendars && frankView.calendars.dcal117)
    && !Object.keys(frankView.events || {}).some((key) => key.includes(':dcal117:')), JSON.stringify(frankView));

  const aliceN7 = await listNotifications(alice);
  const memberDelNote = aliceN7.list.find((n) => n.type === 'member_account_deleted');
  ok('alice 收到 member_account_deleted，带日历名', memberDelNote && memberDelNote.calendarId === 'mcal117' && memberDelNote.calendarName === '爱丽丝的共享', JSON.stringify(memberDelNote));

  const erinN2 = await listNotifications(erin);
  ok('erin 收到 dave 删除后的 invite_revoked', erinN2.list.some((n) => n.type === 'invite_revoked' && n.calendarName === '待接受邀请日历'));

  ok('被删账号的 .notifications 文件已删除', !fs.existsSync(path.join(app.store.root, '.notifications', `${daveId}.json`)));

  /* --------------------------- 8. 通知接口 --------------------------- */
  const unauth = await raw('/api/v1/notifications');
  eq('未登录 GET 通知 → 401', 401, unauth.status);
  const frankN1 = await listNotifications(frank);
  eq('frank 通知列表含 unread 字段且与列表一致', frankN1.unread, frankN1.list.filter((n) => n.read !== true).length);
  const firstNote = frankN1.list[0];
  ok('通知记录有 id/type/at/read', firstNote && /^ntf-[0-9a-f]{16}$/.test(firstNote.id) && firstNote.type && firstNote.at && firstNote.read === false, JSON.stringify(firstNote));

  // 0.8.31 起的 CSRF 口径：cookie 或 header 任一匹配预期都放行；要测「缺 CSRF」须同时去掉 caldav_csrf cookie。
  const cookieWithoutCsrf = frank.cookie.split(';').map((s) => s.trim()).filter((s) => !s.startsWith('caldav_csrf=')).join('; ');
  const csrfMissing = await raw('/api/v1/notifications/read', { method: 'POST', cookie: cookieWithoutCsrf, body: { all: true } });
  eq('POST 通知已读缺 CSRF → 403', 403, csrfMissing.status);

  const readOne = await raw('/api/v1/notifications/read', { method: 'POST', cookie: frank.cookie, csrf: frank.csrf, body: { ids: [firstNote.id] } });
  eq('POST 指定 id 已读 → 200', 200, readOne.status);
  eq('updated=1', 1, readOne.body && readOne.body.updated);
  const frankN2 = await listNotifications(frank);
  eq('已读后该条 read=true', true, frankN2.list.find((n) => n.id === firstNote.id).read);
  ok('unread 减少', frankN2.unread === frankN1.unread - 1, `before=${frankN1.unread} after=${frankN2.unread}`);

  const readAll = await raw('/api/v1/notifications/read', { method: 'POST', cookie: frank.cookie, csrf: frank.csrf, body: { all: true } });
  eq('POST all 已读 → 200', 200, readAll.status);
  eq('清读后 unread=0', 0, readAll.body && readAll.body.unread);
  const frankN3 = await listNotifications(frank);
  eq('全部已读后无未读', 0, frankN3.unread);

  const singleAgain = await raw(`/api/v1/notifications/${firstNote.id}/read`, { method: 'POST', cookie: frank.cookie, csrf: frank.csrf, body: {} });
  eq('重复单条已读 → 404 notification_not_found', 404, singleAgain.status);
  eq('重复单条已读错误码', 'notification_not_found', singleAgain.body && singleAgain.body.code);

  const notMine = await raw(`/api/v1/notifications/${firstNote.id}/read`, { method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: {} });
  eq('读别人的通知 id → 404', 404, notMine.status);

  /* --------------------------- 9. 共享清理后无残留 --------------------------- */
  const bobAll = await listNotifications(bob);
  ok('bob 通知都带 id 且 read 字段为布尔', bobAll.list.length > 0 && bobAll.list.every((n) => typeof n.id === 'string' && typeof n.read === 'boolean'));
  ok('通知记录不含正文/时间/地点字段', bobAll.list.every((n) => !('description' in n) && !('start' in n) && !('end' in n) && !('location' in n)));
} finally {
  await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`SUMMARY failures=${failures}`);
process.exit(failures ? 1 : 0);
