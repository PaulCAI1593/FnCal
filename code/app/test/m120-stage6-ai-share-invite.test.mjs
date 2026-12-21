#!/usr/bin/env node
/**
 * 1.0.19 阶段 6：AI 共享邀请权限与待处理列表。
 *
 * 覆盖：
 *   - list_pending 只读返回 AI 待审批提案、收到的共享邀请、交接请求与计数。
 *   - A 档默认提案：handle_share_requests 不直接执行，生成一次性审批页链接；
 *     用户在页内点同意/拒绝即确认并执行（不做两步确认弹窗），随后写审计与通知。
 *   - A 档直接通过：handle_share_requests 直接生效并写审计与通知。
 *   - B 开关默认关：invite_calendar_share / remove_calendar_member 不注册（tools/list 不含，调用回未知工具）。
 *   - B 开关打开：生成一次性审批页，页内同意执行后生效，拒绝则不生效。
 *
 * 用法（cwd = code）：node app/test/m120-stage6-ai-share-invite.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { testTmp } from './_tmp.mjs';

const TMP = testTmp('tmp-120-ai-share');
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
  if (!pass) failures += 1; else passes += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, value, detail = '') => record(name, true, Boolean(value), Boolean(value), detail);

const app = await createApp(resolveConfig(process.env));
const server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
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
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, text, body: parsed };
}

async function getPage(p) {
  const res = await fetch(`${BASE}${p}`, { redirect: 'manual' });
  return { status: res.status, text: await res.text() };
}

async function postForm(p, fields) {
  const res = await fetch(`${BASE}${p}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: res.status, location: res.headers.get('location') || '', text: await res.text() };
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

async function callTool(token, name, args = {}) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  const result = body && body.result ? body.result : null;
  const toolText = result && result.content && result.content[0] ? result.content[0].text : '';
  let payload = null;
  try { payload = JSON.parse(toolText); } catch { payload = null; }
  if ((payload === null) && result && (result.structuredContent || result.data)) {
    payload = result.structuredContent || result.data;
  }
  if (payload === null && toolText) {
    const m = /审批链接：(https?:\/\/\S+?)(?:（|\s|$)/.exec(toolText);
    if (m) payload = { approvalUrl: m[1] };
  }
  return { status: res.status, body, result, toolText, payload };
}

const admin = await login('admin', 'admin-pass-123');
eq('管理员登录', 200, admin.status);
const adminId = admin.body.uid;

async function mkUser(username, displayName) {
  const mk = await raw('/api/v1/admin/users', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    body: { username, displayName, password: `${username}-pass-12345`, role: 'user' },
  });
  return { id: mk.body && mk.body.user && mk.body.user.id, mk };
}
const aliceInfo = await mkUser('alice120', '爱丽丝');
const bobInfo = await mkUser('bob120', '鲍勃');
ok('建用户 alice120/bob120', aliceInfo.id && bobInfo.id, `${aliceInfo.mk.status}/${bobInfo.mk.status}`);
const aliceId = aliceInfo.id;
const bobId = bobInfo.id;
const alice = await login('alice120', 'alice120-pass-12345');
const bob = await login('bob120', 'bob120-pass-12345');
eq('alice 登录', 200, alice.status);
eq('bob 登录', 200, bob.status);

async function invite(owner, calendarId, toUserId, role) {
  const r = await raw(`/api/v1/calendars/${calendarId}/shares`, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf, body: { toUserId, role },
  });
  return { status: r.status, inviteId: r.body && r.body.invite && r.body.invite.id, body: r.body };
}
async function sharesOf(owner, calendarId) {
  const r = await raw(`/api/v1/calendars/${calendarId}/shares`, { cookie: owner.cookie });
  return r.body || {};
}
async function notificationsOf(user) {
  const r = await raw('/api/v1/notifications', { cookie: user.cookie });
  return (r.body && r.body.notifications) || [];
}
async function mintCredential(body) {
  const r = await raw('/api/v1/ai/credentials', { method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body });
  if (r.status !== 201) throw new Error(`创建凭据失败 status=${r.status} ${r.text}`);
  return r.body;
}
const csrfOf = (html) => (/name="csrf" value="([0-9a-f]{32})"/.exec(html) || [])[1] || '';
const pathOfUrl = (url) => {
  const u = new URL(String(url || 'https://x.invalid/'));
  return u.pathname;
};
function collectFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else out.push(full);
  }
  return out;
}
function auditHas(fragment) {
  try {
    return collectFiles(TMP).some((file) => {
      try { return fs.readFileSync(file, 'utf8').includes(fragment); } catch { return false; }
    });
  } catch { return false; }
}

try {
  const enabled = await raw('/api/v1/ai/settings', {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf, body: { enabled: true },
  });
  eq('管理员开启 AI（MCP）→ 200', 200, enabled.status);

  /* ----------------------------- 准备共享数据 ----------------------------- */
  ok('alice 建日历 cal120', await runWithContext({ userId: aliceId }, () => app.store.createCalendar('cal120', { displayName: '共享日历120' })));
  ok('alice 建日历 cal120b', await runWithContext({ userId: aliceId }, () => app.store.createCalendar('cal120b', { displayName: '交接日历120' })));
  ok('admin 建日历 adm120', await runWithContext({ userId: adminId }, () => app.store.createCalendar('adm120', { displayName: '管理员日历120' })));

  const invAdmin = await invite(alice, 'cal120', adminId, 'read');
  eq('alice 向 admin 发出 cal120 邀请 → 201', 201, invAdmin.status);
  ok('邀请 id 非空', Boolean(invAdmin.inviteId), String(invAdmin.inviteId));

  const invBob = await invite(alice, 'cal120b', bobId, 'write');
  eq('alice 向 bob 发出 cal120b 邀请 → 201', 201, invBob.status);
  const accBob = await raw(`/api/v1/shares/invites/${invBob.inviteId}/accept`, {
    method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: {},
  });
  eq('bob 接受 cal120b 邀请 → 200', 200, accBob.status);
  const invAdminB = await invite(alice, 'cal120b', adminId, 'read');
  eq('alice 向 admin 发出 cal120b 邀请 → 201', 201, invAdminB.status);
  const sharesB1 = await sharesOf(alice, 'cal120b');
  const pendingAdminB = ((sharesB1.pending || [])).find((item) => item.toUserId === adminId);
  ok('cal120b 列表中可见给 admin 的待接受邀请', Boolean(pendingAdminB && pendingAdminB.inviteId), JSON.stringify(sharesB1.pending));
  const accAdminB = await raw(`/api/v1/shares/invites/${(pendingAdminB && pendingAdminB.inviteId) || invAdminB.inviteId}/accept`, {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf, body: {},
  });
  eq('admin 接受 cal120b 邀请 → 200', 200, accAdminB.status);
  const trRes = await raw('/api/v1/calendars/cal120b/share-transfer', {
    method: 'POST', cookie: alice.cookie, csrf: alice.csrf, body: { toUid: adminId },
  });
  eq('alice 向 admin 发起 cal120b 交接 → 201', 201, trRes.status);
  const transferId = trRes.body && trRes.body.transferId;
  ok('交接 id 非空', Boolean(transferId), String(transferId));

  const baseCred = {
    grants: { default: 'write', adm120: 'write' },
    writeMode: 'direct',
    timeWindow: { pastDays: null, futureDays: null },
  };
  const credDefault = await mintCredential({ label: '默认档', ...baseCred });
  const tokenDefault = credDefault.token;
  ok('默认档凭据 shareInviteMode=proposal', credDefault.credential.shareInviteMode === 'proposal', JSON.stringify(credDefault.credential.shareInviteMode));
  eq('默认档凭据 shareInviteOutbound=false', false, credDefault.credential.shareInviteOutbound);
  const credDirect = await mintCredential({ label: '直接档', ...baseCred, shareInviteMode: 'direct' });
  const tokenDirect = credDirect.token;
  ok('直接档凭据 shareInviteMode=direct', credDirect.credential.shareInviteMode === 'direct');
  const credOutbound = await mintCredential({ label: '主动共享档', ...baseCred, shareInviteOutbound: true });
  const tokenOutbound = credOutbound.token;
  eq('主动共享档凭据 shareInviteOutbound=true', true, credOutbound.credential.shareInviteOutbound);

  /* ------------------------------- 待处理列表 ------------------------------- */
  const listed = await callTool(tokenDefault, 'list_pending', {});
  ok('list_pending 返回结构化结果', Boolean(listed.payload), listed.toolText.slice(0, 200));
  const counts = (listed.payload && listed.payload.counts) || {};
  ok('list_pending 含 proposals 数组', Array.isArray(listed.payload && listed.payload.proposals));
  ok('list_pending 含 cal120 共享邀请', ((listed.payload && listed.payload.shareInvites) || []).some((it) => it.id === invAdmin.inviteId && it.calendarId === 'cal120'),
    JSON.stringify(listed.payload && listed.payload.shareInvites));
  ok('list_pending 含 cal120b 交接请求', ((listed.payload && listed.payload.shareTransfers) || []).some((it) => it.id === transferId && it.calendarId === 'cal120b'),
    JSON.stringify(listed.payload && listed.payload.shareTransfers));
  eq('counts.shareInvites 与列表长度一致', ((listed.payload && listed.payload.shareInvites) || []).length, counts.shareInvites);
  eq('counts.shareTransfers 与列表长度一致', ((listed.payload && listed.payload.shareTransfers) || []).length, counts.shareTransfers);

  /* ---------------------- A 默认提案：生成页，页内确认后执行 ---------------------- */
  const prop = await callTool(tokenDefault, 'handle_share_requests', {
    action: 'accept', items: [{ type: 'invite', id: invAdmin.inviteId }],
  });
  ok('提案档返回 approval_requires_ui', prop.payload && prop.payload.code === 'approval_requires_ui', prop.toolText.slice(0, 200));
  eq('提案档 reason=share_proposal', 'share_proposal', prop.payload && prop.payload.reason);
  ok('提案档返回 approvalUrl', Boolean(prop.payload && prop.payload.approvalUrl), JSON.stringify(prop.payload && prop.payload.approvalUrl));
  const beforePending = await raw('/api/v1/shares/invites', { cookie: admin.cookie });
  ok('提案档不提前执行：admin 仍有 cal120 待接受邀请', ((beforePending.body && beforePending.body.invites) || []).some((it) => it.id === invAdmin.inviteId));

  const sharePath = pathOfUrl(prop.payload && prop.payload.approvalUrl);
  const sharePage = await getPage(sharePath);
  eq('共享审批页 GET → 200', 200, sharePage.status);
  ok('共享审批页含条目单步决定表单', sharePage.text.includes(`name="id" value="${invAdmin.inviteId}"`) && sharePage.text.includes('name="decision"'));
  ok('共享审批页不做两步确认（无确认框）', !sharePage.text.includes('id="shareConfirm"') && !sharePage.text.includes('data-share-confirm'));
  ok('共享审批页含共享邀请标题', sharePage.text.includes('共享邀请与交接'));
  const csrf1 = csrfOf(sharePage.text);
  const itemInputId = (/name="id" value="([^"]+)"/.exec(sharePage.text) || [])[1] || '';
  ok('共享审批页条目 id 与邀请一致', itemInputId === invAdmin.inviteId, `${itemInputId} vs ${invAdmin.inviteId}`);
  const decided = await postForm(`${sharePath}/decision`, { csrf: csrf1, id: invAdmin.inviteId, decision: 'approve' });
  eq('共享审批页同意后 POST → 200', 200, decided.status);
  const afterShares = await sharesOf(alice, 'cal120');
  const members = (afterShares.shares || afterShares.members || []);
  ok('页内同意后 admin 成为 cal120 成员', members.some((it) => it.uid === adminId || it.userId === adminId), JSON.stringify(afterShares));
  const aliceNotes1 = await notificationsOf(alice);
  ok('alice 收到 invite_accepted 通知', aliceNotes1.some((n) => n.type === 'invite_accepted' && n.calendarId === 'cal120'));
  ok('审计含共享决定（share-decision）', auditHas('share-decision'));

  /* -------------------- A 直接通过：交接拒绝直接生效并写通知 -------------------- */
  const direct = await callTool(tokenDirect, 'handle_share_requests', {
    action: 'reject', items: [{ type: 'transfer', id: transferId }],
  });
  ok('直接档直接生效：mode=direct', direct.payload && direct.payload.mode === 'direct', direct.toolText.slice(0, 200));
  eq('直接档拒绝成功 1 条', 1, direct.payload && direct.payload.ok);
  eq('直接档失败 0 条', 0, direct.payload && direct.payload.failed);
  const aliceNotes2 = await notificationsOf(alice);
  ok('alice 收到 transfer_declined 通知', aliceNotes2.some((n) => n.type === 'transfer_declined' && n.transferId === transferId));
  const listedAfter = await callTool(tokenDefault, 'list_pending', {});
  ok('交接处理后退出的 list_pending 不再含该交接', !((listedAfter.payload && listedAfter.payload.shareTransfers) || []).some((it) => it.id === transferId),
    JSON.stringify(listedAfter.payload && listedAfter.payload.shareTransfers));

  /* ------------------ B 默认关：主动邀请/移除不注册（按凭据权限注册） ------------------ */
  const invDisabled = await callTool(tokenDefault, 'invite_calendar_share', { calendarId: 'adm120', toUserId: bobId, role: 'read' });
  ok('B 关闭时 invite_calendar_share 调用被拒', invDisabled.result === null || invDisabled.result.isError === true, invDisabled.toolText.slice(0, 120));
  ok('拒绝原因为未知工具（未注册）', Boolean(invDisabled.body && invDisabled.body.error) && /未知工具|unknown tool/i.test(JSON.stringify(invDisabled.body.error)),
    JSON.stringify(invDisabled.body && invDisabled.body.error).slice(0, 160));
  const rmDisabled = await callTool(tokenDefault, 'remove_calendar_member', { calendarId: 'adm120', uid: bobId });
  ok('B 关闭时 remove_calendar_member 调用被拒', rmDisabled.result === null || rmDisabled.result.isError === true, rmDisabled.toolText.slice(0, 120));

  /* ------------------ B 打开：生成一次性审批页，同意后生效，拒绝不生效 ------------------ */
  const outInv = await callTool(tokenOutbound, 'invite_calendar_share', { calendarId: 'adm120', toUserId: bobId, role: 'read' });
  ok('B 开启时生成审批链接（reason=share_outbound）', outInv.payload && outInv.payload.code === 'approval_requires_ui' && outInv.payload.reason === 'share_outbound',
    outInv.toolText.slice(0, 200));
  const outPath = pathOfUrl(outInv.payload && outInv.payload.approvalUrl);
  const outPage = await getPage(outPath);
  eq('主动共享审批页 GET → 200', 200, outPage.status);
  ok('主动共享审批页含“共享操作确认”且不做两步确认', outPage.text.includes('共享操作确认') && !outPage.text.includes('data-share-confirm') && !outPage.text.includes('id="shareConfirm"'));
  ok('主动共享审批页按钮为“同意执行”', outPage.text.includes('同意执行'));
  const outCsrf = csrfOf(outPage.text);
  const outId = (/name="id" value="([^"]+)"/.exec(outPage.text) || [])[1] || '';
  ok('主动共享审批页含条目 id', Boolean(outId), outId);
  const bobBefore = await raw('/api/v1/shares/invites', { cookie: bob.cookie });
  ok('B 审批页打开后 bob 尚无 adm120 邀请', !((bobBefore.body && bobBefore.body.invites) || []).some((it) => it.calendarId === 'adm120'));
  const outApproved = await postForm(`${outPath}/decision`, { csrf: outCsrf, id: outId, decision: 'approve' });
  eq('主动共享审批页同意执行 → 200', 200, outApproved.status);
  const bobAfter = await raw('/api/v1/shares/invites', { cookie: bob.cookie });
  const bobInvite = ((bobAfter.body && bobAfter.body.invites) || []).find((it) => it.calendarId === 'adm120' && it.fromUserId === adminId);
  ok('同意执行后 bob 收到 adm120 邀请', Boolean(bobInvite), JSON.stringify(bobAfter.body));

  // 拒绝分支：对 alice 发起邀请，审批页拒绝后不产生邀请。
  const outInv2 = await callTool(tokenOutbound, 'invite_calendar_share', { calendarId: 'adm120', toUserId: aliceId, role: 'read' });
  const outPath2 = pathOfUrl(outInv2.payload && outInv2.payload.approvalUrl);
  const outPage2 = await getPage(outPath2);
  const outId2 = (/name="id" value="([^"]+)"/.exec(outPage2.text) || [])[1] || '';
  const outRejected = await postForm(`${outPath2}/decision`, { csrf: csrfOf(outPage2.text), id: outId2, decision: 'reject' });
  eq('主动共享审批页拒绝 → 200', 200, outRejected.status);
  const aliceInvitesAfter = await raw('/api/v1/shares/invites', { cookie: alice.cookie });
  ok('拒绝后 alice 未收到 adm120 邀请', !((aliceInvitesAfter.body && aliceInvitesAfter.body.invites) || []).some((it) => it.calendarId === 'adm120'));

  // bob 接受 adm120 邀请，再由 B 移除成员。
  eq('bob 接受 adm120 邀请 → 200', 200, (await raw(`/api/v1/shares/invites/${bobInvite.id}/accept`, {
    method: 'POST', cookie: bob.cookie, csrf: bob.csrf, body: {},
  })).status);
  const rmAsk = await callTool(tokenOutbound, 'remove_calendar_member', { calendarId: 'adm120', uid: bobId });
  ok('B 开启时移除成员生成审批链接', rmAsk.payload && rmAsk.payload.code === 'approval_requires_ui' && rmAsk.payload.reason === 'share_outbound',
    rmAsk.toolText.slice(0, 200));
  const rmPath = pathOfUrl(rmAsk.payload && rmAsk.payload.approvalUrl);
  const rmPage = await getPage(rmPath);
  const rmId = (/name="id" value="([^"]+)"/.exec(rmPage.text) || [])[1] || '';
  ok('移除成员审批页为“同意执行”', rmPage.text.includes('同意执行'));
  const rmDone = await postForm(`${rmPath}/decision`, { csrf: csrfOf(rmPage.text), id: rmId, decision: 'approve' });
  eq('移除成员审批页同意执行 → 200', 200, rmDone.status);
  const admShares = await sharesOf(admin, 'adm120');
  const admMembers = (admShares.shares || admShares.members || []);
  ok('同意移除后 bob 不再在 adm120 成员中', !admMembers.some((it) => it.uid === bobId || it.userId === bobId), JSON.stringify(admShares));
  const bobNotes = await notificationsOf(bob);
  ok('bob 收到 share_removed 通知', bobNotes.some((n) => n.type === 'share_removed' && n.calendarId === 'adm120'));

  /* ------------------------------- 批量同意 ------------------------------- */
  ok('alice 建日历 cal120d', await runWithContext({ userId: aliceId }, () => app.store.createCalendar('cal120d', { displayName: '批量日历D' })));
  ok('alice 建日历 cal120e', await runWithContext({ userId: aliceId }, () => app.store.createCalendar('cal120e', { displayName: '批量日历E' })));
  const invD = await invite(alice, 'cal120d', adminId, 'read');
  const invE = await invite(alice, 'cal120e', adminId, 'read');
  eq('alice 再发 2 条邀请 → 201', '201/201', `${invD.status}/${invE.status}`);
  const batchAsk = await callTool(tokenDefault, 'handle_share_requests', {
    action: 'accept', items: [{ type: 'invite', id: invD.inviteId }, { type: 'invite', id: invE.inviteId }],
  });
  ok('批量提案返回审批页链接', batchAsk.payload && batchAsk.payload.code === 'approval_requires_ui', batchAsk.toolText.slice(0, 200));
  const batchPath = pathOfUrl(batchAsk.payload && batchAsk.payload.approvalUrl);
  const batchPage = await getPage(batchPath);
  ok('批量审批页含 /batch 表单且不做两步确认', batchPage.text.includes('/batch') && !batchPage.text.includes('data-share-confirm') && !batchPage.text.includes('id="shareConfirm"'));
  const batchDone = await postForm(`${batchPath}/batch`, { csrf: csrfOf(batchPage.text), decision: 'approve' });
  eq('批量同意 POST → 200', 200, batchDone.status);
  const sharesD = await sharesOf(alice, 'cal120d');
  const sharesE = await sharesOf(alice, 'cal120e');
  const dMembers = (sharesD.shares || sharesD.members || []);
  const eMembers = (sharesE.shares || sharesE.members || []);
  ok('批量同意后 admin 成为 cal120d 成员', dMembers.some((it) => it.uid === adminId || it.userId === adminId), JSON.stringify(sharesD));
  ok('批量同意后 admin 成为 cal120e 成员', eMembers.some((it) => it.uid === adminId || it.userId === adminId), JSON.stringify(sharesE));

  /* ------------------------------- 工具描述与只读性 ------------------------------- */
  const listTools = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenDefault}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
  }).then((r) => r.json());
  const names = ((listTools.result && listTools.result.tools) || []).map((t) => t.name);
  ok('B 关闭时 tools/list 含 list_pending/handle_share_requests，不含 invite_calendar_share/remove_calendar_member',
    ['list_pending', 'handle_share_requests'].every((n) => names.includes(n)) && !names.includes('invite_calendar_share') && !names.includes('remove_calendar_member'), names.join(','));
  const outListTools = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenOutbound}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }),
  }).then((r) => r.json());
  const outNames = ((outListTools.result && outListTools.result.tools) || []).map((t) => t.name);
  ok('B 开启时 tools/list 含 invite_calendar_share/remove_calendar_member',
    ['invite_calendar_share', 'remove_calendar_member'].every((n) => outNames.includes(n)), outNames.join(','));
  const desc = ((listTools.result && listTools.result.tools) || []).find((t) => t.name === 'list_pending');
  ok('list_pending 描述说明只读与三类待处理', Boolean(desc) && /只读|readOnly|read-only/i.test(String(desc.description || desc.inputSchema && desc.inputSchema.description || '')),
    String(desc && desc.description).slice(0, 160));
} catch (err) {
  failures += 1;
  console.log(`[FAIL] 未捕获异常 | expected=无异常 actual=${String(err && err.stack || err)}`);
} finally {
  try { server.close(); } catch { /* ignore */ }
}

console.log(`SUMMARY pass=${passes} failures=${failures}`);
process.exit(failures === 0 ? 0 : 1);
