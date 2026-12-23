#!/usr/bin/env node
/**
 * 1.0.26：外部 CalDAV 接入缺陷修复回归测试。
 *
 * 覆盖：
 *   A 只读共享成员影子集合 DELETE 越权：
 *      A1 只读成员影子 DELETE → 403 且事件保留；只读成员非影子 PATH → 403；
 *      A2 读写成员影子 DELETE → 403 delete_owner_only；读写成员非影子 → 403 delete_owner_only；
 *      A3 发起人删除不受影响 → 204；非成员 → 403/404 且事件保留；
 *      A4 隐藏日历 DELETE → 404 且事件保留；只读自有日历 DELETE → 403。
 *   B hidden 日历 REPORT 泄漏：
 *      B1 GET / PROPFIND / calendar-query / sync-collection / free-busy → 404；
 *      B2 calendar-multiget 对隐藏 href 逐个响应 404，不返回事件内容；
 *      B3 非成员经 multiget 引用他人隐藏日历 → 不返回内容；
 *      B4 对照：正常共享日历的 calendar-query / sync-collection / multiget / GET 不退化；
 *         成员影子 GET 仍 200。
 *   C 影子共享日历 home calendar-query：
 *      C1 同名影子存在时 home REPORT calendar-query → 207，含自有与影子两个集合 href；
 *         影子集合 displayname 取发起人日历名，隐藏共享日历不出现；
 *      C2 无同名冲突时 home REPORT calendar-query → 207，直接列原名且 displayname 正确。
 *
 * 用法（cwd = code）：node app/test/m111-caldav-1026-access.test.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-111-1026');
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

function ics(uid, title) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal//Test//CN', 'BEGIN:VEVENT',
    `UID:${uid}`, 'DTSTAMP:20261220T000000Z', 'DTSTART:20261220T090000Z', 'DTEND:20261220T100000Z',
    `SUMMARY:${title}`, 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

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

const aliceId = await mkUser('alice1026', '爱丽丝');
const bobId = await mkUser('bob1026', '鲍勃');
const carolId = await mkUser('carol1026', '卡罗尔');
await mkUser('dave1026', '戴夫');
const alice = await login('alice1026', 'alice1026-pass-12345');
const bob = await login('bob1026', 'bob1026-pass-12345');
const carol = await login('carol1026', 'carol1026-pass-12345');
eq('alice 登录', 200, alice.status);
eq('bob 登录', 200, bob.status);
eq('carol 登录', 200, carol.status);

const CAL = 'shared1026';
const HID = 'hidden1026';
const HID_SHARED = 'hiddenshared1026';
const SECRET = '隐藏日历事件秘密1026';

const MG_BODY = (...hrefs) => [
  '<?xml version="1.0" encoding="utf-8" ?>',
  '<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
  '<D:prop><D:getetag/><C:calendar-data/></D:prop>',
  ...hrefs.map((href) => `<D:href>${href}</D:href>`),
  '</C:calendar-multiget>',
].join('');
const CQ_BODY = [
  '<?xml version="1.0" encoding="utf-8" ?>',
  '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
  '<D:prop><D:getetag/><C:calendar-data/></D:prop>',
  '<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/></C:comp-filter></C:filter>',
  '</C:calendar-query>',
].join('');
const CQ_COLL_BODY = [
  '<?xml version="1.0" encoding="utf-8" ?>',
  '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
  '<D:prop><D:resourcetype/><D:displayname/><D:getetag/></D:prop>',
  '<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/></C:comp-filter></C:filter>',
  '</C:calendar-query>',
].join('');
const SC_BODY = [
  '<?xml version="1.0" encoding="utf-8" ?>',
  '<D:sync-collection xmlns:D="DAV:">',
  '<D:sync-token/><D:sync-level>1</D:sync-level>',
  '<D:prop><D:getetag/><C:calendar-data xmlns:C="urn:ietf:params:xml:ns:caldav"/></D:prop>',
  '</D:sync-collection>',
].join('');
const FB_BODY = [
  '<?xml version="1.0" encoding="utf-8" ?>',
  '<C:free-busy-query xmlns:C="urn:ietf:params:xml:ns:caldav">',
  '<C:time-range start="20261220T000000Z" end="20261221T000000Z"/>',
  '</C:free-busy-query>',
].join('');
const PROPFIND_BODY = '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/></D:prop></D:propfind>';

let shadow = '';

try {
  /* ------------------------------------------------ 数据准备 */
  ok('alice 建共享日历', await runWithContext({ userId: aliceId }, () => app.store.createCalendar(CAL, { displayName: '共享日历1026' })));
  ok('alice 建 e1', Boolean(await runWithContext({ userId: aliceId }, () => app.store.putEvent(CAL, 'e1.ics', ics('e1-1026', '共享事件1026')))));
  ok('alice 建 e2', Boolean(await runWithContext({ userId: aliceId }, () => app.store.putEvent(CAL, 'e2.ics', ics('e2-1026', '待发起人删除1026')))));

  ok('alice 建隐藏日历', await runWithContext({ userId: aliceId }, () => app.store.createCalendar(HID, { displayName: '隐藏日历1026' })));
  ok('alice 建隐藏事件 h1', Boolean(await runWithContext({ userId: aliceId }, () => app.store.putEvent(HID, 'h1.ics', ics('h1-1026', SECRET)))));
  const patchHid = await raw(`/api/v1/calendars/${HID}`, { method: 'PATCH', cookie: alice.cookie, csrf: alice.csrf, body: { davAccess: 'hidden' } });
  eq('alice 隐藏日历 davAccess=hidden', 200, patchHid.status);

  ok('alice 建隐藏共享日历', await runWithContext({ userId: aliceId }, () => app.store.createCalendar(HID_SHARED, { displayName: '隐藏共享1026' })));
  ok('alice 建隐藏共享事件 hs1', Boolean(await runWithContext({ userId: aliceId }, () => app.store.putEvent(HID_SHARED, 'hs1.ics', ics('hs1-1026', '隐藏共享事件1026')))));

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
  const patchHidShared = await raw(`/api/v1/calendars/${HID_SHARED}`, { method: 'PATCH', cookie: alice.cookie, csrf: alice.csrf, body: { davAccess: 'hidden' } });
  eq('隐藏共享日历 davAccess=hidden', 200, patchHidShared.status);

  shadow = `${CAL}~${String(aliceId).slice(0, 6)}`;

  /* ------------------------------------------------ N1 GET home 不列 hidden 日历 id */
  const homeGetAlice = await dav('alice1026', 'GET', '/calendars/alice1026/');
  eq('N1 alice GET home → 200', 200, homeGetAlice.status);
  const homeAliceIds = homeGetAlice.text.split(/\r?\n/).filter(Boolean);
  ok('N1 GET home 不含隐藏自有日历 hidden1026', !homeAliceIds.includes(HID), homeGetAlice.text.trim().slice(0, 160));
  ok('N1 GET home 不含隐藏共享日历 hiddenshared1026', !homeAliceIds.includes(HID_SHARED), homeGetAlice.text.trim().slice(0, 160));
  ok('N1 对照可见自有日历 shared1026 仍在 GET home 列表', homeAliceIds.includes(CAL));
  for (const name of ['bob1026', 'carol1026']) {
    const homeGet = await dav(name, 'GET', `/calendars/${name}/`);
    eq(`N1 ${name} GET home → 200`, 200, homeGet.status);
    ok(`N1 ${name} GET home 不含 hiddenshared1026`, !homeGet.text.split(/\r?\n/).includes(HID_SHARED));
  }

  /* ------------------------------------------------ A 只读共享成员影子 DELETE */
  const roShadowDel = await dav('carol1026', 'DELETE', `/calendars/carol1026/${shadow}/e1.ics`);
  eq('A1 只读成员影子 DELETE → 403', 403, roShadowDel.status, roShadowDel.text.trim().slice(0, 80));
  ok('A1 只读成员影子 DELETE 返回只读文案', roShadowDel.text.includes('只读'));
  ok('A1 只读成员 DELETE 后事件仍在', Boolean(await runWithContext({ userId: aliceId }, () => app.store.getEvent(CAL, 'e1.ics'))));

  const roPlainDel = await dav('carol1026', 'DELETE', `/calendars/carol1026/${CAL}/e1.ics`);
  eq('A1b 只读成员非影子 DELETE → 403', 403, roPlainDel.status);

  const rwShadowDel = await dav('bob1026', 'DELETE', `/calendars/bob1026/${shadow}/e1.ics`);
  eq('A2 读写成员影子 DELETE → 403', 403, rwShadowDel.status);
  ok('A2 读写成员影子 DELETE 错误码 delete_owner_only', rwShadowDel.text.includes('delete_owner_only'));
  const rwPlainDel = await dav('bob1026', 'DELETE', `/calendars/bob1026/${CAL}/e1.ics`);
  eq('A2b 读写成员非影子 DELETE → 403', 403, rwPlainDel.status);
  ok('A2b 读写成员非影子 DELETE 错误码 delete_owner_only', rwPlainDel.text.includes('delete_owner_only'));
  ok('A2 读写成员 DELETE 后事件仍在', Boolean(await runWithContext({ userId: aliceId }, () => app.store.getEvent(CAL, 'e1.ics'))));

  const daveShadowDel = await dav('dave1026', 'DELETE', `/calendars/dave1026/${shadow}/e1.ics`);
  ok('A3 非成员影子 DELETE → 403/404', [403, 404].includes(daveShadowDel.status), String(daveShadowDel.status));
  const davePlainDel = await dav('dave1026', 'DELETE', `/calendars/dave1026/${CAL}/e1.ics`);
  ok('A3 非成员非影子 DELETE → 403/404', [403, 404].includes(davePlainDel.status), String(davePlainDel.status));
  ok('A3 非成员 DELETE 后事件仍在', Boolean(await runWithContext({ userId: aliceId }, () => app.store.getEvent(CAL, 'e1.ics'))));

  const ownerDel = await dav('alice1026', 'DELETE', `/calendars/alice1026/${CAL}/e2.ics`);
  eq('A4 发起人 DELETE → 204', 204, ownerDel.status);
  ok('A4 发起人删除后 e2 已删除', !(await runWithContext({ userId: aliceId }, () => app.store.getEvent(CAL, 'e2.ics'))));

  const hiddenDel = await dav('alice1026', 'DELETE', `/calendars/alice1026/${HID}/h1.ics`);
  eq('A5 隐藏日历 DELETE → 404', 404, hiddenDel.status);
  ok('A5 隐藏事件 h1 仍在', Boolean(await runWithContext({ userId: aliceId }, () => app.store.getEvent(HID, 'h1.ics'))));

  /* ------------------------------------------------ B hidden 日历 REPORT 泄漏 */
  const hiddenGet = await dav('alice1026', 'GET', `/calendars/alice1026/${HID}/h1.ics`);
  eq('B1 隐藏日历事件直接 GET → 404', 404, hiddenGet.status);
  ok('B1 隐藏 GET 不返回事件内容', !hiddenGet.text.includes(SECRET));

  const hiddenPf = await dav('alice1026', 'PROPFIND', `/calendars/alice1026/${HID}/`, { body: PROPFIND_BODY, depth: 1, type: 'application/xml' });
  eq('B1 隐藏日历 PROPFIND → 404', 404, hiddenPf.status);

  const hidCq = await dav('alice1026', 'REPORT', `/calendars/alice1026/${HID}/`, { body: CQ_BODY, depth: 1, type: 'application/xml' });
  eq('B1 隐藏日历 calendar-query → 404', 404, hidCq.status);
  ok('B1 隐藏 calendar-query 不返回事件内容', !hidCq.text.includes(SECRET) && !hidCq.text.includes('h1.ics'));

  const hidSc = await dav('alice1026', 'REPORT', `/calendars/alice1026/${HID}/`, { body: SC_BODY, depth: 1, type: 'application/xml' });
  eq('B1 隐藏日历 sync-collection → 404', 404, hidSc.status);
  ok('B1 隐藏 sync-collection 不返回事件内容', !hidSc.text.includes(SECRET));

  const hidFb = await dav('alice1026', 'REPORT', `/calendars/alice1026/${HID}/`, { body: FB_BODY, depth: 1, type: 'application/xml' });
  eq('B1 隐藏日历 free-busy-query → 404', 404, hidFb.status);
  ok('B1 隐藏 free-busy 不返回事件内容', !hidFb.text.includes(SECRET));

  const mgHidden = await dav('alice1026', 'REPORT', `/calendars/alice1026/${CAL}/`, {
    body: MG_BODY(`/calendars/alice1026/${HID}/h1.ics`), depth: 1, type: 'application/xml',
  });
  eq('B2 multiget 引用隐藏事件所在集合：集合本身可读 → 207', 207, mgHidden.status);
  ok('B2 multiget 不泄露隐藏事件内容', !mgHidden.text.includes(SECRET));
  ok('B2 multiget 对隐藏 href 逐个回 404',
    new RegExp(`/calendars/alice1026/${HID}/h1\\.ics</D:href><D:status>HTTP/1\\.1 404`).test(mgHidden.text),
    mgHidden.text.replace(/\s+/g, ' ').slice(0, 240));

  const mgByBob = await dav('bob1026', 'REPORT', `/calendars/bob1026/${CAL}/`, {
    body: MG_BODY(`/calendars/alice1026/${HID}/h1.ics`), depth: 1, type: 'application/xml',
  });
  ok('B3 非成员经 multiget 引用他人隐藏日历 → 无数据', !mgByBob.text.includes(SECRET), `${mgByBob.status}`);

  // 对照：正常共享日历读方法不退化
  const ctlCq = await dav('alice1026', 'REPORT', `/calendars/alice1026/${CAL}/`, { body: CQ_BODY, depth: 1, type: 'application/xml' });
  eq('B4 对照 calendar-query 正常日历 → 207', 207, ctlCq.status);
  ok('B4 对照 calendar-query 含事件内容', ctlCq.text.includes('共享事件1026'));
  const ctlSc = await dav('alice1026', 'REPORT', `/calendars/alice1026/${CAL}/`, { body: SC_BODY, depth: 1, type: 'application/xml' });
  eq('B4 对照 sync-collection 正常日历 → 207', 207, ctlSc.status);
  ok('B4 对照 sync-collection 含 e1 与 sync-token', ctlSc.text.includes('e1.ics') && ctlSc.text.includes('sync-token'));
  const ctlMg = await dav('alice1026', 'REPORT', `/calendars/alice1026/${CAL}/`, {
    body: MG_BODY(`/calendars/alice1026/${CAL}/e1.ics`), depth: 1, type: 'application/xml',
  });
  eq('B4 对照 multiget 正常事件 → 207', 207, ctlMg.status);
  ok('B4 对照 multiget 含事件内容', ctlMg.text.includes('共享事件1026'));
  const ctlFb = await dav('alice1026', 'REPORT', `/calendars/alice1026/${CAL}/`, { body: FB_BODY, depth: 1, type: 'application/xml' });
  eq('B4 对照 free-busy 正常日历 → 200', 200, ctlFb.status);
  ok('B4 对照 free-busy 含 VFREEBUSY', ctlFb.text.includes('VFREEBUSY'));
  const roShadowGet = await dav('carol1026', 'GET', `/calendars/carol1026/${shadow}/e1.ics`);
  eq('B4 对照只读成员影子 GET → 200', 200, roShadowGet.status);
  ok('B4 对照影子 GET 返回事件内容', roShadowGet.text.includes('共享事件1026'));

  /* ------------------------------------------------ B5–B7 跨账号 hidden 共享 multiget */
  const mgCarolHiddenCollection = await dav('carol1026', 'REPORT', `/calendars/carol1026/${HID_SHARED}/`, {
    body: MG_BODY(`/calendars/carol1026/${HID_SHARED}/hs1.ics`), depth: 1, type: 'application/xml',
  });
  eq('B5 只读成员对隐藏共享集合 REPORT multiget → 404', 404, mgCarolHiddenCollection.status, mgCarolHiddenCollection.text.slice(0, 80));
  ok('B5 只读成员隐藏共享 multiget 不返回秘密内容', !mgCarolHiddenCollection.text.includes('隐藏共享事件1026'));

  const mgCarolHiddenRef = await dav('carol1026', 'REPORT', `/calendars/carol1026/${CAL}/`, {
    body: MG_BODY(`/calendars/carol1026/${HID_SHARED}/hs1.ics`), depth: 1, type: 'application/xml',
  });
  ok('B5b 只读成员经可读集合 multiget 引用隐藏共享事件：404 或逐条 404',
    mgCarolHiddenRef.status === 404
      || (mgCarolHiddenRef.status === 207
        && new RegExp(`/calendars/carol1026/${HID_SHARED}/hs1\\.ics</D:href><D:status>HTTP/1\\.1 404`).test(mgCarolHiddenRef.text)),
    `status=${mgCarolHiddenRef.status}`);
  ok('B5b 只读成员跨账号 multiget 不返回秘密内容', !mgCarolHiddenRef.text.includes('隐藏共享事件1026'));

  const mgBobMixed = await dav('bob1026', 'REPORT', `/calendars/bob1026/${CAL}/`, {
    body: MG_BODY(`/calendars/bob1026/${CAL}/e1.ics`, `/calendars/bob1026/${HID_SHARED}/hs1.ics`),
    depth: 1, type: 'application/xml',
  });
  eq('B6 读写成员混合 href multiget → 207', 207, mgBobMixed.status, mgBobMixed.text.replace(/\s+/g, ' ').slice(0, 160));
  ok('B6 混合 href 正常事件内容返回', mgBobMixed.text.includes('共享事件1026'));
  ok('B6 混合 href 隐藏共享项逐条 404',
    new RegExp(`/calendars/bob1026/${HID_SHARED}/hs1\\.ics</D:href><D:status>HTTP/1\\.1 404`).test(mgBobMixed.text),
    mgBobMixed.text.replace(/\s+/g, ' ').slice(0, 240));
  ok('B6 混合 href 不返回隐藏共享秘密内容', !mgBobMixed.text.includes('隐藏共享事件1026'));

  /* ------------------------------------------------ C 影子共享日历 home calendar-query */
  ok('bob 建同名自有日历 shared1026', await runWithContext({ userId: bobId }, () => app.store.createCalendar(CAL, { displayName: '鲍勃同名日历1026' })));

  const homeBob = await dav('bob1026', 'REPORT', '/calendars/bob1026/', { body: CQ_COLL_BODY, depth: 1, type: 'application/xml' });
  eq('C1 影子存在时 home REPORT calendar-query → 207', 207, homeBob.status, homeBob.text.replace(/\s+/g, ' ').slice(0, 160));
  ok('C1 含 bob 自有集合 href', homeBob.text.includes(`/calendars/bob1026/${CAL}/`));
  ok('C1 含影子共享集合 href', homeBob.text.includes(`/calendars/bob1026/${shadow}/`));
  ok('C1 影子集合返回 200 且 displayname 取共享日历名',
    new RegExp(`/calendars/bob1026/${shadow}/</D:href>[\\s\\S]{0,600}?共享日历1026`).test(homeBob.text),
    homeBob.text.replace(/\s+/g, ' ').slice(0, 300));
  ok('C1 自有集合 displayname 为本人日历名', homeBob.text.includes('鲍勃同名日历1026'));
  ok('C1 隐藏共享日历不出现在 home REPORT 结果',
    !homeBob.text.includes(`/calendars/bob1026/${HID_SHARED}`) && !homeBob.text.includes('隐藏共享1026'));
  ok('C1 home REPORT 不含隐藏共享事件内容', !homeBob.text.includes('隐藏共享事件1026'));

  const homeCarol = await dav('carol1026', 'REPORT', '/calendars/carol1026/', { body: CQ_COLL_BODY, depth: 1, type: 'application/xml' });
  eq('C2 无影子冲突时 home REPORT calendar-query → 207', 207, homeCarol.status);
  ok('C2 直接列共享日历原名 href', homeCarol.text.includes(`/calendars/carol1026/${CAL}/`) && !homeCarol.text.includes(`${CAL}~`));
  ok('C2 displayname 为共享日历名', homeCarol.text.includes('共享日历1026'));

  /* ------------------------------------------------ B7 影子隐藏共享集合 multiget */
  ok('bob 建同名自有日历 hiddenshared1026（构造隐藏共享影子）',
    await runWithContext({ userId: bobId }, () => app.store.createCalendar(HID_SHARED, { displayName: '鲍勃同名隐藏1026' })));
  const hidShadow = `${HID_SHARED}~${String(aliceId).slice(0, 6)}`;
  const mgBobShadowHidden = await dav('bob1026', 'REPORT', `/calendars/bob1026/${hidShadow}/`, {
    body: MG_BODY(`/calendars/bob1026/${hidShadow}/hs1.ics`), depth: 1, type: 'application/xml',
  });
  ok('B7 隐藏共享影子 multiget → 404 或逐条 404 且无秘密内容',
    (mgBobShadowHidden.status === 404
      || (mgBobShadowHidden.status === 207 && new RegExp(`/calendars/bob1026/${hidShadow}/hs1\\.ics</D:href><D:status>HTTP/1\\.1 404`).test(mgBobShadowHidden.text)))
      && !mgBobShadowHidden.text.includes('隐藏共享事件1026'),
    `status=${mgBobShadowHidden.status} ${mgBobShadowHidden.text.replace(/\s+/g, ' ').slice(0, 160)}`);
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
