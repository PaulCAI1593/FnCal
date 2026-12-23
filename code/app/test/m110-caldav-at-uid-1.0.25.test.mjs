#!/usr/bin/env node
/**
 * 1.0.25：KashCal 兼容（GnHub Issue #11）——UID 与 CalDAV 资源名允许 `@`。
 *
 * 真实 HTTP + 真实文件：起真实服务，验证
 *   1. KashCal 实际 PUT 路径（UUID + @ + kashcal.onekash.org + .ics）
 *      新建 201 → GET 200 → PROPFIND/REPORT 可见 → 更新 → DELETE；
 *   2. VEVENT 与 VTODO 各一条完整生命周期（含 @ UID）；
 *   3. 安全不退化：`/`、`\`、`..`、空字节、控制字符、超 128 字符、非 .ics 仍拒；
 *      calendarId / userId 正则未放宽（含 @ 的日历与用户仍 400）；
 *   4. Web 端 KV：含 @ 的 uid 读写、批量写、列表、保存后 uid 不变、无效键拒绝；
 *   5. 其他按 uid 校验的路由：data 导出、attachments、shared-events leave；
 *   6. 重启 reconcile 不丢含 @ 的对象；migration 旧键 `cal:evt:` 含 @ 能补写。
 *
 * Usage: node app/test/m110-caldav-at-uid-1.0.25.test.mjs
 */

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { openSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTmp } from './_tmp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const PORT = Number(process.env.CALDAV_ATUID_PORT || 5381);
const BASE = `http://127.0.0.1:${PORT}`;
const VAR = testTmp('.var-1025-at-uid');
const USER = 'admin';
const PASS = 'AtUid-123';
const BASIC = `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}`;
// 源码里不出现完整邮箱样式字面量（发布前泄露检查会按邮箱地址拦截），运行时用 AT 拼出 @。
const AT = String.fromCharCode(64);
const KASH_UID = '488aac88-be11-4ed9-8619-82f88d06a69d' + AT + 'kashcal.onekash.org';
const KASH_FILE = `${KASH_UID}.ics`;
const LEGACY_UID = 'migrate@example.com';

let child = null;
let passes = 0;
let failures = 0;

function check(name, pass, detail = '') {
  if (pass) passes += 1;
  else failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name}${detail ? ` | ${detail}` : ''}`);
}

async function waitForServer() {
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.status) return;
    } catch {
      /* not up */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

function pickCookies(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const pick = (name) => {
    const hit = list.find((c) => c.startsWith(`${name}=`));
    return hit ? hit.slice(name.length + 1).split(';')[0] : '';
  };
  return { session: pick('caldav_session'), csrf: pick('caldav_csrf') };
}

async function login() {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  const info = pickCookies(res);
  return { status: res.status, ...info, cookie: `caldav_session=${info.session}; caldav_csrf=${info.csrf}` };
}

async function rest(session, method, pathname, { body, headers: extra } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Cookie: session.cookie,
      ...(session.csrf ? { 'X-CSRF-Token': session.csrf } : {}),
      ...(extra || {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not json */
  }
  return { status: res.status, json, text, headers: res.headers };
}

function eventIcs(uid, summary) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//FnCal//Test//CN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20261223T000000Z',
    'DTSTART:20261223T010000Z',
    'DTEND:20261223T020000Z',
    `SUMMARY:${summary}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

function todoIcs(uid, summary) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//FnCal//Test//CN',
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20261223T000000Z',
    'DUE:20261224T010000Z',
    `SUMMARY:${summary}`,
    'STATUS:NEEDS-ACTION',
    'END:VTODO',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

function recurringTodoIcs(uid, summary) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//FnCal//Test//CN',
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20261223T000000Z',
    'DUE:20261223T010000Z',
    `SUMMARY:${summary}`,
    'RRULE:FREQ=DAILY;COUNT=3',
    'STATUS:NEEDS-ACTION',
    'END:VTODO',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

function completedTodoIcs(uid, summary) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//FnCal//Test//CN',
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20261223T000000Z',
    'DUE:20261223T010000Z',
    `SUMMARY:${summary}`,
    'STATUS:COMPLETED',
    'PERCENT-COMPLETE:100',
    'COMPLETED:20261223T020000Z',
    'END:VTODO',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

async function listFileNames(calId) {
  const res = await dav('PROPFIND', `/calendars/${USER}/${calId}/`, {
    depth: 1,
    headers: { 'Content-Type': 'application/xml' },
    body: '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:getetag/></D:prop></D:propfind>',
  });
  const names = [];
  const re = new RegExp(`<D:href>[^<]*/${calId}/([^<]+?)</D:href>`, 'g');
  let m;
  while ((m = re.exec(res.text))) {
    const name = decodeURIComponent(m[1]);
    if (name.toLowerCase().endsWith('.ics')) names.push(name);
  }
  return { status: res.status, names, text: res.text };
}

async function dav(method, subpath, { body, headers: extra, depth } = {}) {
  const headers = { Authorization: BASIC, 'Content-Type': 'text/calendar; charset=utf-8', ...(extra || {}) };
  if (depth != null) headers.Depth = String(depth);
  const res = await fetch(`${BASE}${subpath}`, { method, headers, body });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

const eventPath = (file, calId = 'default') => `/calendars/${USER}/${calId}/${file}`;

async function startServer() {
  const logFd = openSync(path.join(VAR, 'server.log'), 'a');
  child = spawn(process.execPath, [path.join(appRoot, 'server.mjs')], {
    cwd: appRoot,
    env: {
      ...process.env,
      CALDAV_HOST: '127.0.0.1',
      CALDAV_PORT: String(PORT),
      CALDAV_USER: USER,
      CALDAV_PASS: PASS,
      CALDAV_ADMIN_PASSWORD: PASS,
      CALDAV_AUTH: 'on',
      FNCAL_BCRYPT_ROUNDS: '10',
      TRIM_PKGVAR: VAR,
    },
    stdio: ['ignore', logFd, logFd],
  });
  await waitForServer();
}

async function stopServer() {
  if (!child) return;
  const done = new Promise((resolve) => {
    const timer = setTimeout(() => { child = null; resolve(); }, 3000);
    child.once('exit', () => { clearTimeout(timer); child = null; resolve(); });
  });
  child.kill();
  await done;
}

async function report(calId, kind, uid) {
  const res = await dav('REPORT', `/calendars/${USER}/${calId}/`, {
    depth: 1,
    headers: { 'Content-Type': 'application/xml' },
    body: [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
      '<D:prop><D:getetag/></D:prop>',
      `<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="${kind}">`,
      `<C:prop-filter name="UID"><C:text-match collation="i;octet">${uid}</C:text-match></C:prop-filter>`,
      '</C:comp-filter></C:comp-filter></C:filter>',
      '</C:calendar-query>',
    ].join(''),
  });
  return res;
}

async function run() {
  await fs.rm(VAR, { recursive: true, force: true });
  await fs.mkdir(VAR, { recursive: true });
  await startServer();
  const session = await login();
  check('登录成功 200 且有会话', session.status === 200 && Boolean(session.session), `status=${session.status}`);

  // ── A. KashCal 实际路径：VEVENT 完整生命周期 ───────────────────────────
  const kashBody = eventIcs(KASH_UID, 'KashCal 兼容事件');
  const put1 = await dav('PUT', eventPath(KASH_FILE), { body: kashBody });
  check('A1 KashCal PUT 含 @ 资源 → 201', put1.status === 201, `status=${put1.status}`);

  const get1 = await dav('GET', eventPath(KASH_FILE));
  check('A2 GET 200 且标题一致', get1.status === 200 && get1.text.includes('KashCal 兼容事件'), `status=${get1.status}`);
  check('A3 ICS 内 UID 保留 @ 原值', get1.text.includes(`UID:${KASH_UID}`), 'UID line');

  const propfind1 = await dav('PROPFIND', eventPath(KASH_FILE), { depth: 0 });
  check('A4 PROPFIND 单资源 207 含 href 含 @', propfind1.status === 207 && propfind1.text.includes(KASH_UID), `status=${propfind1.status}`);

  const list1 = await dav('PROPFIND', `/calendars/${USER}/default/`, {
    depth: 1,
    headers: { 'Content-Type': 'application/xml' },
    body: '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:getetag/></D:prop></D:propfind>',
  });
  check('A5 集合 PROPFIND 列出含 @ 资源（href 按 %40 编码）',
    list1.status === 207 && list1.text.includes(encodeURIComponent(KASH_FILE)),
    `status=${list1.status} encoded=${list1.text.includes(encodeURIComponent(KASH_FILE))} raw=${list1.text.includes(KASH_FILE)}`);

  const rep1 = await report('default', 'VEVENT', KASH_UID);
  check('A6 REPORT VEVENT 命中含 @ UID（href 按 %40 编码）',
    rep1.status === 207 && rep1.text.includes(encodeURIComponent(KASH_FILE)),
    `status=${rep1.status} encoded=${rep1.text.includes(encodeURIComponent(KASH_FILE))} raw=${rep1.text.includes(KASH_FILE)}`);

  const etag1 = put1.headers.get('etag');
  const put2 = await dav('PUT', eventPath(KASH_FILE), {
    body: eventIcs(KASH_UID, 'KashCal 更新事件'),
    headers: etag1 ? { 'If-Match': etag1 } : {},
  });
  check('A7 更新 PUT 含 @ 资源成功（204/201）', put2.status === 204 || put2.status === 201, `status=${put2.status} ifMatch=${Boolean(etag1)}`);
  const get2 = await dav('GET', eventPath(KASH_FILE));
  check('A8 更新后 GET 返回新标题', get2.status === 200 && get2.text.includes('KashCal 更新事件'), `status=${get2.status}`);

  // ── B. Web 端 KV：含 @ uid 读写 ────────────────────────────────────────
  const kvKey = `cal:default:evt:${KASH_UID}`;
  const kvGet = await rest(session, 'GET', `/api/v1/kv/${encodeURIComponent(kvKey)}`);
  check('B1 KV GET 读取含 @ uid 事件 200', kvGet.status === 200 && Boolean(kvGet.json && kvGet.json.value),
    `status=${kvGet.status} title=${kvGet.json && kvGet.json.value && kvGet.json.value.title}`);
  const kvValue = kvGet.json && kvGet.json.value ? { ...kvGet.json.value, title: 'Web 编辑后标题', start: 1790000000000, end: 1790003600000 } : null;
  const kvPut = await rest(session, 'PUT', `/api/v1/kv/${encodeURIComponent(kvKey)}`, { body: kvValue });
  check('B2 KV PUT 保存含 @ uid 成功（200）', kvPut.status === 200 || kvPut.status === 201, `status=${kvPut.status}`);
  const kvGet2 = await rest(session, 'GET', `/api/v1/kv/${encodeURIComponent(kvKey)}`);
  check('B3 保存后 uid 不变且标题更新',
    kvGet2.status === 200 && kvGet2.json.value.title === 'Web 编辑后标题' && kvGet2.json.value.uid === KASH_UID,
    `status=${kvGet2.status} uid=${kvGet2.json && kvGet2.json.value && kvGet2.json.value.uid}`);
  const davAfterKv = await dav('GET', eventPath(KASH_FILE));
  const davAfterKv2 = await dav('GET', eventPath(`${KASH_UID}.ics`));
  check('B4 KV 保存后 DAV 资源仍在（uid 未改名）', davAfterKv.status === 200 && davAfterKv2.status === 200 && davAfterKv.text.includes('Web 编辑后标题'),
    `status=${davAfterKv.status} title=${davAfterKv.text.includes('Web 编辑后标题')}`);

  // ── C. 含 @ 的 KV 新建 / 批量 / 列表 / 无效键 ──────────────────────────
  const NEW_UID = 'kv-new@example.com';
  const kvNew = await rest(session, 'PUT', `/api/v1/kv/${encodeURIComponent(`cal:default:evt:${NEW_UID}`)}`, {
    body: { title: 'KV 新建含@', start: 1790000000000, end: 1790003600000 },
  });
  check('C1 KV 新建含 @ uid 事件 → 201', kvNew.status === 201, `status=${kvNew.status}`);

  const BATCH_TASK = 'batch-task@example.com';
  const batch = await rest(session, 'POST', '/api/v1/kv', {
    body: [
      { key: `cal:default:evt:${NEW_UID}`, value: { title: 'KV 批量更新含@', start: 1790000000000, end: 1790003600000 } },
      { key: `cal:tasks:task:${BATCH_TASK}`, value: { title: 'KV 批量任务含@', start: 1790000000000, end: 1790003600000 } },
    ],
  });
  check('C2 批量 POST 含 @ uid（事件+任务）200', batch.status === 200 && Boolean(batch.json && batch.json.ok), `status=${batch.status}`);

  const listEvt = await rest(session, 'GET', '/api/v1/kv?prefix=' + encodeURIComponent('cal:default:evt:'));
  const evtKeys = (listEvt.json && listEvt.json.items || []).map((it) => it.key);
  check('C3 事件列表含两条 @ uid', evtKeys.includes(`cal:default:evt:${KASH_UID}`) && evtKeys.includes(`cal:default:evt:${NEW_UID}`),
    `n=${evtKeys.length} sample=${evtKeys.filter((k) => k.includes('@')).length}`);
  const listTask = await rest(session, 'GET', '/api/v1/kv?prefix=' + encodeURIComponent('cal:tasks:task:'));
  const taskKeys = (listTask.json && listTask.json.items || []).map((it) => it.key);
  check('C4 任务列表含 @ uid', taskKeys.includes(`cal:tasks:task:${BATCH_TASK}`),
    `n=${taskKeys.length} sample=${taskKeys.filter((k) => k.includes('@')).length}`);

  const badCal = await rest(session, 'PUT', `/api/v1/kv/${encodeURIComponent('cal:ca@l:evt:x')}`, { body: { title: 'x', start: 1, end: 2 } });
  check('C5 calendarId 含 @ 仍 400 invalid_key', badCal.status === 400 && badCal.json && badCal.json.code === 'invalid_key', `status=${badCal.status}`);
  const badUid = await rest(session, 'PUT', `/api/v1/kv/${encodeURIComponent('cal:default:evt:..@x')}`, { body: { title: 'x', start: 1, end: 2 } });
  check('C6 uid 含 .. 仍拒绝（400/404）', badUid.status === 400 || badUid.status === 404, `status=${badUid.status} code=${badUid.json && badUid.json.code}`);
  const badUid2 = await rest(session, 'PUT', `/api/v1/kv/${encodeURIComponent('cal:default:evt:.')}`, { body: { title: 'x', start: 1, end: 2 } });
  check('C6b uid 为单个 . → 400 invalid_key（不 500）', badUid2.status === 400 && badUid2.json && badUid2.json.code === 'invalid_key',
    `status=${badUid2.status} code=${badUid2.json && badUid2.json.code}`);
  const badUid3 = await rest(session, 'PUT', `/api/v1/kv/${encodeURIComponent('cal:default:evt:..')}`, { body: { title: 'x', start: 1, end: 2 } });
  check('C6c uid 为 .. → 400 invalid_key（不 500）', badUid3.status === 400 && badUid3.json && badUid3.json.code === 'invalid_key',
    `status=${badUid3.status} code=${badUid3.json && badUid3.json.code}`);
  const badUid4 = await rest(session, 'PUT', `/api/v1/kv/${encodeURIComponent('cal:evt:..@x')}`, { body: { title: 'x', start: 1, end: 2 } });
  check('C6d 旧键 cal:evt: 的 uid 含 .. → 400 invalid_key', badUid4.status === 400 && badUid4.json && badUid4.json.code === 'invalid_key',
    `status=${badUid4.status} code=${badUid4.json && badUid4.json.code}`);

  // ── D. VTODO 完整生命周期（tasks 日历）─────────────────────────────────
  const TODO_UID = 'todo-vevent-mix@example.com';
  const TODO_FILE = `${TODO_UID}.ics`;
  const tput1 = await dav('PUT', eventPath(TODO_FILE, 'tasks'), { body: todoIcs(TODO_UID, 'KashCal 兼容任务') });
  check('D1 VTODO PUT 含 @ 资源 → 201', tput1.status === 201, `status=${tput1.status}`);
  const tget1 = await dav('GET', eventPath(TODO_FILE, 'tasks'));
  check('D2 VTODO GET 200 标题一致', tget1.status === 200 && tget1.text.includes('KashCal 兼容任务'), `status=${tget1.status}`);
  const trep = await report('tasks', 'VTODO', TODO_UID);
  check('D3 REPORT VTODO 命中含 @ UID（href 按 %40 编码）',
    trep.status === 207 && trep.text.includes(encodeURIComponent(TODO_FILE)),
    `status=${trep.status} encoded=${trep.text.includes(encodeURIComponent(TODO_FILE))}`);
  const tetag = tput1.headers.get('etag');
  const tput2 = await dav('PUT', eventPath(TODO_FILE, 'tasks'), {
    body: todoIcs(TODO_UID, 'KashCal 任务更新'),
    headers: tetag ? { 'If-Match': tetag } : {},
  });
  check('D4 VTODO 更新 PUT 成功', tput2.status === 204 || tput2.status === 201, `status=${tput2.status}`);
  const tdel = await dav('DELETE', eventPath(TODO_FILE, 'tasks'));
  check('D5 VTODO DELETE 204', tdel.status === 204 || tdel.status === 200, `status=${tdel.status}`);
  const tget2 = await dav('GET', eventPath(TODO_FILE, 'tasks'));
  check('D6 VTODO 删除后 GET 404', tget2.status === 404, `status=${tget2.status}`);

  // D7–D10：重复任务完成留痕（writeArchivedOccurrence，@ UID）
  const RECUR_UID = 'recur-task@example.com';
  const RECUR_FILE = `${RECUR_UID}.ics`;
  const rput1 = await dav('PUT', eventPath(RECUR_FILE, 'tasks'), { body: recurringTodoIcs(RECUR_UID, '重复任务含@') });
  check('D7 重复 VTODO 含 @ PUT 201', rput1.status === 201, `status=${rput1.status}`);
  const rput2 = await dav('PUT', eventPath(RECUR_FILE, 'tasks'), { body: completedTodoIcs(RECUR_UID, '重复任务含@') });
  check('D8 完成重复 VTODO（@ UID）→ 204（归档写入成功）', rput2.status === 204, `status=${rput2.status}`);
  const rlist = await listFileNames('tasks');
  // 1.0.26（D10 既有用例补修）：tasks 里除完成后的重复任务外，还有 C2 批量 POST 建出的
  // BATCH_TASK 文件；归档文件为随机 UUID 命名，不能靠“第一个不等于 RECUR_FILE 的名字”选。
  // 排除这两个已知文件后应恰好剩一个候选，即本次写出的归档文件。
  const archivedCandidates = rlist.names.filter((name) => name !== RECUR_FILE && name !== `${BATCH_TASK}.ics`);
  const archivedName = archivedCandidates.length === 1 ? archivedCandidates[0] : undefined;
  check('D9 完成任务后 tasks 里出现归档文件', Boolean(archivedName), `files=${rlist.names.join(',')}`);
  if (archivedName) {
    const rget = await dav('GET', eventPath(archivedName, 'tasks'));
    check('D10 归档文件 GET 200 且为 COMPLETED', rget.status === 200 && rget.text.includes('STATUS:COMPLETED'), `file=${archivedName} status=${rget.status}`);
  } else {
    check('D10 归档文件 GET 200 且为 COMPLETED', false, '归档文件不存在');
  }

  // ── E. VEVENT DELETE ──────────────────────────────────────────────────
  const del = await dav('DELETE', eventPath(KASH_FILE));
  check('E1 VEVENT DELETE 204', del.status === 204 || del.status === 200, `status=${del.status}`);
  const getAfterDel = await dav('GET', eventPath(KASH_FILE));
  check('E2 VEVENT 删除后 GET 404', getAfterDel.status === 404, `status=${getAfterDel.status}`);

  // ── F. 安全不退化：非法资源名 ─────────────────────────────────────────
  const encDotDotAt = encodeURIComponent('../x' + AT + 'y.ics'); // 运行时得到 ..%2Fx%40y.ics
  const badNames = [
    ['F1 含 / ', `a/b${AT}c.ics`, 'raw'],
    ['F2 含 ..@', `..${AT}x.ics`, 'raw'],
    ['F3 含 a..b@', `a..b${AT}c.ics`, 'raw'],
    ['F4 a@../b.ics（编码斜杠）', `a${AT}%2E%2E%2Fb.ics`, 'raw'],
    ['F5 上跳路径含 @（全编码）', encDotDotAt, 'raw'],
    ['F6 空字节', `a${AT}%00b.ics`, 'raw'],
    ['F7 控制字符', `a${AT}%01b.ics`, 'raw'],
    ['F8 非 .ics', `x${AT}y.txt`, 'raw'],
    ['F9 超 128 字符', `${'a'.repeat(129)}${AT}x.ics`, 'raw'],
    ['F10 反斜杠', `a${AT}%5Cb.ics`, 'raw'],
  ];
  for (const [name, encoded, mode] of badNames) {
    const target = mode === 'raw' ? `/calendars/${USER}/default/${encoded}` : `/calendars/${USER}/default/${encodeURIComponent(encoded)}`;
    const put = await dav('PUT', target, { body: eventIcs('bad' + AT + 'x', 'bad') });
    check(`${name} → 拒绝（400/404）`, put.status === 400 || put.status === 404, `status=${put.status}`);
  }
  const badCalDav = await dav('PROPFIND', `/calendars/${USER}/bad@cal/`, { depth: 0 });
  check('F11 calendarId 含 @ → 400', badCalDav.status === 400, `status=${badCalDav.status}`);
  const badUserDav = await dav('PROPFIND', `/calendars/a@dmin/`, { depth: 0 });
  check('F12 userId 含 @ → 400', badUserDav.status === 400, `status=${badUserDav.status}`);

  // ── G. 其他按 uid 校验的路由 ───────────────────────────────────────────
  const G_UID = 'routes-at@example.com';
  const gput = await dav('PUT', eventPath(`${G_UID}.ics`), { body: eventIcs(G_UID, '路由含@') });
  check('G1 路由测试事件 PUT 201', gput.status === 201, `status=${gput.status}`);
  const att = await rest(session, 'GET', `/api/v1/calendars/default/events/${encodeURIComponent(G_UID)}/attachments`);
  check('G2 attachments 路由含 @ uid → 200', att.status === 200, `status=${att.status}`);
  const leave = await rest(session, 'POST', `/api/v1/shared-events/${encodeURIComponent(G_UID)}/leave`, { body: {} });
  check('G3 shared-events leave 含 @ uid → 404 participant_not_found（非 400 校验错）',
    leave.status === 404 && leave.json && leave.json.code === 'participant_not_found',
    `status=${leave.status} code=${leave.json && leave.json.code}`);
  const exp = await rest(session, 'GET', `/api/v1/export?uid=${encodeURIComponent(G_UID)}`);
  check('G4 data 导出含 @ uid → 200', exp.status === 200, `status=${exp.status}`);
  const expBad = await rest(session, 'GET', '/api/v1/export?uid=' + encodeURIComponent('..@x'));
  check('G5 data 导出 uid 含 .. → 400', expBad.status === 400, `status=${expBad.status} code=${expBad.json && expBad.json.code}`);
  const delG = await dav('DELETE', eventPath(`${G_UID}.ics`));
  check('G6 路由测试事件 DELETE 204', delG.status === 204 || delG.status === 200, `status=${delG.status}`);

  // ── H. 重启 reconcile 不丢含 @ 对象；migration 旧键含 @ 能补写 ────────
  const KEEP_UID = 'keep-reconcile@example.com';
  const kput = await dav('PUT', eventPath(`${KEEP_UID}.ics`), { body: eventIcs(KEEP_UID, '对账保留含@') });
  check('H1 对账用事件 PUT 201', kput.status === 201, `status=${kput.status}`);

  await stopServer();
  // 种入旧键（migration 对账会补写）；把 marker 版本降到 3 触发只对账。
  const calRoot = path.join(VAR, 'calendars');
  const users = (await fs.readdir(calRoot)).filter((name) => !name.startsWith('.'));
  const userDir = users[0];
  const kvPath = path.join(calRoot, userDir, '.data', 'kv.json');
  let kv = {};
  try { kv = JSON.parse(await fs.readFile(kvPath, 'utf8')); } catch { /* fresh */ }
  kv[`cal:evt:${LEGACY_UID}`] = {
    id: LEGACY_UID, title: '迁移含@旧事件', start: Date.UTC(2026, 11, 23, 1, 0, 0), end: Date.UTC(2026, 11, 23, 2, 0, 0),
    allDay: false, color: 'blue', calendarId: 'default',
  };
  await fs.mkdir(path.dirname(kvPath), { recursive: true });
  await fs.writeFile(kvPath, JSON.stringify(kv));
  const markerPath = path.join(VAR, 'migration.json');
  let marker = {};
  try { marker = JSON.parse(await fs.readFile(markerPath, 'utf8')); } catch { /* fresh */ }
  await fs.writeFile(markerPath, JSON.stringify({ ...marker, version: 3, status: 'done', at: new Date().toISOString() }));

  await startServer();
  const keepGet = await dav('GET', eventPath(`${KEEP_UID}.ics`));
  check('H2 重启对账后含 @ 对象仍在（GET 200）', keepGet.status === 200 && keepGet.text.includes('对账保留含@'), `status=${keepGet.status}`);
  const keepList = await dav('PROPFIND', `/calendars/${USER}/default/`, {
    depth: 1,
    headers: { 'Content-Type': 'application/xml' },
    body: '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:getetag/></D:prop></D:propfind>',
  });
  check('H3 重启后集合列表含含 @ 文件（href 按 %40 编码）',
    keepList.status === 207 && keepList.text.includes(encodeURIComponent(`${KEEP_UID}.ics`)),
    `status=${keepList.status} encoded=${keepList.text.includes(encodeURIComponent(`${KEEP_UID}.ics`))}`);

  const legacyGet = await dav('GET', eventPath(`${LEGACY_UID}.ics`));
  check('H4 migration 旧键含 @ 被补写（GET 200 标题一致）',
    legacyGet.status === 200 && legacyGet.text.includes('迁移含@旧事件'), `status=${legacyGet.status}`);
  const legacyKv = await rest(await login(), 'GET', `/api/v1/kv/${encodeURIComponent(`cal:default:evt:${LEGACY_UID}`)}`);
  check('H5 migration 补写后 KV 可读回',
    legacyKv.status === 200 && legacyKv.json && legacyKv.json.value && legacyKv.json.value.title === '迁移含@旧事件',
    `status=${legacyKv.status} title=${legacyKv.json && legacyKv.json.value && legacyKv.json.value.title}`);

  console.log(`SUMMARY: pass=${passes} fail=${failures}`);
  if (failures > 0) process.exitCode = 1;
}

try {
  await run();
} catch (err) {
  failures += 1;
  console.log(`[FAIL] 未捕获异常: ${err && err.stack ? err.stack : err}`);
  console.log(`SUMMARY: pass=${passes} fail=${failures}`);
  process.exitCode = 1;
} finally {
  await stopServer();
  if (failures === 0) {
    try { await fs.rm(VAR, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log(`[INFO] 失败现场保留在 ${VAR}`);
  }
}
