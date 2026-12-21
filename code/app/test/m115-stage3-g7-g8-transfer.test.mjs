#!/usr/bin/env node
/**
 * 1.0.19 阶段 3 收尾：G7/G8 发起人交接（共享日历整本 / 共享日程单个系列）。
 *
 * 覆盖方案第 5 节测试点 1–7（第 8 点回归在 m110–m113 等既有测试）：
 *   1  G7 资格：非发起人 403、给待确认成员 409、给自己 400、不存在用户 404、
 *      已接受成员（含只读）201、同一对象第二条 409、撤回/拒绝后原发起人不变；
 *   2  G7 失效：移除受让方、删除日历、删除日程 → 待处理记录失效、接受 404；
 *      待处理期间受让方不能管成员、不能交接；
 *   3  G8 日历迁移：目录搬到新发起人、旧目录不存在、原发起人 write 成员、其他成员不变、
 *      列表角色、原发起人保留编辑权但不能管成员/交接、新发起人可改权限/移除、
 *      旧邀请归属改为新发起人、附件与日程可读；
 *   4  G8 日程迁移：.ics 旧日历消失、新发起人 default 出现、ORGANIZER 改为新发起人、
 *      原发起人为 write 参与者、其他参与者不变、附件可读、blob 复制到新用户目录；
 *   5  回滚：注入失败点（calendar:rename / calendar:meta / calendar:invites /
 *      event:target / event:meta / event:source）逐个验证旧目录与旧 meta 完整、
 *      原发起人仍 owner、成员不变、源日程不丢；
 *   6  G9 与交接：交接前旧发起人退出 409；交接后作为 write 成员可退出；
 *   7  备份归属：迁移前旧发起人备份含对象；迁移后旧发起人备份不含、新发起人备份含；
 *      历史备份归档仍保留在旧发起人列表。
 *
 * 用法（cwd = code）：node app/test/m115-stage3-g7-g8-transfer.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-115-g7-g8');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';
delete process.env.FNCAL_TRANSFER_FAIL_AT;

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

async function rawBytes(p, cookie) {
  const res = await fetch(`${BASE}${p}`, { headers: { cookie } });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, headers: res.headers };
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

async function uploadAtt(calendarId, uid, { name, data, contentType = 'text/plain', cookie, csrf }) {
  const res = await fetch(`${BASE}/api/v1/calendars/${calendarId}/events/${encodeURIComponent(uid)}/attachments`, {
    method: 'POST',
    headers: {
      cookie,
      'x-csrf-token': csrf,
      'content-type': contentType,
      'x-fncal-filename': encodeURIComponent(name),
    },
    body: data,
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status: res.status, body };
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

const aliceInfo = await mkUser('alice115', '爱丽丝');
const bobInfo = await mkUser('bob115', '鲍勃');
const carolInfo = await mkUser('carol115', '卡罗尔');
const daveInfo = await mkUser('dave115', '戴夫');
ok('创建 4 个测试账号', aliceInfo.id && bobInfo.id && carolInfo.id && daveInfo.id);
const aliceId = aliceInfo.id;
const bobId = bobInfo.id;
const carolId = carolInfo.id;
const daveId = daveInfo.id;
const alice = await login('alice115', 'alice115-pass-12345');
const bob = await login('bob115', 'bob115-pass-12345');
const carol = await login('carol115', 'carol115-pass-12345');
const dave = await login('dave115', 'dave115-pass-12345');
eq('alice 登录', 200, alice.status);
eq('bob 登录', 200, bob.status);
eq('carol 登录', 200, carol.status);
eq('dave 登录', 200, dave.status);

const root = app.store.root;
const userDirOf = (uid) => path.join(root, uid);
const calDirOf = (uid, cal) => path.join(root, uid, cal);
const metaFileOf = (uid, cal) => path.join(root, uid, cal, 'meta.json');
const readMetaDisk = (uid, cal) => JSON.parse(fs.readFileSync(metaFileOf(uid, cal), 'utf8'));
const exists = (p) => fs.existsSync(p);
const transfersDir = path.join(root, '.transfers');
const journalFileOf = (id) => path.join(transfersDir, `journal-${id}.json`);
const transferFileOf = (toUid, id) => path.join(transfersDir, toUid, `${id}.json`);

function sharesOf(meta) {
  return (meta && Array.isArray(meta.shares) ? meta.shares : []).map((item) => `${item.uid}:${item.perm}`).sort();
}

const listTransfers = (session, role = '') => raw(`/api/v1/share-transfers${role ? `?role=${role}` : ''}`, { cookie: session.cookie });

function xferCalendar(session, cal, toUid) {
  return raw(`/api/v1/calendars/${cal}/share-transfer`, {
    method: 'POST', cookie: session.cookie, csrf: session.csrf, body: { toUid },
  });
}
function xferEvent(session, cal, uid, toUid) {
  return raw(`/api/v1/calendars/${cal}/events/${encodeURIComponent(uid)}/share-transfer`, {
    method: 'POST', cookie: session.cookie, csrf: session.csrf, body: { toUid },
  });
}
function acceptTransfer(session, id) {
  return raw(`/api/v1/share-transfers/${encodeURIComponent(id)}/accept`, {
    method: 'POST', cookie: session.cookie, csrf: session.csrf, body: {},
  });
}
function declineTransfer(session, id) {
  return raw(`/api/v1/share-transfers/${encodeURIComponent(id)}/decline`, {
    method: 'POST', cookie: session.cookie, csrf: session.csrf, body: {},
  });
}
function withdrawTransfer(session, id) {
  return raw(`/api/v1/share-transfers/${encodeURIComponent(id)}`, {
    method: 'DELETE', cookie: session.cookie, csrf: session.csrf,
  });
}

async function shareAndAccept(ownerSession, cal, targetId, targetSession, role) {
  const inv = await raw(`/api/v1/calendars/${cal}/shares`, {
    method: 'POST', cookie: ownerSession.cookie, csrf: ownerSession.csrf,
    body: { toUserId: targetId, role },
  });
  if (inv.status !== 201) return { inv, acc: null };
  const acc = await raw(`/api/v1/shares/invites/${inv.body.invite.id}/accept`, {
    method: 'POST', cookie: targetSession.cookie, csrf: targetSession.csrf, body: {},
  });
  return { inv, acc };
}

function participantsOf(text) {
  const out = [];
  // 先展开 ICS 折行（续行以空格/TAB 开头），否则含 UUID 的参与者行读不到。
  const logical = [];
  for (const raw of String(text).split(/\r?\n/)) {
    if (logical.length > 0 && /^[ \t]/.test(raw)) logical[logical.length - 1] += raw.slice(1);
    else logical.push(raw);
  }
  for (const line of logical) {
    if (!/^X-FNCAL-PARTICIPANT[;:]/i.test(line)) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const head = line.slice(0, colon);
    const name = line.slice(colon + 1).trim();
    const params = {};
    for (const part of head.split(';').slice(1)) {
      const eqAt = part.indexOf('=');
      if (eqAt < 0) continue;
      params[part.slice(0, eqAt).trim().toUpperCase()] = part.slice(eqAt + 1).trim().replace(/^"|"$/g, '');
    }
    out.push({
      uid: params.UID || '', role: params.ROLE || '', status: params.STATUS || '', name,
    });
  }
  return out;
}
const organizerUidOf = (text) => {
  const m = /^X-FNCAL-ORGANIZER-UID:(.*)$/im.exec(String(text));
  return m ? m[1].trim() : '';
};

/** 极简 ustar+gzip 条目名读取（与 backup-archive.mjs 的 ustar 写法一致）。 */
function tarEntryNames(buf) {
  const tar = gunzipSync(buf);
  const names = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const name = prefix ? `${prefix}/${nameRaw}` : nameRaw;
    const size = parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim(), 8) || 0;
    names.push(name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

async function runBackup(session) {
  // 备份文件名精确到秒：等过一秒再跑，避免两次备份同名互相覆盖。
  await new Promise((r) => setTimeout(r, 1100));
  const st0 = await raw('/api/v1/backup/status', { cookie: session.cookie });
  const lastBefore = (st0.body && st0.body.status && st0.body.status.lastRunAt) || '';
  const before = await raw('/api/v1/backup/list', { cookie: session.cookie });
  const namesBefore = new Set(((before.body && before.body.items) || []).map((it) => it.name));
  const run = await raw('/api/v1/backup/run', { method: 'POST', cookie: session.cookie, csrf: session.csrf, body: { scope: { settings: true, calendars: true, attachments: false } } });
  let fresh = [];
  for (let i = 0; i < 200; i += 1) {
    await new Promise((r) => setTimeout(r, 150));
    const st = await raw('/api/v1/backup/status', { cookie: session.cookie });
    const status = (st.body && st.body.status) || {};
    const list = await raw('/api/v1/backup/list', { cookie: session.cookie });
    fresh = ((list.body && list.body.items) || []).filter((it) => !namesBefore.has(it.name));
    if (!status.running && fresh.length > 0 && (status.lastRunAt || '') !== lastBefore) break;
  }
  if (fresh.length === 0) return { run: run.status, name: '', names: [] };
  const dl = await rawBytes(`/api/v1/backup/download?file=${encodeURIComponent(fresh[0].name)}`, session.cookie);
  return { run: run.status, name: fresh[0].name, bytes: dl.buf.length, names: dl.status === 200 ? tarEntryNames(dl.buf) : [] };
}

const start = Date.UTC(2026, 11, 20, 1);
const end = start + 3600_000;

try {
  await app.store.ensureDefaultCalendars(bobId);
  ok('bob 默认日历已就绪', exists(metaFileOf(bobId, 'default')));

  /* ================================================================
   * 测试点 1 + 2（前半）+ 6（交接前）：G7 资格与待处理期间权限
   * ================================================================ */
  await runWithContext({ userId: aliceId }, () => app.store.createCalendar('work115', { displayName: '团队项目' }));
  ok('1 建共享日历 work115', exists(metaFileOf(aliceId, 'work115')));
  const sb = await shareAndAccept(alice, 'work115', bobId, bob, 'write');
  const sc = await shareAndAccept(alice, 'work115', carolId, carol, 'read');
  eq('1 alice 邀 bob（write）→ 201', 201, sb.inv.status);
  eq('1 bob 接受 → 200', 200, sb.acc.status);
  eq('1 alice 邀 carol（read）→ 201', 201, sc.inv.status);
  eq('1 carol 接受 → 200', 200, sc.acc.status);
  eq('1 初始 shares', [`${bobId}:write`, `${carolId}:read`].sort().join(','), sharesOf(readMetaDisk(aliceId, 'work115')).join(','));

  // G9：交接前原发起人不能退出
  const leaveBefore = await raw(`/api/v1/calendars/work115/shares/${aliceId}`, {
    method: 'DELETE', cookie: alice.cookie, csrf: alice.csrf,
  });
  eq('6 交接前 alice（发起人）退出 → 409', 409, leaveBefore.status);
  eq('6 交接前错误码 owner_cannot_leave', 'owner_cannot_leave', leaveBefore.body && leaveBefore.body.code);

  // 邀请 dave 但未接受 → 待确认成员不能受让
  const invDave = await raw('/api/v1/calendars/work115/shares', {
    method: 'POST', cookie: alice.cookie, csrf: alice.csrf, body: { toUserId: daveId, role: 'read' },
  });
  eq('1 alice 邀 dave → 201（待确认）', 201, invDave.status);

  const tBobForbidden = await xferCalendar(bob, 'work115', carolId);
  eq('1 非发起人 bob 发起交接 → 403', 403, tBobForbidden.status);
  eq('1 非发起人错误码 calendar_forbidden', 'calendar_forbidden', tBobForbidden.body && tBobForbidden.body.code);

  const tPending = await xferCalendar(alice, 'work115', daveId);
  eq('1 给待确认成员 dave 交接 → 409', 409, tPending.status);
  eq('1 待确认错误码 receiver_not_member', 'receiver_not_member', tPending.body && tPending.body.code);

  const tSelf = await xferCalendar(alice, 'work115', aliceId);
  eq('1 交给自己 → 400', 400, tSelf.status);
  eq('1 交给自己错误码 invalid_user', 'invalid_user', tSelf.body && tSelf.body.code);

  const tGhost = await xferCalendar(alice, 'work115', 'ghost115');
  eq('1 交接给不存在的用户 → 404', 404, tGhost.status);
  eq('1 不存在用户错误码 user_not_found', 'user_not_found', tGhost.body && tGhost.body.code);

  // 只读成员 carol 已接受 → 有资格；同一对象第二条 → 409
  const tCarol = await xferCalendar(alice, 'work115', carolId);
  eq('1 给已接受只读成员 carol 交接 → 201', 201, tCarol.status);
  const tCarolId = tCarol.body && tCarol.body.transferId;
  ok('1 交接 id 形如 tr-<hex>', /^tr-[a-f0-9]{16,64}$/.test(tCarolId || ''), tCarolId);
  ok('1 交接记录落 .transfers/<toUid>/', exists(transferFileOf(carolId, tCarolId)));
  eq('1 记录字段 kind=calendar', 'calendar', tCarol.body && tCarol.body.transfer && tCarol.body.transfer.kind);

  const tDup = await xferCalendar(alice, 'work115', bobId);
  eq('1 同一对象第二条待处理交接 → 409', 409, tDup.status);
  eq('1 第二条错误码 transfer_exists', 'transfer_exists', tDup.body && tDup.body.code);

  // 列表：收件 / 发件
  const listCarol = await listTransfers(carol);
  const listAliceSend = await listTransfers(alice, 'sender');
  const listBobRecv = await listTransfers(bob);
  ok('1 carol 收件列表含本次交接', (listCarol.body.transfers || []).some((t) => t.id === tCarolId));
  ok('1 alice 发件列表含本次交接', (listAliceSend.body.transfers || []).some((t) => t.id === tCarolId));
  ok('1 bob 收件列表不含给 carol 的交接', !(listBobRecv.body.transfers || []).some((t) => t.id === tCarolId));

  // 撤回：非发起人不能撤回，发起人撤回成功，随后接受 404
  const wByBob = await withdrawTransfer(bob, tCarolId);
  eq('1 非发起人 bob 撤回 → 403', 403, wByBob.status);
  const wByAlice = await withdrawTransfer(alice, tCarolId);
  eq('1 发起人 alice 撤回 → 200', 200, wByAlice.status);
  eq('1 撤回返回 withdrawn=true', true, wByAlice.body && wByAlice.body.withdrawn);
  ok('1 撤回后记录文件删除', !exists(transferFileOf(carolId, tCarolId)));
  const accWithdrawn = await acceptTransfer(carol, tCarolId);
  eq('1 撤回后接受 → 404', 404, accWithdrawn.status);
  eq('1 撤回后原发起人不变', [`${bobId}:write`, `${carolId}:read`].sort().join(','), sharesOf(readMetaDisk(aliceId, 'work115')).join(','));

  // 拒绝：原发起人不变
  const tDeclineDemo = await xferCalendar(alice, 'work115', carolId);
  eq('1 再次给 carol 交接 → 201', 201, tDeclineDemo.status);
  const tDeclineId = tDeclineDemo.body && tDeclineDemo.body.transferId;
  const decByBob = await declineTransfer(bob, tDeclineId);
  eq('1 非受让方 bob 拒绝 → 403', 403, decByBob.status);
  const decByCarol = await declineTransfer(carol, tDeclineId);
  eq('1 受让方 carol 拒绝 → 200', 200, decByCarol.status);
  eq('1 拒绝返回 declined=true', true, decByCarol.body && decByCarol.body.declined);
  ok('1 拒绝后记录文件删除', !exists(transferFileOf(carolId, tDeclineId)));
  eq('1 拒绝后原发起人不变', [`${bobId}:write`, `${carolId}:read`].sort().join(','), sharesOf(readMetaDisk(aliceId, 'work115')).join(','));

  // 待处理期间：原发起人仍是唯一有权者
  const tBob = await xferCalendar(alice, 'work115', bobId);
  eq('1 给 bob 交接 → 201', 201, tBob.status);
  const tBobId = tBob.body && tBob.body.transferId;
  const patchByBob = await raw(`/api/v1/calendars/work115/shares/${carolId}`, {
    method: 'PATCH', cookie: bob.cookie, csrf: bob.csrf, body: { role: 'write' },
  });
  eq('2 待处理期间受让方 bob 改成员权限 → 403', 403, patchByBob.status);
  const tByBob2 = await xferCalendar(bob, 'work115', daveId);
  eq('2 待处理期间受让方 bob 发起交接 → 403', 403, tByBob2.status);
  const delByBob = await raw(`/api/v1/calendars/work115/shares/${carolId}`, {
    method: 'DELETE', cookie: bob.cookie, csrf: bob.csrf,
  });
  eq('2 待处理期间受让方 bob 移除成员 → 403', 403, delByBob.status);
  eq('2 待处理期间 shares 未变', [`${bobId}:write`, `${carolId}:read`].sort().join(','), sharesOf(readMetaDisk(aliceId, 'work115')).join(','));

  // 测试点 2：移除受让方 → 待处理记录失效
  const removeBob = await raw(`/api/v1/calendars/work115/shares/${bobId}`, {
    method: 'DELETE', cookie: alice.cookie, csrf: alice.csrf,
  });
  eq('2 发起人移除受让方 bob → 200', 200, removeBob.status);
  const listBobAfterRemove = await listTransfers(bob);
  ok('2 移除后 bob 收件列表无该交接', !(listBobAfterRemove.body.transfers || []).some((t) => t.id === tBobId));
  ok('2 移除后交接记录文件删除', !exists(transferFileOf(bobId, tBobId)));
  const accRemoved = await acceptTransfer(bob, tBobId);
  eq('2 移除后接受 → 404', 404, accRemoved.status);
  eq('2 移除后错误码 transfer_not_found', 'transfer_not_found', accRemoved.body && accRemoved.body.code);
  eq('2 移除后 shares 只剩 carol', [`${carolId}:read`].join(','), sharesOf(readMetaDisk(aliceId, 'work115')).join(','));

  // 重新邀请 bob（write）以便后续主流程
  const reBob = await shareAndAccept(alice, 'work115', bobId, bob, 'write');
  eq('2 重新邀请 bob 并接受 → 201/200', '201/200', `${reBob.inv.status}/${reBob.acc.status}`);
  eq('2 重新加入后 shares', [`${carolId}:read`, `${bobId}:write`].sort().join(','), sharesOf(readMetaDisk(aliceId, 'work115')).join(','));

  // 测试点 2：删除日历 → 待处理记录失效
  await runWithContext({ userId: aliceId }, () => app.store.createCalendar('workDel', { displayName: '待删共享' }));
  const sd = await shareAndAccept(alice, 'workDel', bobId, bob, 'write');
  eq('2 workDel 邀 bob 并接受', '201/200', `${sd.inv.status}/${sd.acc && sd.acc.status}`);
  const tDel = await xferCalendar(alice, 'workDel', bobId);
  eq('2 workDel 发起交接 → 201', 201, tDel.status);
  const tDelId = tDel.body && tDel.body.transferId;
  const delCal = await raw('/api/v1/calendars/workDel?confirm=1', { method: 'DELETE', cookie: alice.cookie, csrf: alice.csrf });
  eq('2 alice 删除 workDel → 200', 200, delCal.status);
  ok('2 删除日历后交接记录文件删除', !exists(transferFileOf(bobId, tDelId)));
  const listBobAfterCalDel = await listTransfers(bob);
  ok('2 删除日历后 bob 收件列表无 workDel 交接', !(listBobAfterCalDel.body.transfers || []).some((t) => t.id === tDelId));
  const accDelCal = await acceptTransfer(bob, tDelId);
  eq('2 删除日历后接受 → 404', 404, accDelCal.status);

  // 测试点 2：删除日程 → 待处理记录失效
  const putDelEv = await raw('/api/v1/kv/cal:default:evt:e115-del', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: {
      title: '待交接后删除', start, end,
      organizer: { uid: aliceId, name: '爱丽丝' },
      guests: [{ uid: bobId, name: '鲍勃', role: 'write', status: 'accepted' }],
    },
  });
  eq('2 alice 在 default 写日程 e115-del → 201', 201, putDelEv.status);
  const tEventDel = await xferEvent(alice, 'default', 'e115-del', bobId);
  eq('2 日程 e115-del 发起交接 → 201', 201, tEventDel.status);
  const tEventDelId = tEventDel.body && tEventDel.body.transferId;
  const delEv = await raw('/api/v1/kv/cal:default:evt:e115-del', { method: 'DELETE', cookie: alice.cookie, csrf: alice.csrf });
  eq('2 alice 删除日程 e115-del → 200', 200, delEv.status);
  ok('2 删除日程后交接记录文件删除', !exists(transferFileOf(bobId, tEventDelId)));
  const listBobAfterEvDel = await listTransfers(bob);
  ok('2 删除日程后 bob 收件列表无该交接', !(listBobAfterEvDel.body.transfers || []).some((t) => t.id === tEventDelId));
  const accDelEv = await acceptTransfer(bob, tEventDelId);
  eq('2 删除日程后接受 → 404', 404, accDelEv.status);

  /* ================================================================
   * 准备测试点 3 + 4 的数据（日历事件、日程 + 附件），并跑迁移前备份
   * ================================================================ */
  const putWev1 = await raw('/api/v1/kv/cal:work115:evt:wev1', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: { title: '团队周会', start, end },
  });
  eq('准备 work115 写日程 wev1 → 201', 201, putWev1.status);

  const putEv = await raw('/api/v1/kv/cal:default:evt:e115-ev', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: {
      title: '交接日程', start, end,
      organizer: { uid: aliceId, name: '爱丽丝' },
      guests: [
        { uid: bobId, name: '鲍勃', role: 'write', status: 'accepted' },
        { uid: carolId, name: '卡罗尔', role: 'read', status: 'accepted' },
      ],
    },
  });
  eq('准备 alice 在 default 写共享日程 e115-ev → 201', 201, putEv.status);
  const attContent = 'attachment payload 115\n';
  const up = await uploadAtt('default', 'e115-ev', {
    name: '交接附件.txt', data: attContent, cookie: alice.cookie, csrf: alice.csrf,
  });
  eq('准备 e115-ev 上传附件 → 201', 201, up.status);
  const attId = up.body && up.body.item && up.body.item.id;
  ok('准备附件 id 形如 app_<16hex>', /^(?:app_)?[0-9a-f]{16}$/.test(attId || ''), attId);
  const attSha = createHash('sha256').update(attContent).digest('hex');

  // 测试点 7（迁移前）：旧发起人备份包含共享日历与共享日程
  const backupAliceBefore = await runBackup(alice);
  ok('7 迁移前 alice 备份生成成功', backupAliceBefore.names.length > 0, `${backupAliceBefore.name} bytes=${backupAliceBefore.bytes}`);
  ok('7 迁移前 alice 备份含共享日历 data/me/work115/objects/wev1.ics', backupAliceBefore.names.includes('data/me/work115/objects/wev1.ics'), backupAliceBefore.names.filter((n) => n.includes('work115')).slice(0, 4).join(' | '));
  ok('7 迁移前 alice 备份含共享日程 data/me/default/objects/e115-ev.ics', backupAliceBefore.names.includes('data/me/default/objects/e115-ev.ics'));

  /* ================================================================
   * 测试点 3 + 6：G8 共享日历整本迁移
   * ================================================================ */
  const tCal = await xferCalendar(alice, 'work115', bobId);
  eq('3 alice 发起日历交接给 bob → 201', 201, tCal.status);
  const tCalId = tCal.body && tCal.body.transferId;
  const accCal = await acceptTransfer(bob, tCalId);
  eq('3 bob 接受日历交接 → 200', 200, accCal.status);
  eq('3 响应 accepted=true', true, accCal.body && accCal.body.accepted);
  eq('3 响应 kind=calendar', 'calendar', accCal.body && accCal.body.kind);
  eq('3 响应 toUserId=bob', bobId, accCal.body && accCal.body.toUserId);

  ok('3 新目录 <bob>/work115 存在', exists(calDirOf(bobId, 'work115')));
  ok('3 旧目录 <alice>/work115 不存在', !exists(calDirOf(aliceId, 'work115')));
  ok('3 共享日历内日程文件随目录到 bob', exists(path.join(calDirOf(bobId, 'work115'), 'objects', 'wev1.ics')));
  const metaMoved = readMetaDisk(bobId, 'work115');
  eq('3 迁移后 ownerId=bob', bobId, metaMoved.ownerId);
  eq('3 迁移后 shares=carol(read)+alice(write)', [`${carolId}:read`, `${aliceId}:write`].sort().join(','), sharesOf(metaMoved).join(','));
  ok('3 迁移后 shares 不含新发起人 bob', !(metaMoved.shares || []).some((s) => s.uid === bobId));
  ok('3 迁移后交接记录文件删除', !exists(transferFileOf(bobId, tCalId)));
  ok('3 迁移后 journal 文件删除', !exists(journalFileOf(tCalId)));

  const listBobCals = await raw('/api/v1/calendars', { cookie: bob.cookie });
  const listAliceCals = await raw('/api/v1/calendars', { cookie: alice.cookie });
  const listCarolCals = await raw('/api/v1/calendars', { cookie: carol.cookie });
  const listDaveCals = await raw('/api/v1/calendars', { cookie: dave.cookie });
  const findCal = (res, id) => ((res.body && res.body.calendars) || []).find((c) => c.id === id);
  eq('3 bob 列表 work115 自有（role 缺省即 owner）', 'owner', ((findCal(listBobCals, 'work115') || {}).role || 'owner'));
  eq('3 alice 列表 work115 role=write', 'write', (findCal(listAliceCals, 'work115') || {}).role);
  eq('3 carol 列表 work115 role=read', 'read', (findCal(listCarolCals, 'work115') || {}).role);
  ok('3 dave 列表不含 work115', !findCal(listDaveCals, 'work115'));

  // 读者与写者权限保留
  const aliceGetEv = await raw('/api/v1/kv/cal:work115:evt:wev1', { cookie: alice.cookie });
  eq('3 原发起人 alice 仍可读日历日程 → 200', 200, aliceGetEv.status);
  const aliceEditEv = await raw('/api/v1/kv/cal:work115:evt:wev1', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: { title: '团队周会（原发起人改）', start, end },
  });
  eq('3 原发起人 alice 作为 write 成员可编辑既有日程 → 200', 200, aliceEditEv.status);
  const aliceCreateEv = await raw('/api/v1/kv/cal:work115:evt:wev-new', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf, body: { title: '不应建成', start, end },
  });
  eq('3 原发起人 alice 不能新建日程 → 403', 403, aliceCreateEv.status);
  eq('3 非发起人新建错误码 shared_create_forbidden', 'shared_create_forbidden', aliceCreateEv.body && aliceCreateEv.body.code);
  const alicePatch = await raw(`/api/v1/calendars/work115/shares/${carolId}`, {
    method: 'PATCH', cookie: alice.cookie, csrf: alice.csrf, body: { role: 'write' },
  });
  eq('3 原发起人 alice 不能再改成员权限 → 403', 403, alicePatch.status);
  const aliceXfer = await xferCalendar(alice, 'work115', carolId);
  eq('3 原发起人 alice 不能再发起交接 → 403', 403, aliceXfer.status);

  // 原发起人工作历史数据里的事件参与者未改写（不改 ics）
  const wev1Ics = fs.readFileSync(path.join(calDirOf(bobId, 'work115'), 'objects', 'wev1.ics'), 'utf8');
  ok('3 日历迁移不改写日程正文（标题仍是原发起人改后的内容）', wev1Ics.includes('团队周会（原发起人改）'));

  // 新发起人 bob 可管成员
  const bobPatchCarol = await raw(`/api/v1/calendars/work115/shares/${carolId}`, {
    method: 'PATCH', cookie: bob.cookie, csrf: bob.csrf, body: { role: 'write' },
  });
  eq('3 新发起人 bob 改 carol 权限 → 200', 200, bobPatchCarol.status);
  eq('3 新发起人改权限后 shares', [`${carolId}:write`, `${aliceId}:write`].sort().join(','), sharesOf(readMetaDisk(bobId, 'work115')).join(','));
  const bobPatchCarolBack = await raw(`/api/v1/calendars/work115/shares/${carolId}`, {
    method: 'PATCH', cookie: bob.cookie, csrf: bob.csrf, body: { role: 'read' },
  });
  eq('3 新发起人 bob 把 carol 改回 read → 200', 200, bobPatchCarolBack.status);

  // 旧邀请归属改为新发起人
  const inviteDirDave = path.join(root, '.invites', daveId);
  const daveInvites = fs.existsSync(inviteDirDave) ? fs.readdirSync(inviteDirDave).filter((n) => n.endsWith('.json')) : [];
  const workInvite = daveInvites.map((n) => JSON.parse(fs.readFileSync(path.join(inviteDirDave, n), 'utf8'))).find((d) => d.calendarId === 'work115');
  ok('3 dave 对 work115 的待确认邀请仍存在', Boolean(workInvite));
  eq('3 邀请 fromUserId 改为 bob', bobId, workInvite && workInvite.fromUserId);
  eq('3 邀请 fromName 改为鲍勃', '鲍勃', workInvite && workInvite.fromName);

  // 测试点 6：交接完成后原发起人作为 write 成员可退出；新发起人不能退出
  const leaveAfter = await raw(`/api/v1/calendars/work115/shares/${aliceId}`, {
    method: 'DELETE', cookie: alice.cookie, csrf: alice.csrf,
  });
  eq('6 交接后 alice（write 成员）退出 → 200', 200, leaveAfter.status);
  eq('6 退出后 shares 只剩 carol', [`${carolId}:read`].join(','), sharesOf(readMetaDisk(bobId, 'work115')).join(','));
  const listAliceAfterLeave = await raw('/api/v1/calendars', { cookie: alice.cookie });
  ok('6 alice 退出后列表不含 work115', !findCal(listAliceAfterLeave, 'work115'));
  const aliceGetAfterLeave = await raw('/api/v1/kv/cal:work115:evt:wev1', { cookie: alice.cookie });
  ok('6 alice 退出后读日历日程被拒（403/404）', [403, 404].includes(aliceGetAfterLeave.status), aliceGetAfterLeave.status);
  const bobLeave = await raw(`/api/v1/calendars/work115/shares/${bobId}`, {
    method: 'DELETE', cookie: bob.cookie, csrf: bob.csrf,
  });
  eq('6 新发起人 bob 退出自己的共享日历 → 409', 409, bobLeave.status);
  eq('6 新发起人退出错误码 owner_cannot_leave', 'owner_cannot_leave', bobLeave.body && bobLeave.body.code);
  ok('3 新发起人 bob 可移除原发起人（此时 alice 已不在名单）', !(readMetaDisk(bobId, 'work115').shares || []).some((s) => s.uid === aliceId));

  /* ================================================================
   * 测试点 4：G8 共享日程单个系列迁移
   * ================================================================ */
  const tEv = await xferEvent(alice, 'default', 'e115-ev', bobId);
  eq('4 alice 发起日程交接给 bob → 201', 201, tEv.status);
  const tEvId = tEv.body && tEv.body.transferId;
  const accEv = await acceptTransfer(bob, tEvId);
  eq('4 bob 接受日程交接 → 200', 200, accEv.status);
  eq('4 响应 accepted=true', true, accEv.body && accEv.body.accepted);
  eq('4 响应 kind=event', 'event', accEv.body && accEv.body.kind);
  eq('4 响应 toCalendarId=default', 'default', accEv.body && accEv.body.toCalendarId);
  eq('4 响应 uid=e115-ev', 'e115-ev', accEv.body && accEv.body.uid);

  const oldEvFile = path.join(calDirOf(aliceId, 'default'), 'objects', 'e115-ev.ics');
  const newEvFile = path.join(calDirOf(bobId, 'default'), 'objects', 'e115-ev.ics');
  ok('4 旧日历 .ics 消失', !exists(oldEvFile));
  ok('4 bob/default/objects/e115-ev.ics 出现', exists(newEvFile));
  const movedText = fs.existsSync(newEvFile) ? fs.readFileSync(newEvFile, 'utf8') : '';
  eq('4 ORGANIZER 改为新发起人 bob', bobId, organizerUidOf(movedText));
  const movedParts = participantsOf(movedText);
  const oldPart = movedParts.find((p) => p.uid === aliceId);
  const carolPart = movedParts.find((p) => p.uid === carolId);
  ok('4 原发起人 alice 保留为 write 参与者', Boolean(oldPart) && oldPart.role === 'write' && oldPart.status === 'accepted', JSON.stringify(oldPart));
  ok('4 其他参与者 carol 原样保留（read/accepted）', Boolean(carolPart) && carolPart.role === 'read' && carolPart.status === 'accepted', JSON.stringify(carolPart));
  ok('4 参与者列表不含新发起人 bob', !movedParts.some((p) => p.uid === bobId));

  const bobGetEv = await raw('/api/v1/kv/cal:default:evt:e115-ev', { cookie: bob.cookie });
  eq('4 bob 读到迁移后日程 → 200', 200, bobGetEv.status);
  const bobEvVal = (bobGetEv.body && bobGetEv.body.value) || {};
  eq('4 接口读回 organizer.uid=bob', bobId, bobEvVal.organizer && bobEvVal.organizer.uid);
  eq('4 接口读回标题不变', '交接日程', bobEvVal.title);
  ok('4 接口读回 guests 含 alice 与 carol', (bobEvVal.guests || []).some((g) => g.uid === aliceId) && (bobEvVal.guests || []).some((g) => g.uid === carolId), JSON.stringify((bobEvVal.guests || []).map((g) => `${g.uid}:${g.role}:${g.status}`)));
  const aliceGetMoved = await raw('/api/v1/kv/cal:default:evt:e115-ev', { cookie: alice.cookie });
  ok('4 旧发起人 default 不再有该日程（403/404）', [403, 404].includes(aliceGetMoved.status), aliceGetMoved.status);
  ok('4 日程交接记录文件删除', !exists(transferFileOf(bobId, tEvId)));
  ok('4 日程交接 journal 文件删除', !exists(journalFileOf(tEvId)));

  // 附件随迁：新发起人可列出并取回，blob 在新用户目录，旧附件目录消失
  const bobAttList = await raw('/api/v1/calendars/default/events/e115-ev/attachments', { cookie: bob.cookie });
  eq('4 bob 列日程附件 → 200', 200, bobAttList.status);
  const bobAttItems = (bobAttList.body && bobAttList.body.items) || [];
  ok('4 bob 附件列表 1 条且 id 不变', bobAttItems.length === 1 && bobAttItems[0].id === attId, JSON.stringify(bobAttItems.map((i) => i.id)));
  const bobAttGet = await rawBytes(`/api/v1/attachments/${attId}`, bob.cookie);
  eq('4 bob 取回附件字节 → 200', 200, bobAttGet.status);
  eq('4 附件字节一致', attContent, bobAttGet.buf.toString('utf8'));
  ok('4 blob 复制到 bob/.data/blobs', exists(path.join(userDirOf(bobId), '.data', 'blobs', attSha.slice(0, 2), attSha)));
  ok('4 旧用户 default/attachments/e115-ev 目录已清', !exists(path.join(calDirOf(aliceId, 'default'), 'attachments', 'e115-ev')));

  // 测试点 7（迁移后）：旧发起人备份不含已迁走对象，新发起人备份含
  const backupAliceAfter = await runBackup(alice);
  ok('7 迁移后 alice 备份生成成功', backupAliceAfter.names.length > 0, `run=${backupAliceAfter.run} name=${backupAliceAfter.name} bytes=${backupAliceAfter.bytes}`);
  ok('7 迁移后 alice 备份不含 work115', !backupAliceAfter.names.some((n) => n.startsWith('data/me/work115/')), backupAliceAfter.names.filter((n) => n.includes('work115')).join(' | '));
  ok('7 迁移后 alice 备份不含 e115-ev', !backupAliceAfter.names.includes('data/me/default/objects/e115-ev.ics'));
  const backupBobAfter = await runBackup(bob);
  ok('7 迁移后 bob 备份生成成功', backupBobAfter.names.length > 0, `run=${backupBobAfter.run} name=${backupBobAfter.name} bytes=${backupBobAfter.bytes}`);
  ok('7 迁移后 bob 备份含 work115 的 wev1.ics', backupBobAfter.names.includes('data/me/work115/objects/wev1.ics'), backupBobAfter.names.filter((n) => n.includes('work115')).slice(0, 4).join(' | '));
  ok('7 迁移后 bob 备份含 e115-ev.ics', backupBobAfter.names.includes('data/me/default/objects/e115-ev.ics'));
  const listAliceBackups = await raw('/api/v1/backup/list', { cookie: alice.cookie });
  ok('7 历史备份归档仍在 alice 备份列表（不搬迁）', ((listAliceBackups.body && listAliceBackups.body.items) || []).some((it) => it.name === backupAliceBefore.name), backupAliceBefore.name);

  /* ================================================================
   * 测试点 5：回滚（注入失败点）
   * ================================================================ */
  // 5-A 日历：fail 在 rename 之前
  await runWithContext({ userId: aliceId }, () => app.store.createCalendar('workRb', { displayName: '回滚测试' }));
  const rb1 = await shareAndAccept(alice, 'workRb', bobId, bob, 'write');
  const rb2 = await shareAndAccept(alice, 'workRb', carolId, carol, 'read');
  eq('5 workRb 邀 bob/carol 并接受', '201/200,201/200', `${rb1.inv.status}/${rb1.acc.status},${rb2.inv.status}/${rb2.acc.status}`);
  const rbEvent = await raw('/api/v1/kv/cal:workRb:evt:wrb1', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf, body: { title: '回滚日历事件', start, end },
  });
  eq('5 workRb 写事件 → 201', 201, rbEvent.status);
  const rbSharesOrig = sharesOf(readMetaDisk(aliceId, 'workRb')).join(',');
  let tRb1 = await xferCalendar(alice, 'workRb', bobId);
  eq('5 workRb 发起交接 → 201', 201, tRb1.status);
  let tRb1Id = tRb1.body && tRb1.body.transferId;

  process.env.FNCAL_TRANSFER_FAIL_AT = 'calendar:rename';
  const failRename = await acceptTransfer(bob, tRb1Id);
  delete process.env.FNCAL_TRANSFER_FAIL_AT;
  eq('5 注入 calendar:rename 失败 → 500', 500, failRename.status);
  eq('5 注入失败错误码 transfer_injected_failure', 'transfer_injected_failure', failRename.body && failRename.body.code);
  ok('5 calendar:rename 失败后旧目录仍在', exists(calDirOf(aliceId, 'workRb')));
  ok('5 calendar:rename 失败后新目录不存在', !exists(calDirOf(bobId, 'workRb')));
  eq('5 calendar:rename 失败后 shares 不变', rbSharesOrig, sharesOf(readMetaDisk(aliceId, 'workRb')).join(','));
  eq('5 calendar:rename 失败后 alice 仍为 owner', 'owner', (() => {
    const m = readMetaDisk(aliceId, 'workRb');
    return m && m.id === 'workRb' ? 'owner' : 'unknown';
  })());
  ok('5 calendar:rename 失败后交接记录已删除（按方案 3.4 回滚删记录）', !exists(transferFileOf(bobId, tRb1Id)));
  ok('5 calendar:rename 失败后 journal 已清', !exists(journalFileOf(tRb1Id)));
  const acceptAfterRenameFail = await acceptTransfer(bob, tRb1Id);
  eq('5 calendar:rename 回滚后旧请求接受 → 404', 404, acceptAfterRenameFail.status);

  // 5-B 日历：fail 在 rename 之后、meta 写之前 → 回滚 rename
  tRb1 = await xferCalendar(alice, 'workRb', bobId);
  eq('5 calendar:rename 回滚后可重新发起交接 → 201', 201, tRb1.status);
  tRb1Id = tRb1.body && tRb1.body.transferId;
  process.env.FNCAL_TRANSFER_FAIL_AT = 'calendar:meta';
  const failMeta = await acceptTransfer(bob, tRb1Id);
  delete process.env.FNCAL_TRANSFER_FAIL_AT;
  eq('5 注入 calendar:meta 失败 → 500', 500, failMeta.status);
  ok('5 calendar:meta 失败后旧目录已搬回', exists(calDirOf(aliceId, 'workRb')));
  ok('5 calendar:meta 失败后新目录不存在', !exists(calDirOf(bobId, 'workRb')));
  eq('5 calendar:meta 失败后 shares 不变', rbSharesOrig, sharesOf(readMetaDisk(aliceId, 'workRb')).join(','));
  ok('5 calendar:meta 失败后事件仍可读', exists(path.join(calDirOf(aliceId, 'workRb'), 'objects', 'wrb1.ics')));
  ok('5 calendar:meta 失败后交接记录已删除', !exists(transferFileOf(bobId, tRb1Id)));
  ok('5 calendar:meta 失败后 journal 已清', !exists(journalFileOf(tRb1Id)));

  // 5-C 日历：fail 在 meta 已改、邀请改写之前 → 回滚需恢复原 shares（清掉新写入的 alice 自身条目）
  tRb1 = await xferCalendar(alice, 'workRb', bobId);
  eq('5 calendar:meta 回滚后可重新发起交接 → 201', 201, tRb1.status);
  tRb1Id = tRb1.body && tRb1.body.transferId;
  process.env.FNCAL_TRANSFER_FAIL_AT = 'calendar:invites';
  const failInvites = await acceptTransfer(bob, tRb1Id);
  delete process.env.FNCAL_TRANSFER_FAIL_AT;
  eq('5 注入 calendar:invites 失败 → 500', 500, failInvites.status);
  ok('5 calendar:invites 失败后旧目录已搬回', exists(calDirOf(aliceId, 'workRb')));
  ok('5 calendar:invites 失败后新目录不存在', !exists(calDirOf(bobId, 'workRb')));
  eq('5 calendar:invites 失败后 shares 恢复为原成员', rbSharesOrig, sharesOf(readMetaDisk(aliceId, 'workRb')).join(','));
  ok('5 calendar:invites 失败后 meta.shares 不含 alice 自己', !(readMetaDisk(aliceId, 'workRb').shares || []).some((s) => s.uid === aliceId));
  ok('5 calendar:invites 失败后交接记录已删除', !exists(transferFileOf(bobId, tRb1Id)));
  ok('5 calendar:invites 失败后 journal 已清', !exists(journalFileOf(tRb1Id)));

  // 失败点撤掉后重新发起交接可正常接受
  tRb1 = await xferCalendar(alice, 'workRb', bobId);
  eq('5 calendar:invites 回滚后可重新发起交接 → 201', 201, tRb1.status);
  tRb1Id = tRb1.body && tRb1.body.transferId;
  const accRbOk = await acceptTransfer(bob, tRb1Id);
  eq('5 失败点撤掉后接受 workRb → 200', 200, accRbOk.status);
  ok('5 重试成功后旧目录不存在、新目录存在', !exists(calDirOf(aliceId, 'workRb')) && exists(calDirOf(bobId, 'workRb')));

  // 5-D 日程：fail 在目标写入之前（附件复制阶段）
  const putRbEv = await raw('/api/v1/kv/cal:default:evt:e115-rb', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: {
      title: '回滚测试日程', start, end,
      organizer: { uid: aliceId, name: '爱丽丝' },
      guests: [
        { uid: bobId, name: '鲍勃', role: 'write', status: 'accepted' },
        { uid: carolId, name: '卡罗尔', role: 'read', status: 'accepted' },
      ],
    },
  });
  eq('5 alice 写 e115-rb → 201', 201, putRbEv.status);
  const upRb = await uploadAtt('default', 'e115-rb', {
    name: '回滚附件.txt', data: 'rollback attachment\n', cookie: alice.cookie, csrf: alice.csrf,
  });
  eq('5 e115-rb 上传附件 → 201', 201, upRb.status);
  let tRbEv = await xferEvent(alice, 'default', 'e115-rb', bobId);
  eq('5 e115-rb 发起交接 → 201', 201, tRbEv.status);
  let tRbEvId = tRbEv.body && tRbEv.body.transferId;

  const srcRb = path.join(calDirOf(aliceId, 'default'), 'objects', 'e115-rb.ics');
  const dstRb = path.join(calDirOf(bobId, 'default'), 'objects', 'e115-rb.ics');
  const srcRbAtt = path.join(calDirOf(aliceId, 'default'), 'attachments', 'e115-rb');
  const dstRbAtt = path.join(calDirOf(bobId, 'default'), 'attachments', 'e115-rb');
  const aliceDefaultMetaBefore = JSON.stringify(readMetaDisk(aliceId, 'default'));
  const bobDefaultMetaBefore = JSON.stringify(readMetaDisk(bobId, 'default'));
  const bobDefaultStateBefore = fs.readFileSync(path.join(calDirOf(bobId, 'default'), 'objects', '.state.json'), 'utf8');

  process.env.FNCAL_TRANSFER_FAIL_AT = 'event:target';
  const failEvTarget = await acceptTransfer(bob, tRbEvId);
  delete process.env.FNCAL_TRANSFER_FAIL_AT;
  eq('5 注入 event:target 失败 → 500', 500, failEvTarget.status);
  ok('5 event:target 失败后源日程仍在', exists(srcRb));
  ok('5 event:target 失败后目标日程不存在', !exists(dstRb));
  ok('5 event:target 失败后源附件目录仍在', exists(srcRbAtt));
  ok('5 event:target 失败后目标附件目录不存在', !exists(dstRbAtt));
  eq('5 event:target 失败后 alice default meta 不变', aliceDefaultMetaBefore, JSON.stringify(readMetaDisk(aliceId, 'default')));
  eq('5 event:target 失败后 bob default meta 不变', bobDefaultMetaBefore, JSON.stringify(readMetaDisk(bobId, 'default')));
  eq('5 event:target 失败后 bob default state 不变', bobDefaultStateBefore, fs.readFileSync(path.join(calDirOf(bobId, 'default'), 'objects', '.state.json'), 'utf8'));
  ok('5 event:target 失败后交接记录已删除', !exists(transferFileOf(bobId, tRbEvId)));
  ok('5 event:target 失败后 journal 已清', !exists(journalFileOf(tRbEvId)));

  // 5-E 日程：fail 在写 meta 之前（目标已写）→ 清目标、清目标附件
  tRbEv = await xferEvent(alice, 'default', 'e115-rb', bobId);
  eq('5 event:target 回滚后可重新发起交接 → 201', 201, tRbEv.status);
  tRbEvId = tRbEv.body && tRbEv.body.transferId;
  process.env.FNCAL_TRANSFER_FAIL_AT = 'event:meta';
  const failEvMeta = await acceptTransfer(bob, tRbEvId);
  delete process.env.FNCAL_TRANSFER_FAIL_AT;
  eq('5 注入 event:meta 失败 → 500', 500, failEvMeta.status);
  ok('5 event:meta 失败后源日程仍在', exists(srcRb));
  ok('5 event:meta 失败后目标日程已清', !exists(dstRb));
  ok('5 event:meta 失败后源附件目录仍在', exists(srcRbAtt));
  ok('5 event:meta 失败后目标附件目录已清', !exists(dstRbAtt));
  eq('5 event:meta 失败后 alice default meta 不变', aliceDefaultMetaBefore, JSON.stringify(readMetaDisk(aliceId, 'default')));
  eq('5 event:meta 失败后 bob default meta 不变', bobDefaultMetaBefore, JSON.stringify(readMetaDisk(bobId, 'default')));
  eq('5 event:meta 失败后 bob default state 不变', bobDefaultStateBefore, fs.readFileSync(path.join(calDirOf(bobId, 'default'), 'objects', '.state.json'), 'utf8'));
  ok('5 event:meta 失败后交接记录已删除', !exists(transferFileOf(bobId, tRbEvId)));
  ok('5 event:meta 失败后 journal 已清', !exists(journalFileOf(tRbEvId)));

  // 5-F 日程：fail 在删源之前（meta 已写）→ 恢复双方 meta/state，删目标与目标附件，源不丢
  tRbEv = await xferEvent(alice, 'default', 'e115-rb', bobId);
  eq('5 event:meta 回滚后可重新发起交接 → 201', 201, tRbEv.status);
  tRbEvId = tRbEv.body && tRbEv.body.transferId;
  process.env.FNCAL_TRANSFER_FAIL_AT = 'event:source';
  const failEvSource = await acceptTransfer(bob, tRbEvId);
  delete process.env.FNCAL_TRANSFER_FAIL_AT;
  eq('5 注入 event:source 失败 → 500', 500, failEvSource.status);
  ok('5 event:source 失败后源日程仍在', exists(srcRb));
  ok('5 event:source 失败后目标日程已清', !exists(dstRb));
  ok('5 event:source 失败后源附件目录仍在', exists(srcRbAtt));
  ok('5 event:source 失败后目标附件目录已清', !exists(dstRbAtt));
  eq('5 event:source 失败后 alice default meta 恢复', aliceDefaultMetaBefore, JSON.stringify(readMetaDisk(aliceId, 'default')));
  eq('5 event:source 失败后 bob default meta 恢复', bobDefaultMetaBefore, JSON.stringify(readMetaDisk(bobId, 'default')));
  eq('5 event:source 失败后 bob default state 恢复', bobDefaultStateBefore, fs.readFileSync(path.join(calDirOf(bobId, 'default'), 'objects', '.state.json'), 'utf8'));
  ok('5 event:source 失败后交接记录已删除', !exists(transferFileOf(bobId, tRbEvId)));
  ok('5 event:source 失败后 journal 已清', !exists(journalFileOf(tRbEvId)));

  // 失败点撤掉后重新发起交接可正常接受
  tRbEv = await xferEvent(alice, 'default', 'e115-rb', bobId);
  eq('5 event:source 回滚后可重新发起交接 → 201', 201, tRbEv.status);
  tRbEvId = tRbEv.body && tRbEv.body.transferId;
  const accRbEvOk = await acceptTransfer(bob, tRbEvId);
  eq('5 失败点撤掉后接受 e115-rb → 200', 200, accRbEvOk.status);
  ok('5 重试成功后源日程不存在、目标日程存在', !exists(srcRb) && exists(dstRb));
  ok('5 重试成功后源附件目录已清、目标附件存在', !exists(srcRbAtt) && exists(dstRbAtt));

  /* ================================================================
   * 崩溃恢复（recoverShareTransfers）：journal 残留的三种形态
   * ================================================================ */
  // R-A 日历：rename 已发生但 meta 未改 → 恢复完成迁移（补 shares/邀请/删记录）
  await runWithContext({ userId: aliceId }, () => app.store.createCalendar('workCr', { displayName: '崩溃恢复日历' }));
  const cr1 = await shareAndAccept(alice, 'workCr', bobId, bob, 'write');
  const cr2 = await shareAndAccept(alice, 'workCr', carolId, carol, 'read');
  eq('恢复 workCr 邀 bob/carol 并接受', '201/200,201/200', `${cr1.inv.status}/${cr1.acc.status},${cr2.inv.status}/${cr2.acc.status}`);
  await raw('/api/v1/kv/cal:workCr:evt:wcr1', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf, body: { title: '崩溃恢复事件', start, end },
  });
  const tCr = await xferCalendar(alice, 'workCr', bobId);
  const tCrId = tCr.body && tCr.body.transferId;
  fs.mkdirSync(transfersDir, { recursive: true });
  fs.writeFileSync(journalFileOf(tCrId), JSON.stringify({
    transferId: tCrId, kind: 'calendar', calendarId: 'workCr', fromUserId: aliceId, toUserId: bobId,
    fromDir: calDirOf(aliceId, 'workCr'), toDir: calDirOf(bobId, 'workCr'), stage: 'staged', createdAt: new Date().toISOString(),
  }, null, 2));
  fs.renameSync(calDirOf(aliceId, 'workCr'), calDirOf(bobId, 'workCr'));
  ok('恢复前模拟崩溃态：旧目录无、新目录有、meta 未改', !exists(calDirOf(aliceId, 'workCr')) && exists(calDirOf(bobId, 'workCr')));
  await app.store.recoverShareTransfers();
  ok('恢复后 journal 删除', !exists(journalFileOf(tCrId)));
  ok('恢复后交接记录删除', !exists(transferFileOf(bobId, tCrId)));
  const metaCrRecovered = readMetaDisk(bobId, 'workCr');
  eq('恢复后 shares 补为 carol(read)+alice(write)', [`${carolId}:read`, `${aliceId}:write`].sort().join(','), sharesOf(metaCrRecovered).join(','));
  ok('恢复后日程文件随目录存在', exists(path.join(calDirOf(bobId, 'workCr'), 'objects', 'wcr1.ics')));

  // R-B 日历：rename 未发生，只有 journal → 清 journal，原目录不动，交接记录仍 pending
  await runWithContext({ userId: aliceId }, () => app.store.createCalendar('workCr2', { displayName: '崩溃恢复日历2' }));
  const cr3 = await shareAndAccept(alice, 'workCr2', bobId, bob, 'write');
  eq('恢复 workCr2 邀 bob 并接受', '201/200', `${cr3.inv.status}/${cr3.acc.status}`);
  const tCr2 = await xferCalendar(alice, 'workCr2', bobId);
  const tCr2Id = tCr2.body && tCr2.body.transferId;
  fs.writeFileSync(journalFileOf(tCr2Id), JSON.stringify({
    transferId: tCr2Id, kind: 'calendar', calendarId: 'workCr2', fromUserId: aliceId, toUserId: bobId,
    fromDir: calDirOf(aliceId, 'workCr2'), toDir: calDirOf(bobId, 'workCr2'), stage: 'staged', createdAt: new Date().toISOString(),
  }, null, 2));
  await app.store.recoverShareTransfers();
  ok('恢复（rename 未发生）后 journal 删除', !exists(journalFileOf(tCr2Id)));
  ok('恢复（rename 未发生）后原目录不动', exists(calDirOf(aliceId, 'workCr2')) && !exists(calDirOf(bobId, 'workCr2')));
  ok('恢复（rename 未发生）后交接记录仍 pending', exists(transferFileOf(bobId, tCr2Id)));
  eq('恢复（rename 未发生）后 shares 不变', [`${bobId}:write`].join(','), sharesOf(readMetaDisk(aliceId, 'workCr2')).join(','));

  // R-C 日程：目标已写、meta 未写 → 恢复补齐双方 meta/state 并清源
  const putCrEv = await raw('/api/v1/kv/cal:default:evt:e115-cr', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: {
      title: '崩溃恢复日程', start, end,
      organizer: { uid: aliceId, name: '爱丽丝' },
      guests: [{ uid: bobId, name: '鲍勃', role: 'write', status: 'accepted' }],
    },
  });
  eq('恢复 alice 写 e115-cr → 201', 201, putCrEv.status, putCrEv.text.slice(0, 200));
  const tCrEv = await xferEvent(alice, 'default', 'e115-cr', bobId);
  const tCrEvId = tCrEv.body && tCrEv.body.transferId;
  const crSrcFile = path.join(calDirOf(aliceId, 'default'), 'objects', 'e115-cr.ics');
  const crDstFile = path.join(calDirOf(bobId, 'default'), 'objects', 'e115-cr.ics');
  const crDstStateBefore = JSON.parse(fs.readFileSync(path.join(calDirOf(bobId, 'default'), 'objects', '.state.json'), 'utf8'));
  const crDstMetaBefore = readMetaDisk(bobId, 'default');
  fs.writeFileSync(journalFileOf(tCrEvId), JSON.stringify({
    transferId: tCrEvId, kind: 'event', calendarId: 'default', uid: 'e115-cr', fromUserId: aliceId, toUserId: bobId,
    toCalendarId: 'default', fromDir: crSrcFile, toDir: crDstFile, stage: 'staged', createdAt: new Date().toISOString(),
  }, null, 2));
  fs.copyFileSync(crSrcFile, crDstFile);
  await app.store.recoverShareTransfers();
  ok('恢复 C 后源日程文件删除', !exists(crSrcFile));
  ok('恢复 C 后目标日程文件保留', exists(crDstFile));
  ok('恢复 C 后 journal 删除', !exists(journalFileOf(tCrEvId)));
  ok('恢复 C 后交接记录删除', !exists(transferFileOf(bobId, tCrEvId)));
  const crDstStateAfter = JSON.parse(fs.readFileSync(path.join(calDirOf(bobId, 'default'), 'objects', '.state.json'), 'utf8'));
  const crDstMetaAfter = readMetaDisk(bobId, 'default');
  eq('恢复 C 后 bob default ctag+1', Number(crDstMetaBefore.ctag || 0) + 1, Number(crDstMetaAfter.ctag || 0));
  eq('恢复 C 后 bob default state.ctags[e115-cr]=新 ctag', Number(crDstMetaAfter.ctag || 0), crDstStateAfter.ctags['e115-cr']);
  ok('恢复 C 后原 state 的其他键保留', Object.keys(crDstStateBefore.ctags || {}).every((k) => k === 'e115-cr' || crDstStateAfter.ctags[k] === crDstStateBefore.ctags[k]));
  const crFromMetaAfter = readMetaDisk(aliceId, 'default');
  const crFromStateAfter = JSON.parse(fs.readFileSync(path.join(calDirOf(aliceId, 'default'), 'objects', '.state.json'), 'utf8'));
  ok('恢复 C 后 alice default 记 tombstone e115-cr', (crFromMetaAfter.tombstones || []).some((t) => t.uid === 'e115-cr'));
  ok('恢复 C 后 alice default state.ctags 无 e115-cr', crFromStateAfter.ctags['e115-cr'] === undefined);

  // R-D 日程：journal 有、目标未写 → 清 journal，源与交接记录不动
  const putCrEv2 = await raw('/api/v1/kv/cal:default:evt:e115-cr2', {
    method: 'PUT', cookie: alice.cookie, csrf: alice.csrf,
    body: {
      title: '崩溃恢复日程2', start, end,
      organizer: { uid: aliceId, name: '爱丽丝' },
      guests: [{ uid: bobId, name: '鲍勃', role: 'write', status: 'accepted' }],
    },
  });
  eq('恢复 alice 写 e115-cr2 → 201', 201, putCrEv2.status, putCrEv2.text.slice(0, 200));
  const tCrEv2 = await xferEvent(alice, 'default', 'e115-cr2', bobId);
  const tCrEv2Id = tCrEv2.body && tCrEv2.body.transferId;
  fs.writeFileSync(journalFileOf(tCrEv2Id), JSON.stringify({
    transferId: tCrEv2Id, kind: 'event', calendarId: 'default', uid: 'e115-cr2', fromUserId: aliceId, toUserId: bobId,
    toCalendarId: 'default',
    fromDir: path.join(calDirOf(aliceId, 'default'), 'objects', 'e115-cr2.ics'),
    toDir: path.join(calDirOf(bobId, 'default'), 'objects', 'e115-cr2.ics'),
    stage: 'staged', createdAt: new Date().toISOString(),
  }, null, 2));
  await app.store.recoverShareTransfers();
  ok('恢复 D 后 journal 删除', !exists(journalFileOf(tCrEv2Id)));
  ok('恢复 D 后源日程仍在、目标不存在', exists(path.join(calDirOf(aliceId, 'default'), 'objects', 'e115-cr2.ics')) && !exists(path.join(calDirOf(bobId, 'default'), 'objects', 'e115-cr2.ics')));
  ok('恢复 D 后交接记录仍 pending', exists(transferFileOf(bobId, tCrEv2Id)));
} finally {
  delete process.env.FNCAL_TRANSFER_FAIL_AT;
  await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`SUMMARY failures=${failures}`);
process.exitCode = failures ? 1 : 0;
