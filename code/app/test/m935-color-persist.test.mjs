#!/usr/bin/env node
/* 0.9.35 R66 后端：手动色（`colorOverride:true` + `color`）落 `.ics` 并读回。
 *
 * 口径：`product/0.9.34-R66-颜色回退-任务书-开发.md` §3/§4。
 * 根因：`lib/ical.mjs` 原无颜色映射，刷新后列表从 `.ics` 重建（`api/kv.mjs:523-524`），
 * `colorOverride` 丢失；前端 `applyCalendarColors()` 把项重置为日历色。
 *
 * 覆盖：
 *   U1–U4  `eventToIcs` ⇄ `eventFromIcs`：有手动色往返、无手动色不写不读、非法值忽略。
 *   U5–U7  `taskToIcs` ⇄ `taskFromIcs`：同上。
 *   U8–U12 接口级（`createKvApi().handle`，进程内、不启服务）：写入手动色 → 列表读回仍在；
 *          只改标题再保存 → 颜色不丢；显式 `colorOverride:false` → 恢复跟随日历色；
 *          任务同口径；`.ics` 里确有 `X-FNCAL-COLOR`。
 *
 * 跑法（cwd = code 目录）：
 *   node app/test/m935-color-persist.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0934-r66-color-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const { eventFromIcs, eventToIcs, taskFromIcs, taskToIcs } = await import('../lib/ical.mjs');
const { createStore } = await import('../store/file-store.mjs');
const { createAttachmentStore } = await import('../lib/attachments.mjs');
const { createKvApi } = await import('../api/kv.mjs');
const { runWithContext } = await import('../lib/request-context.mjs');

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, actual, detail = '') => record(name, 'true', String(actual), Boolean(actual), detail);

const START = Date.UTC(2026, 11, 2, 9, 0);
const END = Date.UTC(2026, 11, 2, 10, 0);
// 0.9.37 R66b：HEX 一律大写写出，所以期望值用大写；小写输入等价性见 U15e。
const COLOR = '#E11D48';
const COLOR_LOWER = '#e11d48';

/* --------------------------- U1–U4 事件往返 --------------------------- */

{
  const ics = eventToIcs({ id: 'u1', title: '手动色事件', start: START, end: END, color: COLOR, colorOverride: true });
  ok('U1a ICS 含 X-FNCAL-COLOR', ics.includes(`X-FNCAL-COLOR:${COLOR}`), '');
  const back = await eventFromIcs(ics);
  eq('U1b 读回 color', COLOR, back.color);
  eq('U1c 读回 colorOverride', true, back.colorOverride);
}
{
  const ics = eventToIcs({ id: 'u2', title: '跟随日历色', start: START, end: END });
  ok('U2a 无手动色不写属性', !ics.includes('X-FNCAL-COLOR'), '');
  const back = await eventFromIcs(ics);
  ok('U2b 读回不带 color', back.color === undefined);
  ok('U2c 读回不带 colorOverride', back.colorOverride === undefined);
}
{
  // 只有 color 没有 colorOverride：视为跟随日历色，不写（前端未点「手动色」）。
  const ics = eventToIcs({ id: 'u3', title: '只有 color', start: START, end: END, color: COLOR });
  ok('U3 缺 colorOverride 不写属性', !ics.includes('X-FNCAL-COLOR'), '');
}
{
  // 0.9.37 R66b：'red' 等调色板键名现在是合法值（见 U15），非法集合只留真非法形状。
  const bad = ['tealish', 'rgb(1,2,3)', '#fff', '#12345', '#1234567', 'e11d48', '#e11d4z', '#ggg', '', null, 42];
  let written = 0;
  let threw = 0;
  for (const color of bad) {
    try {
      const ics = eventToIcs({ id: 'u4', title: '非法', start: START, end: END, color, colorOverride: true });
      if (ics.includes('X-FNCAL-COLOR')) written += 1;
    } catch {
      threw += 1;
    }
  }
  eq('U4a 非法色值一律不写', 0, written, '');
  eq('U4b 非法色值不抛错', 0, threw, '');
  // 读入端：ICS 里写了非法值也当没有，不抛错。
  const weird = [
    'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:u4\r\nDTSTAMP:20260101T000000Z\r\n'
      + 'DTSTART:20261202T090000Z\r\nDTEND:20261202T100000Z\r\nSUMMARY:非法色\r\nX-FNCAL-COLOR:not-a-hex\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
  ];
  const back = await eventFromIcs(weird[0]);
  ok('U4c 读入非法值忽略（不带 colorOverride）', back.colorOverride === undefined && back.color === undefined);
}

/* --------------------------- U5–U7 任务往返 --------------------------- */

{
  const ics = taskToIcs({ id: 'u5', title: '手动色任务', due: START, color: COLOR, colorOverride: true });
  ok('U5a VTODO 含 X-FNCAL-COLOR', ics.includes(`X-FNCAL-COLOR:${COLOR}`), '');
  const back = taskFromIcs(ics);
  eq('U5b 读回 color', COLOR, back.color);
  eq('U5c 读回 colorOverride', true, back.colorOverride);
  eq('U5d 仍是任务', true, back.isTask);
}
{
  const ics = taskToIcs({ id: 'u6', title: '跟随日历色任务', due: START });
  ok('U6a 无手动色不写属性', !ics.includes('X-FNCAL-COLOR'), '');
  const back = taskFromIcs(ics);
  ok('U6b 读回不带 colorOverride', back.colorOverride === undefined && back.color === undefined);
}
{
  // 0.9.37 R66b：'blue' 现在合法；改用未知键名验证非法键名被忽略。
  const ics = taskToIcs({ id: 'u7', title: '非法色任务', due: START, color: 'blueish', colorOverride: true });
  ok('U7 非法色任务不写属性', !ics.includes('X-FNCAL-COLOR'), '');
}

/* --------------------------- U8–U12 接口级 --------------------------- */

const USER = 'admin';
const CAL = 'cal-evt';
const TASK_CAL = 'cal-tsk';
const store = createStore({ root: TMP, logger: null });
await store.ensureRoot();
await runWithContext({ userId: USER }, async () => {
  await store.createCalendar(USER, CAL, { displayName: '工作', color: '#3b82f6' });
  await store.createCalendar(USER, TASK_CAL, { displayName: '任务', color: '#64748b', type: 'vtodo' });
});
const attachments = createAttachmentStore({ store, logger: null });
const api = createKvApi({ store, tags: null, attachments });

function mockReq(method, body, headers = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
  const stream = Readable.from(chunks);
  stream.method = method;
  stream.headers = headers;
  return stream;
}
function mockRes() {
  const state = { status: 0, body: null };
  return {
    state,
    writeHead(status) { state.status = status; },
    end(payload) { state.body = payload && payload.length ? JSON.parse(payload.toString('utf8')) : null; },
  };
}
async function call(method, pathname, body, headers = {}) {
  const req = mockReq(method, body, headers);
  const res = mockRes();
  const url = new URL(`http://local${pathname}`);
  await runWithContext({ userId: USER }, () => api.handle(req, res, url, { authenticated: true, csrfOk: true }));
  return { status: res.state.status, body: res.state.body };
}
const evtKey = (id) => `/api/v1/kv/cal:${CAL}:evt:${id}`;
const taskKey = (id) => `/api/v1/kv/cal:${TASK_CAL}:task:${id}`;
const eventValue = (over = {}) => ({ title: '手动色', start: START, end: END, allDay: false, timezone: 'UTC', ...over });
async function icsOf(calendarId, id) {
  const object = await runWithContext({ userId: USER }, () => store.getEvent(calendarId, `${id}.ics`));
  return object ? String(object.content) : '';
}

{
  const id = 'r66-e1';
  const put = await call('PUT', evtKey(id), eventValue({ color: COLOR, colorOverride: true }));
  ok('U8a PUT 手动色 200/201', [200, 201].includes(put.status), `status=${put.status}`);
  const ics = await icsOf(CAL, id);
  ok('U8b 落盘含 X-FNCAL-COLOR', ics.includes(`X-FNCAL-COLOR:${COLOR}`));

  // 列表读回（前端刷新走这条路径：`cal:<calendarId>:evt:*`）。
  const list = await call('GET', `/api/v1/kv?pattern=cal:${CAL}:evt:*`);
  const found = (list.body && list.body.items || []).find((item) => item.key === `cal:${CAL}:evt:${id}`);
  eq('U8c 列表读回 color', COLOR, found && found.value && found.value.color);
  eq('U8d 列表读回 colorOverride', true, found && found.value && found.value.colorOverride);

  // 老客户端/别的入口只改标题、不带颜色：不能丢。
  const again = await call('PUT', evtKey(id), eventValue({ title: '改标题' }));
  eq('U9a 只改标题保存 200', 200, again.status);
  const get = await call('GET', evtKey(id));
  eq('U9b 颜色仍在', COLOR, get.body && get.body.value && get.body.value.color);
  eq('U9c colorOverride 仍在', true, get.body && get.body.value && get.body.value.colorOverride);

  // 显式恢复跟随日历色。
  const clear = await call('PUT', evtKey(id), eventValue({ title: '改标题', colorOverride: false }));
  eq('U10a 显式 false 保存 200', 200, clear.status);
  const after = await call('GET', evtKey(id));
  ok('U10b 不再带 colorOverride', after.body && after.body.value && after.body.value.colorOverride === undefined);
  ok('U10c ICS 不再含 X-FNCAL-COLOR', !(await icsOf(CAL, id)).includes('X-FNCAL-COLOR'));
}

{
  const id = 'r66-t1';
  const put = await call('PUT', taskKey(id), { title: '手动色任务', done: false, due: START, timezone: 'UTC', color: COLOR, colorOverride: true });
  ok('U11a PUT 任务手动色 200/201', [200, 201].includes(put.status), `status=${put.status}`);
  const ics = await icsOf(TASK_CAL, id);
  ok('U11b VTODO 落盘含 X-FNCAL-COLOR', ics.includes(`X-FNCAL-COLOR:${COLOR}`));
  const get = await call('GET', taskKey(id));
  eq('U11c 任务读回 color', COLOR, get.body && get.body.value && get.body.value.color);
  eq('U11d 任务读回 colorOverride', true, get.body && get.body.value && get.body.value.colorOverride);
  const list = await call('GET', `/api/v1/kv?pattern=cal:${TASK_CAL}:task:*`);
  const found = (list.body && list.body.items || []).find((item) => item.key === `cal:${TASK_CAL}:task:${id}`);
  eq('U11e 任务列表读回 color', COLOR, found && found.value && found.value.color);
}

{
  // 事件不带手动色：与 0.9.33 及以前逐字节一致（无新属性）。
  const id = 'r66-e2';
  await call('PUT', evtKey(id), eventValue({ title: '跟随日历色' }));
  const ics = await icsOf(CAL, id);
  ok('U12a 无手动色的 ICS 不含 X-FNCAL-COLOR', !ics.includes('X-FNCAL-COLOR'));
  const get = await call('GET', evtKey(id));
  ok('U12b 读回不带 colorOverride', get.body && get.body.value && get.body.value.colorOverride === undefined);
}

{
  // 0.9.35 R66 补做：只传标题保存任务（MCP / AI / 外部客户端的最小更新）不能丢手动色。
  const id = 'r66-t2';
  await call('PUT', taskKey(id), { title: '只改标题前', done: false, due: START, timezone: 'UTC', color: COLOR, colorOverride: true });
  const put = await call('PUT', taskKey(id), { title: '只改标题后' });
  ok('U13a 只传标题的任务 PUT 200/201', [200, 201].includes(put.status), `status=${put.status}`);
  const get = await call('GET', taskKey(id));
  eq('U13b 只改标题后 color 仍在', COLOR, get.body && get.body.value && get.body.value.color);
  eq('U13c 只改标题后 colorOverride 仍在', true, get.body && get.body.value && get.body.value.colorOverride);
  ok('U13d VTODO 仍含 X-FNCAL-COLOR', (await icsOf(TASK_CAL, id)).includes(`X-FNCAL-COLOR:${COLOR}`));
}

{
  // 显式 `colorOverride: false` = 恢复跟随日历色，不继承。
  const id = 'r66-t3';
  await call('PUT', taskKey(id), { title: '清除手动色前', done: false, due: START, timezone: 'UTC', color: COLOR, colorOverride: true });
  const put = await call('PUT', taskKey(id), { title: '清除手动色后', colorOverride: false });
  ok('U14a 显式 false 的任务 PUT 200/201', [200, 201].includes(put.status), `status=${put.status}`);
  const get = await call('GET', taskKey(id));
  ok('U14b 显式 false 后不带 colorOverride', get.body && get.body.value && get.body.value.colorOverride === undefined);
  ok('U14c VTODO 不再含 X-FNCAL-COLOR', !(await icsOf(TASK_CAL, id)).includes('X-FNCAL-COLOR'));
}

/* ------------------- U15：0.9.37 R66b 调色板键名（原样写、原样读） ------------------- */

{
  // 事件：界面存的是键名（colors.js 的 EVENT_COLORS），不是 HEX。
  const ics = eventToIcs({ id: 'u15', title: '键名手动色', start: START, end: END, color: 'teal', colorOverride: true });
  ok('U15a ICS 含 X-FNCAL-COLOR:teal', ics.includes('X-FNCAL-COLOR:teal'), '');
  const back = await eventFromIcs(ics);
  eq('U15b 读回键名 color', 'teal', back.color);
  eq('U15c 读回 colorOverride', true, back.colorOverride);
}
{
  // 大小写不敏感，但写盘统一小写。
  const ics = eventToIcs({ id: 'u15d', title: '大写键名', start: START, end: END, color: 'Teal', colorOverride: true });
  ok('U15d 大写键名写小写', ics.includes('X-FNCAL-COLOR:teal') && !ics.includes('COLOR:Teal'), '');
  const back = await eventFromIcs(ics);
  eq('U15e 读回小写键名', 'teal', back.color);
}
{
  // 小写 HEX 输入：写盘与大写读回都归一为大写。
  const ics = eventToIcs({ id: 'u15f', title: '小写 HEX', start: START, end: END, color: COLOR_LOWER, colorOverride: true });
  ok('U15f 小写 HEX 写大写', ics.includes(`X-FNCAL-COLOR:${COLOR}`), '');
  const back = await eventFromIcs(ics);
  eq('U15g 读回大写 HEX', COLOR, back.color);
}
{
  // 任务同口径（九键之一）。
  const ics = taskToIcs({ id: 'u15h', title: '键名任务', due: START, color: 'graphite', colorOverride: true });
  ok('U15h VTODO 含 X-FNCAL-COLOR:graphite', ics.includes('X-FNCAL-COLOR:graphite'), '');
  const back = taskFromIcs(ics);
  eq('U15i 任务读回键名', 'graphite', back.color);
  eq('U15j 任务读回 colorOverride', true, back.colorOverride);
}
{
  // 非法键名：两端都当没有，不抛错。
  const ics = eventToIcs({ id: 'u15k', title: '非法键名', start: START, end: END, color: 'tealish', colorOverride: true });
  ok('U15k 非法键名不写', !ics.includes('X-FNCAL-COLOR'), '');
  const hand = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:u15l\r\nDTSTAMP:20260101T000000Z\r\n'
    + 'DTSTART:20261202T090000Z\r\nDTEND:20261202T100000Z\r\nSUMMARY:非法键名\r\n'
    + 'X-FNCAL-COLOR:tealish\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  const back = await eventFromIcs(hand);
  ok('U15l 读入非法键名忽略', back.colorOverride === undefined && back.color === undefined, '');
}
{
  // 接口级：网页真实写入的键名，经列表读回仍是键名（编辑器选中态靠它）。
  const id = 'r66-key1';
  const put = await call('PUT', evtKey(id), eventValue({ color: 'teal', colorOverride: true }));
  ok('U15m PUT 键名手动色 200/201', [200, 201].includes(put.status), `status=${put.status}`);
  ok('U15n 落盘含 X-FNCAL-COLOR:teal', (await icsOf(CAL, id)).includes('X-FNCAL-COLOR:teal'), '');
  const list = await call('GET', `/api/v1/kv?pattern=cal:${CAL}:evt:*`);
  const found = (list.body && list.body.items || []).find((item) => item.key === `cal:${CAL}:evt:${id}`);
  eq('U15o 列表读回键名 color', 'teal', found && found.value && found.value.color);
  eq('U15p 列表读回 colorOverride', true, found && found.value && found.value.colorOverride);
}

/* ------------------------------- 汇总 ------------------------------- */

const passed = results.length - failures;
console.log(`\nSUMMARY checks=${results.length} failed=${failures} passed=${passed}`);
fs.rmSync(TMP, { recursive: true, force: true });
if (failures > 0) process.exitCode = 1;
