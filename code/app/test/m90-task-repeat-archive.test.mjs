#!/usr/bin/env node
/**
 * 0.9.38 循环任务完成留痕：真实 HTTP + 真实文件 + 网页 KV 读回。
 *
 * 跑法（cwd 必须是仓库根）：
 *   node app/test/m90-task-repeat-archive.test.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0938-repeat-archive-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'archive-admin-pass';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';

const { createApp, resolveConfig } = await import('../server.mjs');
const { taskFromIcs, taskToIcs } = await import('../lib/ical.mjs');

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
const BASIC = `Basic ${Buffer.from('admin:archive-admin-pass').toString('base64')}`;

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

const admin = await login('admin', 'archive-admin-pass');
const userId = admin.body.uid;
const objectsDir = (calendarId) => path.join(TMP, 'calendars', userId, calendarId, 'objects');

function seedTaskCalendar(calendarId) {
  const dir = path.join(TMP, 'calendars', userId, calendarId);
  fs.mkdirSync(path.join(dir, 'objects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    id: calendarId,
    displayName: `测试任务-${calendarId}`,
    color: '#5b8def',
    ctag: 0,
    syncUuid: `test-${calendarId}-${Date.now()}`,
    tombstones: [],
    type: 'vtodo',
    order: 3,
    visible: true,
    davAccess: 'rw',
  }, null, 2));
}

async function dav(method, calendarId, file, body = undefined) {
  const url = file ? `${BASE}/calendars/admin/${calendarId}/${file}` : `${BASE}/calendars/admin/${calendarId}/`;
  const headers = { Authorization: BASIC, 'Content-Type': 'text/calendar; charset=utf-8' };
  const res = await fetch(url, { method, headers, body: method === 'PUT' ? body : undefined });
  return { status: res.status, text: await res.text(), etag: res.headers.get('etag') || '' };
}

async function webTasks(calendarId) {
  const res = await raw(`/api/v1/kv?prefix=${encodeURIComponent(`cal:${calendarId}:task:`)}`, {
    cookie: admin.cookie, csrf: admin.csrf,
  });
  return (res.body && res.body.items ? res.body.items : []).map((item) => item.value).filter(Boolean);
}

const plainTask = (uid, due, extra = {}) => ({
  id: uid,
  title: '循环周报',
  due,
  allDay: false,
  done: false,
  status: 'NEEDS-ACTION',
  createdAt: Date.parse('2026-11-01T00:00:00Z'),
  updatedAt: Date.parse('2026-11-01T00:00:00Z'),
  ...extra,
});
const weeklyRule = {
  freq: 'weekly', interval: 1, byWeekday: [3], wkst: 0,
  monthlyMode: null, monthlyNth: null, count: null, until: null,
};
const DUE0 = Date.parse('2026-11-18T01:00:00Z');
const DUE1 = Date.parse('2026-11-25T01:00:00Z');
const STAMP = Date.parse('2026-11-18T02:00:00Z');
const WEEKLY = (uid, extra = {}) => taskToIcs(plainTask(uid, DUE0, {
  recurrence: weeklyRule, repeatAnchor: DUE0, ...extra,
}));
const completedIcs = (baseIcs, stamp, extra = {}) => {
  const t = taskFromIcs(baseIcs);
  t.done = true;
  t.status = 'COMPLETED';
  t.percentComplete = 100;
  t.completedAt = stamp;
  t.updatedAt = stamp;
  return taskToIcs({ ...t, ...extra });
};
const property = (text, name) => {
  const unfolded = String(text || '').replace(/\r?\n[ \t]/g, '');
  return unfolded.split(/\r?\n/).find((line) => line === name || line.startsWith(`${name}:`) || line.startsWith(`${name};`)) || '';
};
const filesOf = (calendarId) => fs.existsSync(objectsDir(calendarId)) ? fs.readdirSync(objectsDir(calendarId)).filter((f) => f.endsWith('.ics')).sort() : [];
const readObject = (calendarId, file) => fs.readFileSync(path.join(objectsDir(calendarId), file), 'utf8');

try {
  eq('管理员登录成功', 200, admin.status);
  ok('登录返回 uid', Boolean(userId));

  /* ================= 1. 标准 CalDAV：完成重复任务 → 原日期归档 + 下一期活跃 ================= */
  seedTaskCalendar('repeat-standard');
  let res = await dav('PUT', 'repeat-standard', 'weekly-standard.ics', WEEKLY('weekly-standard'));
  eq('种入每周任务', 201, res.status);
  res = await dav('PUT', 'repeat-standard', 'weekly-standard.ics', completedIcs(WEEKLY('weekly-standard'), STAMP));
  eq('标准 CalDAV 完成返回 204', 204, res.status);
  let active = taskFromIcs((await dav('GET', 'repeat-standard', 'weekly-standard.ics')).text);
  eq('原 UID 资源推进到下一期', DUE1, active.due);
  eq('原 UID 资源为待办', false, active.done);
  eq('原 UID 资源 STATUS=NEEDS-ACTION', 'NEEDS-ACTION', active.status);
  eq('原 UID 资源保留 RRULE', 'weekly', active.recurrence && active.recurrence.freq);
  eq('原 UID 资源保留上次完成时间', STAMP, active.lastCompleted);
  const archivedFiles = filesOf('repeat-standard').filter((f) => f !== 'weekly-standard.ics');
  eq('生成一个归档资源', 1, archivedFiles.length);
  let archivedIcs = archivedFiles.length ? readObject('repeat-standard', archivedFiles[0]) : '';
  let archived = taskFromIcs(archivedIcs);
  eq('归档实例已完成', true, archived.done);
  eq('归档实例 STATUS=COMPLETED', 'COMPLETED', archived.status);
  eq('归档实例 PERCENT-COMPLETE=100', 100, archived.percentComplete);
  eq('归档实例 COMPLETED 时刻', STAMP, archived.completedAt);
  eq('归档实例仍在原日期', DUE0, archived.due);
  eq('归档实例不再带活动 recurrence', undefined, archived.recurrence);
  eq('归档实例标记 archivedOccurrence', true, archived.archivedOccurrence);
  eq('归档实例指向原 UID 后继', active.uid, archived.nextOccurrenceId);
  eq('归档实例保留原规则', 'weekly', archived.archivedRecurrence && archived.archivedRecurrence.freq);
  eq('归档实例 DUE 仍为原日期', 'DUE:20261118T010000Z', property(archivedIcs, 'DUE'));
  eq('归档实例 RRULE 写入 X-FNCAL-ARCHIVED-RRULE', 'X-FNCAL-ARCHIVED-RRULE:FREQ=WEEKLY;BYDAY=WE', property(archivedIcs, 'X-FNCAL-ARCHIVED-RRULE'));
  eq('归档实例没有活动 RRULE', '', property(archivedIcs, 'RRULE'));
  eq('活跃资源没有残留 COMPLETED', '', property((await dav('GET', 'repeat-standard', 'weekly-standard.ics')).text, 'COMPLETED'));

  let web = await webTasks('repeat-standard');
  eq('网页 KV 读回两条任务', 2, web.length);
  let webDone = web.find((t) => t.done);
  let webOpen = web.find((t) => !t.done);
  eq('网页 KV 已完成历史仍在原日期', DUE0, webDone && webDone.due);
  eq('网页 KV 已完成历史带完成时刻', STAMP, webDone && webDone.completedAt);
  eq('网页 KV 已完成历史 percent=100', 100, webDone && webDone.percentComplete);
  eq('网页 KV 下一期待办在下一日期', DUE1, webOpen && webOpen.due);

  /* ================= 2. 取消完成归档实例 → 恢复待办并移除未编辑后继 ================= */
  let restoreBody = archivedIcs.replace('STATUS:COMPLETED', 'STATUS:NEEDS-ACTION')
    .replace(/^PERCENT-COMPLETE:.*\r?\n/m, '').replace(/^COMPLETED:.*\r?\n/m, '');
  res = await dav('PUT', 'repeat-standard', archivedFiles[0], restoreBody);
  eq('取消完成归档返回 204', 204, res.status);
  eq('未编辑后继被移除', false, filesOf('repeat-standard').includes('weekly-standard.ics'));
  let restored = taskFromIcs((await dav('GET', 'repeat-standard', archivedFiles[0])).text);
  eq('归档实例恢复待办', false, restored.done);
  eq('恢复后回到原日期', DUE0, restored.due);
  eq('恢复后活动 RRULE 回归', 'weekly', restored.recurrence && restored.recurrence.freq);
  eq('恢复后归档标记清除', undefined, restored.archivedOccurrence);
  eq('恢复后 STATUS=NEEDS-ACTION', 'NEEDS-ACTION', restored.status);
  web = await webTasks('repeat-standard');
  eq('网页 KV 只剩一条待办', 1, web.length);
  eq('网页 KV 恢复后为未完成', false, web[0] && web[0].done);
  eq('网页 KV 恢复后 due 原日期', DUE0, web[0] && web[0].due);

  /* ================= 3. 自动后继已被编辑 → 取消完成只恢复历史，保留编辑 ================= */
  seedTaskCalendar('repeat-edited');
  await dav('PUT', 'repeat-edited', 'weekly-edited.ics', WEEKLY('weekly-edited'));
  await dav('PUT', 'repeat-edited', 'weekly-edited.ics', completedIcs(WEEKLY('weekly-edited'), STAMP));
  const editedArchiveFile = filesOf('repeat-edited').find((f) => f !== 'weekly-edited.ics');
  let editedArchiveIcs = readObject('repeat-edited', editedArchiveFile);
  const editedSuccessor = taskFromIcs((await dav('GET', 'repeat-edited', 'weekly-edited.ics')).text);
  editedSuccessor.title = '用户改过的下一期';
  editedSuccessor.updatedAt = STAMP + 60_000;
  await dav('PUT', 'repeat-edited', 'weekly-edited.ics', taskToIcs(editedSuccessor));
  res = await dav('PUT', 'repeat-edited', editedArchiveFile, editedArchiveIcs.replace('STATUS:COMPLETED', 'STATUS:NEEDS-ACTION').replace(/^PERCENT-COMPLETE:.*\r?\n/m, '').replace(/^COMPLETED:.*\r?\n/m, ''));
  eq('编辑过的后继存在时取消完成返回 204', 204, res.status);
  eq('已编辑后继仍保留', true, filesOf('repeat-edited').includes('weekly-edited.ics'));
  let editedAfter = taskFromIcs((await dav('GET', 'repeat-edited', 'weekly-edited.ics')).text);
  eq('已编辑后继标题未被覆盖', '用户改过的下一期', editedAfter.title);
  eq('已编辑后继仍为下一期', DUE1, editedAfter.due);
  let editedArchive = taskFromIcs((await dav('GET', 'repeat-edited', editedArchiveFile)).text);
  eq('历史实例恢复为待办', false, editedArchive.done);
  eq('历史实例规则已恢复', 'weekly', editedArchive.recurrence && editedArchive.recurrence.freq);
  web = await webTasks('repeat-edited');
  eq('网页 KV 看到两条待办', 2, web.filter((t) => !t.done).length);

  /* ================= 4. 旧版桌面组件原地推进 → 服务端补写归档 ================= */
  seedTaskCalendar('repeat-legacy');
  await dav('PUT', 'repeat-legacy', 'weekly-legacy.ics', WEEKLY('weekly-legacy'));
  const legacyNext = taskFromIcs((await dav('GET', 'repeat-legacy', 'weekly-legacy.ics')).text);
  legacyNext.due = DUE1;
  legacyNext.lastCompleted = STAMP;
  legacyNext.updatedAt = STAMP;
  res = await dav('PUT', 'repeat-legacy', 'weekly-legacy.ics', taskToIcs(legacyNext));
  eq('旧版原地推进 PUT 返回 204', 204, res.status);
  active = taskFromIcs((await dav('GET', 'repeat-legacy', 'weekly-legacy.ics')).text);
  eq('旧版推进后原 UID 仍是下一期待办', DUE1, active.due);
  eq('旧版推进后原 UID 未完成', false, active.done);
  const legacyArchives = filesOf('repeat-legacy').filter((f) => f !== 'weekly-legacy.ics');
  eq('旧版客户端也得到一条归档', 1, legacyArchives.length);
  archived = taskFromIcs(legacyArchives.length ? readObject('repeat-legacy', legacyArchives[0]) : '');
  eq('旧版归档仍在原日期', DUE0, archived.due);
  eq('旧版归档已完成', true, archived.done);
  eq('旧版归档有完成时刻', STAMP, archived.completedAt);
  web = await webTasks('repeat-legacy');
  eq('网页 KV 旧版路径两条记录', 2, web.length);
  eq('网页 KV 旧版路径一条已完成', 1, web.filter((t) => t.done).length);

  /* ================= 5. 非重复任务完成/恢复保持原行为 ================= */
  seedTaskCalendar('plain');
  const plainIcs = taskToIcs(plainTask('plain-task', DUE0));
  await dav('PUT', 'plain', 'plain-task.ics', plainIcs);
  res = await dav('PUT', 'plain', 'plain-task.ics', completedIcs(plainIcs, STAMP));
  eq('非重复完成返回 204', 204, res.status);
  eq('非重复不产生归档', 1, filesOf('plain').length);
  let plainDone = taskFromIcs((await dav('GET', 'plain', 'plain-task.ics')).text);
  eq('非重复原地完成', true, plainDone.done);
  eq('非重复 STATUS=COMPLETED', 'COMPLETED', plainDone.status);
  eq('非重复 PERCENT-COMPLETE=100', 100, plainDone.percentComplete);
  eq('非重复 COMPLETED 时刻写入', STAMP, plainDone.completedAt);
  eq('非重复 DUE 不变', DUE0, plainDone.due);
  const plainRestore = plainDone;
  plainRestore.done = false;
  plainRestore.status = 'NEEDS-ACTION';
  delete plainRestore.completedAt;
  delete plainRestore.percentComplete;
  res = await dav('PUT', 'plain', 'plain-task.ics', taskToIcs(plainRestore));
  eq('非重复恢复待办返回 204', 204, res.status);
  const plainOpen = taskFromIcs((await dav('GET', 'plain', 'plain-task.ics')).text);
  eq('非重复恢复后未完成', false, plainOpen.done);
  eq('非重复恢复后 STATUS=NEEDS-ACTION', 'NEEDS-ACTION', plainOpen.status);
  eq('非重复恢复后不残留 COMPLETED', '', property(readObject('plain', 'plain-task.ics'), 'COMPLETED'));
  eq('非重复恢复后不残留 PERCENT-COMPLETE', '', property(readObject('plain', 'plain-task.ics'), 'PERCENT-COMPLETE'));

  /* ================= 6. 最后一期（COUNT 已用尽）原地完成，不产生归档 ================= */
  seedTaskCalendar('final');
  const finalIcs = taskToIcs(plainTask('final-task', DUE0, { recurrence: { ...weeklyRule, count: 1 }, repeatAnchor: DUE0 }));
  await dav('PUT', 'final', 'final-task.ics', finalIcs);
  res = await dav('PUT', 'final', 'final-task.ics', completedIcs(finalIcs, STAMP));
  eq('最终一期完成返回 204', 204, res.status);
  eq('最终一期不产生归档', 1, filesOf('final').length);
  const finalDone = taskFromIcs((await dav('GET', 'final', 'final-task.ics')).text);
  eq('最终一期原地完成', true, finalDone.done);
  eq('最终一期仍在原日期', DUE0, finalDone.due);

  /* ================= 7. 农历归档不再输出活动 RDATE / LUNAR-RULE ================= */
  seedTaskCalendar('lunar');
  const lunarDue = Date.parse('2026-03-18T01:00:00Z');
  const lunarTask = plainTask('lunar-task', lunarDue, {
    lunar: true, lunarMonth: 3, lunarDay: 30, lunarRule: 'MONTHLY-LUNAR', lunarInterval: 2,
    repeatAnchor: lunarDue,
  });
  await dav('PUT', 'lunar', 'lunar-task.ics', taskToIcs(lunarTask));
  res = await dav('PUT', 'lunar', 'lunar-task.ics', completedIcs(taskToIcs(lunarTask), STAMP));
  eq('农历循环任务完成返回 204', 204, res.status);
  const lunarFiles = filesOf('lunar');
  eq('农历循环任务产生两条记录', 2, lunarFiles.length);
  const lunarArchiveFile = lunarFiles.find((f) => f !== 'lunar-task.ics');
  const lunarArchiveIcs = readObject('lunar', lunarArchiveFile);
  const lunarArchive = taskFromIcs(lunarArchiveIcs);
  eq('农历归档仍在原日期', lunarDue, lunarArchive.due);
  eq('农历归档已完成', true, lunarArchive.done);
  eq('农历归档无活动 RDATE', '', property(lunarArchiveIcs, 'RDATE'));
  eq('农历归档无活动 LUNAR-RULE', '', property(lunarArchiveIcs, 'X-FNCAL-LUNAR-RULE'));
  eq('农历归档保存 ARCHIVED-LUNAR-RULE', 'MONTHLY-LUNAR', property(lunarArchiveIcs, 'X-FNCAL-ARCHIVED-LUNAR-RULE').split(':').slice(1).join(':'));
  eq('农历归档读回 archivedLunarRule', 'MONTHLY-LUNAR', lunarArchive.archivedLunarRule);
  eq('农历归档读回 archivedLunarInterval', 2, lunarArchive.archivedLunarInterval);
  const lunarActive = taskFromIcs(readObject('lunar', 'lunar-task.ics'));
  eq('农历下一期仍为待办', false, lunarActive.done);
  ok('农历下一期已推进到更晚日期', lunarActive.due > lunarDue, `due=${new Date(lunarActive.due).toISOString()}`);
  eq('农历下一期保留活动规则', 'MONTHLY-LUNAR', lunarActive.lunarRule);
} finally {
  await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}

const failed = results.filter((r) => !r.pass);
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed`);
if (failed.length) {
  console.error('FAILED:', failed.map((f) => f.name).join('; '));
  process.exit(1);
}
