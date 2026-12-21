#!/usr/bin/env node
/**
 * 1.0.19 阶段 3 收尾：G6 并发版本 409、G11 删除账号守卫与参与者清理、G1 退回个人。
 *
 * 覆盖：
 *   G6  REST KV 的 If-Match 过期 → 409 {code:'conflict'} + 中文「重新载入」提示；
 *       DELETE 过期同样 409；If-Match 匹配仍 200。（CalDAV 的 If-Match 412 见 m7-0210-dav。）
 *   G1  共享日历最后一名成员退出后退回个人（shares 为空、日历本身保留、成员看不到）。
 *   G11 有主持共享对象（共享日历 + 共享日程）时删除账号被拒 409 has_shared_objects；
 *       管理员 ?force=1 级联删除；被删账号自动移出成员与日程参与者（其他参与者保留）；
 *       共享日程失去最后一名其他本地参与者后不再算共享日程。
 *
 * 用法（cwd = code）：node app/test/m114-stage3-g6-g11-g1.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-114-g6-g11');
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
const accountsList = await app.accounts.listPublic();
const adminId = accountsList.find((item) => item.role === 'admin').id;

async function mkUser(username, displayName) {
  const mk = await raw('/api/v1/admin/users', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { username, displayName, password: `${username}-pass-12345`, role: 'user' },
  });
  return { id: mk.body && mk.body.user && mk.body.user.id, mk };
}
const aliceInfo = await mkUser('alice114', '爱丽丝');
const bobInfo = await mkUser('bob114', '鲍勃');
const carolInfo = await mkUser('carol114', '卡罗尔');
const daveInfo = await mkUser('dave114', '戴夫');
const erinInfo = await mkUser('erin114', '艾琳');
const aliceId = aliceInfo.id;
const bobId = bobInfo.id;
const carolId = carolInfo.id;
const daveId = daveInfo.id;
const erinId = erinInfo.id;
ok('创建 5 个测试账号', aliceId && bobId && carolId && daveId && erinId);
const alice = await login('alice114', 'alice114-pass-12345');
const bob = await login('bob114', 'bob114-pass-12345');
const carol = await login('carol114', 'carol114-pass-12345');
const dave = await login('dave114', 'dave114-pass-12345');
const erin = await login('erin114', 'erin114-pass-12345');
eq('alice 登录', 200, alice.status);
eq('bob 登录', 200, bob.status);
eq('carol 登录', 200, carol.status);
eq('dave 登录', 200, dave.status);
eq('erin 登录', 200, erin.status);

try {
  /* ------------------------------ G6 ------------------------------ */
  const start = Date.UTC(2026, 11, 20, 9);
  const end = Date.UTC(2026, 11, 20, 10);
  const created = await raw('/api/v1/kv/cal:default:evt:e114-1', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: { title: '并发测试', start, end },
  });
  eq('G6 新建事件 → 201', 201, created.status);
  const etag = created.body && created.body.etag;
  ok('G6 响应带 etag', typeof etag === 'string' && etag.length > 2, `etag=${etag}`);

  const stalePut = await raw('/api/v1/kv/cal:default:evt:e114-1', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    headers: { 'If-Match': '"stale114"' },
    body: { title: '过期写', start, end },
  });
  eq('G6 PUT 过期 If-Match → 409', 409, stalePut.status);
  eq('G6 错误码 conflict', 'conflict', stalePut.body && stalePut.body.code);
  ok('G6 提示含「重新载入」', /重新载入/.test((stalePut.body && stalePut.body.message) || ''), stalePut.body && stalePut.body.message);
  ok('G6 响应带 currentEtag', typeof (stalePut.body && stalePut.body.currentEtag) === 'string' && stalePut.body.currentEtag.length > 2);

  const staleDelete = await raw('/api/v1/kv/cal:default:evt:e114-1', {
    method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
    headers: { 'If-Match': '"stale114"' },
  });
  eq('G6 DELETE 过期 If-Match → 409', 409, staleDelete.status);
  eq('G6 DELETE 错误码 conflict', 'conflict', staleDelete.body && staleDelete.body.code);

  const freshPut = await raw('/api/v1/kv/cal:default:evt:e114-1', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    headers: { 'If-Match': etag },
    body: { title: '并发测试 2', start, end },
  });
  eq('G6 PUT 匹配 If-Match → 200', 200, freshPut.status);
  const freshDelete = await raw('/api/v1/kv/cal:default:evt:e114-1', {
    method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
  });
  eq('G6 无 If-Match DELETE → 200', 200, freshDelete.status);

  /* ------------------------------ G1 ------------------------------ */
  const cal = await runWithContext({ userId: adminId }, () => app.store.createCalendar('work', { displayName: 'A 的日历' }));
  ok('G1 先建一个对照日历', cal);
  // alice 的团队日历（用 alice 上下文建）
  const teamOk = await runWithContext({ userId: aliceId }, () => app.store.createCalendar('work114', { displayName: '团队日历' }));
  ok('G1 alice 建团队日历', teamOk);
  const invBob = await raw('/api/v1/calendars/work114/shares', {
    method: 'POST', cookie: alice.cookie, csrf: alice.csrf, body: { toUserId: bobId, role: 'write' },
  });
  const invCarol = await raw('/api/v1/calendars/work114/shares', {
    method: 'POST', cookie: alice.cookie, csrf: alice.csrf, body: { toUserId: carolId, role: 'read' },
  });
  eq('G1 邀请 bob → 201', 201, invBob.status);
  eq('G1 邀请 carol → 201', 201, invCarol.status);
  const accBob = await raw(`/api/v1/shares/invites/${invBob.body.invite.id}/accept`, { method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: {} });
  const accCarol = await raw(`/api/v1/shares/invites/${invCarol.body.invite.id}/accept`, { method: 'POST', cookie: carol.cookie, csrf: carol.csrf, body: {} });
  eq('G1 bob 接受 → 200', 200, accBob.status);
  eq('G1 carol 接受 → 200', 200, accCarol.status);
  let teamMeta = await runWithContext({ userId: aliceId }, () => app.store.readCalendarMeta('work114'));
  eq('G1 两名成员在 shares 里', 2, (teamMeta.shares || []).length);

  /* ------------------------------ G11 ------------------------------ */
  // 共享日程：alice 在自己的 default 日历建事件，带本地账号参与者 bob、carol。
  const ev = await raw('/api/v1/kv/cal:default:evt:e114-shared', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: {
      title: '共享日程 114', start, end,
      organizer: { uid: aliceId, name: '爱丽丝' },
      guests: [
        { uid: bobId, name: '鲍勃', role: 'write', status: 'accepted' },
        { uid: erinId, name: '艾琳', role: 'read', status: 'accepted' },
      ],
    },
  });
  eq('G11 alice 建共享日程 → 201', 201, ev.status);
  const icsPath = path.join(app.store.root, aliceId, 'default', 'objects', 'e114-shared.ics');
  const icsBefore = fs.readFileSync(icsPath, 'utf8');
  ok('G11 日程 .ics 有 bob 参与者行', icsBefore.includes(`UID="${bobId}"`) || icsBefore.includes(`UID=${bobId}`));

  const owned = await app.store.ownedSharedObjects(aliceId);
  eq('G11 alice 名下共享日历 1 本', 1, owned.calendars.length);
  eq('G11 共享日历 id=work114', 'work114', owned.calendars[0] && owned.calendars[0].id);
  eq('G11 alice 名下共享日程 1 条', 1, owned.events.length);
  eq('G11 共享日程 uid=e114-shared', 'e114-shared', owned.events[0] && owned.events[0].uid);
  eq('G11 共享日程其他参与者 = 2（bob、erin）', 2, owned.events[0] && owned.events[0].participants);

  const blocked = await raw(`/api/v1/admin/users/${aliceId}`, {
    method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
  });
  eq('G11 有共享对象时直接删账号 → 409', 409, blocked.status);
  eq('G11 错误码 has_shared_objects', 'has_shared_objects', blocked.body && blocked.body.code);
  ok('G11 响应列出共享日历 id', Array.isArray(blocked.body && blocked.body.shared && blocked.body.shared.calendarIds)
    && blocked.body.shared.calendarIds.includes('work114'));
  ok('G11 响应列出共享日程', Array.isArray(blocked.body && blocked.body.shared && blocked.body.shared.eventIds)
    && blocked.body.shared.eventIds.some((id) => id.endsWith('/e114-shared')));
  const stillThere = await runWithContext({ userId: aliceId }, () => app.store.readCalendarMeta('work114'));
  ok('G11 被拒后账号数据仍在', stillThere && stillThere.id === 'work114');

  // bob 名下没有共享对象 → 可以直接删；删后从成员表和参与者行里消失，其他参与者保留。
  const ownedBob = await app.store.ownedSharedObjects(bobId);
  eq('G11 bob 名下没有共享对象', 0, ownedBob.count);
  const delBob = await raw(`/api/v1/admin/users/${bobId}`, {
    method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
  });
  eq('G11 删 bob（无共享对象）→ 200', 200, delBob.status);
  teamMeta = await runWithContext({ userId: aliceId }, () => app.store.readCalendarMeta('work114'));
  ok('G11 bob 从 share 成员表移出', !(teamMeta.shares || []).some((item) => item.uid === bobId));
  eq('G11 carol 仍在成员表', 1, (teamMeta.shares || []).length);
  const icsAfterBob = fs.readFileSync(icsPath, 'utf8');
  ok('G11 bob 的参与者行已摘掉', !(icsAfterBob.includes(`UID="${bobId}"`) || icsAfterBob.includes(`UID=${bobId}`)));
  ok('G11 erin 的参与者行保留', icsAfterBob.includes(`UID="${erinId}"`) || icsAfterBob.includes(`UID=${erinId}`));
  const evRead = await raw('/api/v1/kv/cal:default:evt:e114-shared', { cookie: alice.cookie });
  eq('G11 共享日程仍在 → 200', 200, evRead.status);
  ok('G11 日程仍可读', Boolean(evRead.body && evRead.body.value));

  // G1：最后一名成员 carol 退出，日历退回个人；alice 名下共享对象清零。
  const leaveCarol = await raw(`/api/v1/calendars/work114/shares/${carolId}`, {
    method: 'DELETE', cookie: carol.cookie, csrf: carol.csrf,
  });
  eq('G1 carol 退出 → 200', 200, leaveCarol.status);
  teamMeta = await runWithContext({ userId: aliceId }, () => app.store.readCalendarMeta('work114'));
  eq('G1 最后一名成员退出后 shares 为空', 0, (teamMeta.shares || []).length);
  ok('G1 日历本身还在（同一 id）', teamMeta && teamMeta.id === 'work114');
  const carolCals = await raw('/api/v1/calendars', { cookie: carol.cookie });
  ok('G1 carol 看不到该日历', !(carolCals.body && carolCals.body.calendars || []).some((item) => item.id === 'work114'));
  const ownedAfterG1 = await app.store.ownedSharedObjects(aliceId);
  eq('G11 共享日程只剩 erin 一名其他参与者 → 仍算共享', 1, ownedAfterG1.events.length);
  eq('G11 共享日历退回个人后不再计入', 0, ownedAfterG1.calendars.length);

  // 删掉 erin 之后，共享日程失去最后一名其他本地参与者 → 变个人日程。
  const delErin = await raw(`/api/v1/admin/users/${erinId}`, {
    method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
  });
  eq('G11 删 erin（参与者）→ 200', 200, delErin.status);
  const ownedAfterErin = await app.store.ownedSharedObjects(aliceId);
  eq('G11 失去最后一名其他参与者后不再算共享日程', 0, ownedAfterErin.events.length);
  const icsAfterErin = fs.readFileSync(icsPath, 'utf8');
  ok('G11 erin 的参与者行已摘掉', !(icsAfterErin.includes(`UID="${erinId}"`) || icsAfterErin.includes(`UID=${erinId}`)));

  // 现在 alice 名下没有共享对象 → 可以不带 force 直接删除。
  const delAlice = await raw(`/api/v1/admin/users/${aliceId}`, {
    method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
  });
  eq('G11 共享对象清空后删账号 → 200', 200, delAlice.status);
  eq('G11 未强制删除 forced=false', false, delAlice.body && delAlice.body.forced);

  // force 级联：dave 有共享日历 + 共享日程，管理员 ?force=1 直接删。
  const frankInfo = await mkUser('frank114', '弗兰克');
  const frankId = frankInfo.id;
  const frank = await login('frank114', 'frank114-pass-12345');
  ok('G11 建 frank 并登录', frankId && frank.status === 200);
  await runWithContext({ userId: daveId }, () => app.store.createCalendar('dcal114', { displayName: '戴夫共享' }));
  const invFrank = await raw('/api/v1/calendars/dcal114/shares', {
    method: 'POST', cookie: dave.cookie, csrf: dave.csrf, body: { toUserId: frankId, role: 'write' },
  });
  eq('G11 dave 邀请 frank → 201', 201, invFrank.status);
  const accFrank = await raw(`/api/v1/shares/invites/${invFrank.body.invite.id}/accept`, {
    method: 'POST', cookie: frank.cookie, csrf: frank.csrf, body: {},
  });
  eq('G11 frank 接受 dave 的日历 → 200', 200, accFrank.status);
  const delDave = await raw(`/api/v1/admin/users/${daveId}?force=1`, {
    method: 'DELETE', cookie: admin.cookie, csrf: admin.csrf,
  });
  eq('G11 管理员 force 删除 dave → 200', 200, delDave.status);
  eq('G11 强制删除 forced=true', true, delDave.body && delDave.body.forced);
  const frankCals = await raw('/api/v1/calendars', { cookie: frank.cookie });
  ok('G11 force 后 dave 的共享日历不再出现在 frank 列表', !(frankCals.body && frankCals.body.calendars || []).some((item) => item.id === 'dcal114'));
  const daveMeta = await app.store.ownedSharedObjects(daveId).catch(() => null);
  ok('G11 force 后 dave 的用户数据不可再读（ownedSharedObjects 抛错或为空）', daveMeta === null || daveMeta.count === 0);
} finally {
  await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`SUMMARY failures=${failures}`);
process.exit(failures ? 1 : 0);
