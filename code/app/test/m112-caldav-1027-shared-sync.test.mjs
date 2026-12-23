#!/usr/bin/env node
/**
 * 1.0.27：共享日历非影子路径 sync-collection 403 修复回归测试。
 *
 * 覆盖：
 *   1. 只读成员（carol）非影子共享集合：PROPFIND sync-token 与 store.syncToken/ctag 一致，
 *      ctag/changesSince 走发起人目录；空 token 207 全量；同 token 无变更。
 *   2. 增量：发起人增/改/删后旧 token 207 返回新增、修改与 404 删除项，token 更新；
 *      新 token 再同步无变更。
 *   3. 读写成员（bob）非影子路径同步；bob PUT 写入后发起人与成员同步都见变更。
 *   4. 影子路径与非影子路径 token 与变更 UID 集合一致；token 与 store/ctag 对齐。
 *   5. 发起人自身 sync-collection 仍 207。
 *   6. 非成员 dave sync-collection 403/404 且无事件数据；跨账号孤立日历无数据。
 *   7. 隐藏共享日历对成员 sync-collection/PROPFIND → 404 无数据。
 *   8. 合并集合（default+tasks）sync-collection 回归。
 *
 * 用法（cwd = code）：node app/test/m112-caldav-1027-shared-sync.test.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-112-1027');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');
const { runWithContext } = await import('../lib/request-context.mjs');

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
const server = http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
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
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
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

async function dav(user, method, p, { body = '', depth = null, type = 'text/calendar; charset=utf-8' } = {}) {
  const headers = {
    authorization: `Basic ${Buffer.from(`${user}:${user}-pass-12345`).toString('base64')}`,
    'content-type': type,
  };
  if (depth !== null) headers.depth = String(depth);
  const init = { method, headers };
  if (body && method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') init.body = body;
  const res = await fetch(`${BASE}${p}`, init);
  return { status: res.status, text: await res.text() };
}

function ics(uid, title, start = '20261220T090000Z', end = '20261220T100000Z') {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal//Test//CN', 'BEGIN:VEVENT',
    `UID:${uid}`, 'DTSTAMP:20261220T000000Z', `DTSTART:${start}`, `DTEND:${end}`,
    `SUMMARY:${title}`, 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function todoIcs(uid, title) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal//Test//CN', 'BEGIN:VTODO',
    `UID:${uid}`, 'DTSTAMP:20261220T000000Z', `SUMMARY:${title}`, 'DUE:20261225T090000Z',
    'END:VTODO', 'END:VCALENDAR', '',
  ].join('\r\n');
}

const SC_BODY = (token = '') => [
  '<?xml version="1.0" encoding="utf-8" ?>',
  '<D:sync-collection xmlns:D="DAV:">',
  `<D:sync-token>${token}</D:sync-token><D:sync-level>1</D:sync-level>`,
  '<D:prop><D:getetag/><C:calendar-data xmlns:C="urn:ietf:params:xml:ns:caldav"/></D:prop>',
  '</D:sync-collection>',
].join('');
const SYNC_TOKEN_PROPFIND = '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:sync-token/></D:prop></D:propfind>';
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tokenOf = (text) => {
  const m = /<D:sync-token>([^<]*)<\/D:sync-token>/.exec(text);
  return m ? m[1] : '';
};
const hrefsOf = (text) => [...text.matchAll(/<D:href>([^<]+)<\/D:href>/g)].map((m) => decodeURIComponent(m[1]));
const basenames = (text) => hrefsOf(text).filter((h) => h.endsWith('.ics')).map((h) => h.split('/').pop()).sort();
const responseCount = (text) => (text.match(/<D:response>/g) || []).length;

const admin = await login('admin', 'admin-pass-123');
eq('管理员登录', 200, admin.status);
async function mkUser(username, displayName) {
  const mk = await raw('/api/v1/admin/users', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { username, displayName, password: `${username}-pass-12345`, role: 'user' },
  });
  eq(`创建用户 ${username}`, 201, mk.status);
  return mk.body.user.id;
}

const aliceId = await mkUser('alice1027', '爱丽丝');
const bobId = await mkUser('bob1027', '鲍勃');
const carolId = await mkUser('carol1027', '卡罗尔');
const daveId = await mkUser('dave1027', '戴夫');
const alice = await login('alice1027', 'alice1027-pass-12345');
const bob = await login('bob1027', 'bob1027-pass-12345');
const carol = await login('carol1027', 'carol1027-pass-12345');
eq('alice 登录', 200, alice.status);
eq('bob 登录', 200, bob.status);
eq('carol 登录', 200, carol.status);

const CAL = 'shared1027';
const HID_SHARED = 'hiddenshared1027';
let shadow = '';
const evTitle = '共享事件1027';
const evTitleNew = '共享事件1027改';
const SECRET = '隐藏共享事件秘密1027';

try {
  /* ------------------------------------------------ 数据准备 */
  ok('alice 建共享日历', await runWithContext({ userId: aliceId }, () => app.store.createCalendar(CAL, { displayName: '共享日历1027' })));
  ok('alice 建 e1', Boolean(await runWithContext({ userId: aliceId }, () => app.store.putEvent(CAL, 'e1.ics', ics('e1-1027', evTitle)))));
  ok('alice 建 e2', Boolean(await runWithContext({ userId: aliceId }, () => app.store.putEvent(CAL, 'e2.ics', ics('e2-1027', '待发起人删除1027')))));
  ok('alice 建隐藏共享日历', await runWithContext({ userId: aliceId }, () => app.store.createCalendar(HID_SHARED, { displayName: '隐藏共享1027' })));
  ok('alice 建隐藏共享事件 hs1', Boolean(await runWithContext({ userId: aliceId }, () => app.store.putEvent(HID_SHARED, 'hs1.ics', ics('hs1-1027', SECRET)))));

  const shareCal = async (calId, toUserId, role, session) => {
    const inv = await raw(`/api/v1/calendars/${calId}/shares`, {
      method: 'POST', cookie: alice.cookie, csrf: alice.csrf, body: { toUserId, role },
    });
    eq(`邀请 ${toUserId.slice(0, 6)} ${role} → 201`, 201, inv.status);
    const acc = await raw(`/api/v1/shares/invites/${inv.body.invite.id}/accept`, {
      method: 'POST', cookie: session.cookie, csrf: session.csrf, body: {},
    });
    eq(`接受 ${role} → 200`, 200, acc.status);
  };
  await shareCal(CAL, bobId, 'write', bob);
  await shareCal(CAL, carolId, 'read', carol);
  await shareCal(HID_SHARED, bobId, 'write', bob);
  await shareCal(HID_SHARED, carolId, 'read', carol);
  const patchHidShared = await raw(`/api/v1/calendars/${HID_SHARED}`, {
    method: 'PATCH', cookie: alice.cookie, csrf: alice.csrf, body: { davAccess: 'hidden' },
  });
  eq('隐藏共享日历 davAccess=hidden', 200, patchHidShared.status);
  shadow = `${CAL}~${String(aliceId).slice(0, 6)}`;

  /* ------------------------------------------------ 1. 只读成员非影子：token 属性与 store 对齐 */
  const carolToken = await runWithContext({ userId: carolId }, () => app.store.syncToken(CAL));
  const aliceToken = await runWithContext({ userId: aliceId }, () => app.store.syncToken(CAL));
  const carolCtag = await runWithContext({ userId: carolId }, () => app.store.ctag(CAL));
  const aliceCtag = await runWithContext({ userId: aliceId }, () => app.store.ctag(CAL));
  eq('1a carol 上下文 syncToken 与 alice 一致', aliceToken, carolToken);
  eq('1b carol 上下文 ctag 与 alice 一致且 >0', aliceCtag, carolCtag);
  ok('1c carol 上下文 ctag > 0', carolCtag > 0);
  const carolChanges0 = await runWithContext({ userId: carolId }, () => app.store.changesSince(CAL, ''));
  ok('1d carol 上下文 changesSince 空 token 返回全量且 token 一致',
    !carolChanges0.error && carolChanges0.token === carolToken
      && carolChanges0.changes.map((c) => c.uid).sort().join(',') === 'e1,e2',
    carolChanges0.error || String((carolChanges0.changes || []).length));

  const pfCarol = await dav('carol1027', 'PROPFIND', `/calendars/carol1027/${CAL}/`, {
    body: SYNC_TOKEN_PROPFIND, depth: 0, type: 'application/xml',
  });
  eq('1e carol 非影子 PROPFIND sync-token → 207', 207, pfCarol.status);
  eq('1f PROPFIND sync-token 等于 store.syncToken', carolToken, tokenOf(pfCarol.text));

  const scCarol0 = await dav('carol1027', 'REPORT', `/calendars/carol1027/${CAL}/`, {
    body: SC_BODY(''), depth: 1, type: 'application/xml',
  });
  eq('1g carol 非影子 sync-collection 空 token → 207', 207, scCarol0.status, scCarol0.text.replace(/\s+/g, ' ').slice(0, 120));
  eq('1h carol 空 token 返回 e1 与 e2', 'e1.ics,e2.ics', basenames(scCarol0.text).join(','));
  eq('1i carol 空 token 返回 sync-token 等于 store', carolToken, tokenOf(scCarol0.text));
  const T0 = tokenOf(scCarol0.text);

  const scCarolSame = await dav('carol1027', 'REPORT', `/calendars/carol1027/${CAL}/`, {
    body: SC_BODY(T0), depth: 1, type: 'application/xml',
  });
  eq('1j carol 同 token 再同步 → 207', 207, scCarolSame.status);
  eq('1k carol 同 token 再同步无变更项', 0, responseCount(scCarolSame.text));
  eq('1l carol 同 token 返回 token 不变', T0, tokenOf(scCarolSame.text));

  /* ------------------------------------------------ 2. 增量：改 e1、增 e3、删 e2 */
  const putE1 = await dav('alice1027', 'PUT', `/calendars/alice1027/${CAL}/e1.ics`, {
    body: ics('e1-1027', evTitleNew), type: 'text/calendar',
  });
  ok('2a 发起人改 e1 → 2xx', putE1.status >= 200 && putE1.status < 300, String(putE1.status));
  const putE3 = await dav('alice1027', 'PUT', `/calendars/alice1027/${CAL}/e3.ics`, {
    body: ics('e3-1027', '共享事件1027新增'), type: 'text/calendar',
  });
  ok('2b 发起人增 e3 → 2xx', putE3.status >= 200 && putE3.status < 300, String(putE3.status));

  const scCarol1 = await dav('carol1027', 'REPORT', `/calendars/carol1027/${CAL}/`, {
    body: SC_BODY(T0), depth: 1, type: 'application/xml',
  });
  eq('2c carol 旧 token 增量同步 → 207', 207, scCarol1.status, scCarol1.text.replace(/\s+/g, ' ').slice(0, 120));
  eq('2d carol 增量只含 e1 与 e3', 'e1.ics,e3.ics', basenames(scCarol1.text).join(','));
  ok('2e carol 增量 e1 内容为修改后标题', scCarol1.text.includes(evTitleNew));
  ok('2f carol 增量不含已删除的 e2 变更', !basenames(scCarol1.text).includes('e2.ics'));
  const T1 = tokenOf(scCarol1.text);
  ok('2g carol 增量后 token 已更新', T1 && T1 !== T0, `${T0} -> ${T1}`);

  const delE2 = await dav('alice1027', 'DELETE', `/calendars/alice1027/${CAL}/e2.ics`);
  eq('2h 发起人删 e2 → 204', 204, delE2.status);
  const scCarol2 = await dav('carol1027', 'REPORT', `/calendars/carol1027/${CAL}/`, {
    body: SC_BODY(T1), depth: 1, type: 'application/xml',
  });
  eq('2i carol 删除后增量 → 207', 207, scCarol2.status);
  ok('2j carol 删除后增量含 e2 的 404 删除项',
    new RegExp(`/calendars/carol1027/${CAL}/e2\\.ics</D:href><D:status>HTTP/1\\.1 404 Not Found`).test(scCarol2.text),
    scCarol2.text.replace(/\s+/g, ' ').slice(0, 200));
  ok('2k carol 删除后增量只含 e2', 'e2.ics' === basenames(scCarol2.text).join(','));
  const T2 = tokenOf(scCarol2.text);
  ok('2l carol 删除后 token 已更新', T2 && T2 !== T1, `${T1} -> ${T2}`);
  const scCarol3 = await dav('carol1027', 'REPORT', `/calendars/carol1027/${CAL}/`, {
    body: SC_BODY(T2), depth: 1, type: 'application/xml',
  });
  eq('2m carol 新 token 再同步 → 207', 207, scCarol3.status);
  eq('2n carol 新 token 再同步无变更项', 0, responseCount(scCarol3.text));

  /* ------------------------------------------------ 3. 读写成员 bob 非影子 + PUT */
  const scBobBeforePut = await dav('bob1027', 'REPORT', `/calendars/bob1027/${CAL}/`, {
    body: SC_BODY(''), depth: 1, type: 'application/xml',
  });
  eq('3a bob 非影子空 token → 207', 207, scBobBeforePut.status);
  eq('3b bob 全量含 e1 与 e3 且不含 e2', 'e1.ics,e3.ics', basenames(scBobBeforePut.text).join(','));
  const Tb0 = tokenOf(scBobBeforePut.text);
  eq('3c bob token 与 carol 一致', T2, Tb0);

  const pfBob = await dav('bob1027', 'PROPFIND', `/calendars/bob1027/${CAL}/`, {
    body: SYNC_TOKEN_PROPFIND, depth: 0, type: 'application/xml',
  });
  eq('3d bob 非影子 PROPFIND sync-token → 207', 207, pfBob.status);
  eq('3e bob PROPFIND sync-token 等于 store', Tb0, tokenOf(pfBob.text));

  const bobPut = await dav('bob1027', 'PUT', `/calendars/bob1027/${CAL}/e3.ics`, {
    body: ics('e3-1027', '成员修改共享事件1027'), type: 'text/calendar',
  });
  ok('3f bob 非影子 PUT 修改 e3 → 2xx（共享写成员只改不建）', bobPut.status >= 200 && bobPut.status < 300,
    `${bobPut.status} ${bobPut.text.slice(0, 80)}`);
  const e3ev = await runWithContext({ userId: aliceId }, () => app.store.getEvent(CAL, 'e3.ics'));
  ok('3g 发起人目录可见 bob 修改的 e3 内容', Boolean(e3ev && String(e3ev.content || '').includes('成员修改共享事件1027')));
  const scAliceAfterPut = await dav('alice1027', 'REPORT', `/calendars/alice1027/${CAL}/`, {
    body: SC_BODY(Tb0), depth: 1, type: 'application/xml',
  });
  eq('3h 发起人用旧 token 同步 → 207', 207, scAliceAfterPut.status);
  eq('3i 发起人增量见 bob 修改的 e3', 'e3.ics', basenames(scAliceAfterPut.text).join(','));
  ok('3i2 发起人增量 e3 内容为成员修改后标题', scAliceAfterPut.text.includes('成员修改共享事件1027'));
  const scBobAfterPut = await dav('bob1027', 'REPORT', `/calendars/bob1027/${CAL}/`, {
    body: SC_BODY(Tb0), depth: 1, type: 'application/xml',
  });
  eq('3j bob 旧 token 同步见自己修改的 e3', 'e3.ics', basenames(scBobAfterPut.text).join(','));
  const T3 = tokenOf(scBobAfterPut.text);
  eq('3k 发起人与成员同步后 token 一致', tokenOf(scAliceAfterPut.text), T3);
  const bobCreate = await dav('bob1027', 'PUT', `/calendars/bob1027/${CAL}/new1027.ics`, {
    body: ics('new-1027', '写成员新建1027'), type: 'text/calendar',
  });
  eq('3l 共享写成员新建日程仍被拒 → 403（写路径规则不变）', 403, bobCreate.status, bobCreate.text.slice(0, 80));

  /* ------------------------------------------------ 4. 影子与非影子一致 */
  const scBobShadow = await dav('bob1027', 'REPORT', `/calendars/bob1027/${shadow}/`, {
    body: SC_BODY(Tb0), depth: 1, type: 'application/xml',
  });
  eq('4a bob 影子路径旧 token 同步 → 207', 207, scBobShadow.status, scBobShadow.text.replace(/\s+/g, ' ').slice(0, 120));
  eq('4b 影子与非影子 token 一致', tokenOf(scBobAfterPut.text), tokenOf(scBobShadow.text));
  ok('4c 影子路径返回影子 href', hrefsOf(scBobShadow.text).includes(`/calendars/bob1027/${shadow}/e3.ics`),
    hrefsOf(scBobShadow.text).join(' ').slice(0, 160));
  eq('4d 影子与非影子变更文件集合一致', basenames(scBobAfterPut.text).join(','), basenames(scBobShadow.text).join(','));
  const scBobShadow0 = await dav('bob1027', 'REPORT', `/calendars/bob1027/${shadow}/`, {
    body: SC_BODY(''), depth: 1, type: 'application/xml',
  });
  eq('4e bob 影子路径空 token → 207', 207, scBobShadow0.status);
  eq('4f bob 影子路径全量 token 与非影子一致', T3, tokenOf(scBobShadow0.text));
  eq('4g bob 影子路径全量含 e1/e3', 'e1.ics,e3.ics', basenames(scBobShadow0.text).join(','));
  const pfBobShadow = await dav('bob1027', 'PROPFIND', `/calendars/bob1027/${shadow}/`, {
    body: SYNC_TOKEN_PROPFIND, depth: 0, type: 'application/xml',
  });
  eq('4h bob 影子路径 PROPFIND sync-token → 207', 207, pfBobShadow.status);
  eq('4i bob 影子路径 PROPFIND token 与 store 一致', T3, tokenOf(pfBobShadow.text));

  /* ------------------------------------------------ 5. 发起人自身仍正常 */
  const scAliceOwn = await dav('alice1027', 'REPORT', `/calendars/alice1027/${CAL}/`, {
    body: SC_BODY(''), depth: 1, type: 'application/xml',
  });
  eq('5a 发起人自身 sync-collection 空 token → 207', 207, scAliceOwn.status);
  eq('5b 发起人全量含 e1/e3', 'e1.ics,e3.ics', basenames(scAliceOwn.text).join(','));
  const aliceTokenNow = await runWithContext({ userId: aliceId }, () => app.store.syncToken(CAL));
  eq('5c 发起人 token 与 store.syncToken 一致', aliceTokenNow, tokenOf(scAliceOwn.text));
  eq('5d 发起人 token 与成员同步 token 一致', T3, tokenOf(scAliceOwn.text));
  const pfAlice = await dav('alice1027', 'PROPFIND', `/calendars/alice1027/${CAL}/`, {
    body: SYNC_TOKEN_PROPFIND, depth: 0, type: 'application/xml',
  });
  eq('5e 发起人 PROPFIND sync-token → 207', 207, pfAlice.status);
  eq('5f 发起人 PROPFIND token 等于 sync-collection token', T3, tokenOf(pfAlice.text));

  /* ------------------------------------------------ 6. 非成员与隔离 */
  const scDave = await dav('dave1027', 'REPORT', `/calendars/dave1027/${CAL}/`, {
    body: SC_BODY(''), depth: 1, type: 'application/xml',
  });
  ok('6a 非成员 dave sync-collection → 403/404', [403, 404].includes(scDave.status), String(scDave.status));
  ok('6b 非成员 dave 无事件数据', !scDave.text.includes(evTitleNew) && !scDave.text.includes('e1.ics') && !scDave.text.includes('e4.ics'));
  const daveChanges = await runWithContext({ userId: daveId }, () => app.store.changesSince(CAL, ''));
  eq('6c dave 上下文 store.changesSince 返回 invalid', 'invalid', daveChanges.error || 'no-error');
  ok('6d dave 上下文 store.changesSince 无变更数据', !daveChanges.changes);
  eq('6e dave 上下文 ctag 为 0', 0, await runWithContext({ userId: daveId }, () => app.store.ctag(CAL)));
  ok('6f dave 建自己的日历 private1027', await runWithContext({ userId: daveId }, () => app.store.createCalendar('private1027', { displayName: '戴夫私有1027' })));
  ok('6g dave 建私有事件 p1', Boolean(await runWithContext({ userId: daveId }, () => app.store.putEvent('private1027', 'p1.ics', ics('p1-1027', '戴夫私有秘密1027')))));
  const scCarolPrivate = await dav('carol1027', 'REPORT', `/calendars/carol1027/private1027/`, {
    body: SC_BODY(''), depth: 1, type: 'application/xml',
  });
  ok('6h carol 同步他人私有日历 → 403/404', [403, 404].includes(scCarolPrivate.status), String(scCarolPrivate.status));
  ok('6i carol 同步他人私有日历无数据', !scCarolPrivate.text.includes('戴夫私有秘密1027') && !scCarolPrivate.text.includes('p1.ics'));

  /* ------------------------------------------------ 7. 隐藏共享对成员不可见 */
  const scCarolHidden = await dav('carol1027', 'REPORT', `/calendars/carol1027/${HID_SHARED}/`, {
    body: SC_BODY(''), depth: 1, type: 'application/xml',
  });
  eq('7a carol 隐藏共享 sync-collection → 404', 404, scCarolHidden.status);
  ok('7b carol 隐藏共享无数据', !scCarolHidden.text.includes(SECRET) && !scCarolHidden.text.includes('hs1.ics'));
  const pfCarolHidden = await dav('carol1027', 'PROPFIND', `/calendars/carol1027/${HID_SHARED}/`, {
    body: SYNC_TOKEN_PROPFIND, depth: 0, type: 'application/xml',
  });
  eq('7c carol 隐藏共享 PROPFIND sync-token → 404', 404, pfCarolHidden.status);
  ok('7d carol 隐藏共享 PROPFIND 不返回 token', !tokenOf(pfCarolHidden.text));
  const hidShadow = `${HID_SHARED}~${String(aliceId).slice(0, 6)}`;
  const scBobHiddenShadow = await dav('bob1027', 'REPORT', `/calendars/bob1027/${hidShadow}/`, {
    body: SC_BODY(''), depth: 1, type: 'application/xml',
  });
  eq('7e bob 隐藏共享影子 sync-collection → 404', 404, scBobHiddenShadow.status);
  ok('7f bob 隐藏共享影子无数据', !scBobHiddenShadow.text.includes(SECRET));

  /* ------------------------------------------------ 8. 合并集合 default+tasks 回归 */
  const enableMerge = await raw('/api/v1/kv/cal:settings', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: { tasksMerge: { enabled: true, taskCalendarId: 'tasks', calendarId: 'default' } },
  });
  eq('8a alice 开启任务合并同步 → 200', 200, enableMerge.status);
  const putMergeEvent = await dav('alice1027', 'PUT', `/calendars/alice1027/default/me1.ics`, {
    body: ics('me1-1027', '合并事件1027'), type: 'text/calendar',
  });
  ok('8b 合并集合 PUT 事件 → 2xx', putMergeEvent.status >= 200 && putMergeEvent.status < 300, String(putMergeEvent.status));
  const putMergeTask = await dav('alice1027', 'PUT', `/calendars/alice1027/default/mt1.ics`, {
    body: todoIcs('mt1-1027', '合并任务1027'), type: 'text/calendar',
  });
  ok('8c 合并集合 PUT 任务 → 2xx', putMergeTask.status >= 200 && putMergeTask.status < 300, String(putMergeTask.status));
  const scMerge0 = await dav('alice1027', 'REPORT', `/calendars/alice1027/default/`, {
    body: SC_BODY(''), depth: 1, type: 'application/xml',
  });
  eq('8d 合并集合 sync-collection → 207', 207, scMerge0.status, scMerge0.text.replace(/\s+/g, ' ').slice(0, 120));
  ok('8e 合并集合返回事件 me1', scMerge0.text.includes('me1.ics'));
  ok('8f 合并集合返回任务 mt1', scMerge0.text.includes('mt1.ics'));
  const Tm0 = tokenOf(scMerge0.text);
  ok('8g 合并集合返回非空 sync-token', Boolean(Tm0), Tm0);
  const putMergeTask2 = await dav('alice1027', 'PUT', `/calendars/alice1027/default/mt2.ics`, {
    body: todoIcs('mt2-1027', '合并任务1027二'), type: 'text/calendar',
  });
  ok('8h 合并集合再 PUT 任务 mt2 → 2xx', putMergeTask2.status >= 200 && putMergeTask2.status < 300, String(putMergeTask2.status));
  const scMerge1 = await dav('alice1027', 'REPORT', `/calendars/alice1027/default/`, {
    body: SC_BODY(Tm0), depth: 1, type: 'application/xml',
  });
  eq('8i 合并集合带旧 token 再同步 → 207', 207, scMerge1.status);
  ok('8j 合并集合 token 随任务写入变化', tokenOf(scMerge1.text) && tokenOf(scMerge1.text) !== Tm0, `${Tm0} -> ${tokenOf(scMerge1.text)}`);
  ok('8k 合并集合返回新任务 mt2', scMerge1.text.includes('mt2.ics'));
} catch (err) {
  failures += 1;
  console.log('[FAIL] 测试异常:', err && err.stack ? err.stack : err);
}

const passed = results.length - failures;
console.log(`\nSUMMARY checks=${results.length} failed=${failures} passed=${passed}`);

await new Promise((resolve) => server.close(resolve));
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* Windows 上偶尔锁文件，留待清理 */
}
if (failures > 0) process.exitCode = 1;
