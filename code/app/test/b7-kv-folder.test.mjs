#!/usr/bin/env node
/* 0.9.16 B7 后端：`folder` 继承 + 422 并存校验（`api/kv.mjs`）。
 *
 * 口径：0.9.16 批次口径「B7 后端裁定」
 *   第 1 条 ical 继承、第 2 条 `undefined` 继承 / `''` 解绑 / 非空改绑、第 3 条 422。
 * 写范围（`code/app/api/kv.mjs` 只加 `folder` 继承与 422，不重构其它逻辑）。
 *
 * 覆盖（7 条，全部走 `createKvApi().handle` 进程内调用，不启服务）：
 *   T1 不带 `folder` 保存 → 绑定不丢（ICS 仍有 X-FNCAL-FOLDER，读回仍是原路径）。
 *   T2 显式 `folder: ''` → 解绑（ICS 无 X-FNCAL-FOLDER，读回空）。
 *   T3 无附件时显式非空 `folder` → 200 且落盘。
 *   T4 已绑定 → 换新路径 → 落盘为新路径。
 *   T5 已有应用内附件 + 显式 `folder` → 422 `folder_attachment_conflict`，ICS 不被改。
 *   T6 已有应用内附件 + 不带 `folder`（改标题）→ 200，不被 422 误伤。
 *   T7 批量 POST 同一冲突 → 422 且 `code` 透出（不是笼统 `invalid_value`）。
 *
 * 跑法（cwd = code 目录，与其余后端套一致）：
 *   node app/test/b7-kv-folder.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0916-b7-kv-folder-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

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

const USER = 'admin';
const CAL = 'cal1';
const store = createStore({ root: TMP, logger: null });
await store.ensureRoot();
await runWithContext({ userId: USER }, async () => {
  await store.createCalendar(USER, CAL, { displayName: '工作', color: '#3b82f6' });
});

const attachments = createAttachmentStore({ store, logger: null });
const api = createKvApi({ store, tags: null, attachments });

/* ------------------------------- 进程内请求 ------------------------------- */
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
async function putEvent(id, value) {
  return call('PUT', evtKey(id), value);
}
async function getEvent(id) {
  return call('GET', evtKey(id));
}
function eventValue(over = {}) {
  return {
    title: 'B7 文件夹',
    start: 1795000000000,
    end: 1795003600000,
    allDay: false,
    timezone: 'UTC',
    ...over,
  };
}
async function icsOf(id) {
  const object = await runWithContext({ userId: USER }, () => store.getEvent(CAL, `${id}.ics`));
  return object ? String(object.content) : '';
}

const FOLDER = '/vol1/1000/Photos/2026';
const FOLDER2 = '/vol1/1000/Photos/2025';

/* ---------------------------------- T1 ---------------------------------- */
{
  const id = 'b7-t1';
  const first = await putEvent(id, eventValue({ folder: FOLDER }));
  ok('T1a 首次绑定写入 200/201', [200, 201].includes(first.status), `status=${first.status} ${JSON.stringify(first.body)}`);
  const saved = await runWithContext({ userId: USER }, () => store.getEvent(CAL, `${id}.ics`));
  ok('T1b ICS 含 X-FNCAL-FOLDER', saved && saved.content.includes(`X-FNCAL-FOLDER:${FOLDER}`));

  // 老客户端/不带 folder 的保存：标题改一个字，其余字段不传 folder。
  const second = await putEvent(id, eventValue({ title: 'B7 文件夹（改标题）' }));
  eq('T1c 不带 folder 保存 200', 200, second.status, JSON.stringify(second.body));
  const after = await getEvent(id);
  eq('T1d 读回 folder 仍为原路径', FOLDER, after.body && after.body.value && after.body.value.folder);
  const content = await icsOf(id);
  ok('T1e ICS 仍有 X-FNCAL-FOLDER', content.includes(`X-FNCAL-FOLDER:${FOLDER}`));
  ok('T1f 标题确实改了', content.includes('B7 文件夹（改标题）'));
}

/* ---------------------------------- T2 ---------------------------------- */
{
  const id = 'b7-t2';
  const unbound = await putEvent(id, eventValue({ folder: '' }));
  ok('T2a 显式空串解绑 200/201', [200, 201].includes(unbound.status), `status=${unbound.status} ${JSON.stringify(unbound.body)}`);
  const content = await icsOf(id);
  ok('T2b ICS 不再含 X-FNCAL-FOLDER', content && !content.includes('X-FNCAL-FOLDER'));
  const after = await getEvent(id);
  const folder = after.body && after.body.value ? after.body.value.folder : '<no value>';
  eq('T2c 读回 folder 为空', '', folder === undefined ? '' : folder);
}

/* ---------------------------------- T3 ---------------------------------- */
{
  const id = 'b7-t3';
  const res = await putEvent(id, eventValue({ folder: FOLDER }));
  ok('T3a 无附件时绑定 200/201', [200, 201].includes(res.status), `status=${res.status} ${JSON.stringify(res.body)}`);
  const content = await icsOf(id);
  ok('T3b 路径落盘', content.includes(`X-FNCAL-FOLDER:${FOLDER}`));
  eq('T3c code 不是冲突', 'folder_attachment_conflict' === res.body.code ? 'conflict' : 'none',
    'none', JSON.stringify(res.body));
}

/* ---------------------------------- T4 ---------------------------------- */
{
  const id = 'b7-t4';
  await putEvent(id, eventValue({ folder: FOLDER }));
  const res = await putEvent(id, eventValue({ folder: FOLDER2 }));
  eq('T4a 改绑 200', 200, res.status, JSON.stringify(res.body));
  const content = await icsOf(id);
  ok('T4b 落盘为新路径', content.includes(`X-FNCAL-FOLDER:${FOLDER2}`));
  ok('T4c 旧路径已不在 ICS', !content.includes(`X-FNCAL-FOLDER:${FOLDER}`));
}

/* ---------------------------------- T5 ---------------------------------- */
{
  const id = 'b7-t5';
  await putEvent(id, eventValue({ folder: FOLDER }));
  const added = await runWithContext({ userId: USER }, () => attachments.addAttachment({
    userId: USER, calendarId: CAL, key: id, name: 'a.txt', data: Buffer.from('hello b7\n'),
  }));
  ok('T5a 附件已写入', added && (added.id || added.name), JSON.stringify(added));
  const before = await icsOf(id);

  const res = await putEvent(id, eventValue({ folder: FOLDER2 }));
  eq('T5b 并存保存被拒 422', 422, res.status, JSON.stringify(res.body));
  eq('T5c 错误码 folder_attachment_conflict', 'folder_attachment_conflict', res.body && res.body.code);
  eq('T5d 中文文案', '已有应用内附件，不能同时绑定文件夹', res.body && res.body.message);

  const after = await icsOf(id);
  eq('T5e ICS 未被改写', before, after);
  ok('T5f ICS 仍是原路径', after.includes(`X-FNCAL-FOLDER:${FOLDER}`));
}

/* ---------------------------------- T6 ---------------------------------- */
{
  const id = 'b7-t6';
  await putEvent(id, eventValue({ folder: FOLDER }));
  await runWithContext({ userId: USER }, () => attachments.addAttachment({
    userId: USER, calendarId: CAL, key: id, name: 'b.txt', data: Buffer.from('second\n'),
  }));
  const res = await putEvent(id, eventValue({ title: '带附件，改标题', folder: undefined }));
  eq('T6a 带附件但不传 folder → 200', 200, res.status, JSON.stringify(res.body));
  const after = await getEvent(id);
  eq('T6b 绑定仍继承', FOLDER, after.body && after.body.value && after.body.value.folder);
}

/* ---------------------------------- T7 ---------------------------------- */
{
  const id = 'b7-t7';
  await putEvent(id, eventValue({ folder: '' }));
  await runWithContext({ userId: USER }, () => attachments.addAttachment({
    userId: USER, calendarId: CAL, key: id, name: 'c.txt', data: Buffer.from('third\n'),
  }));
  const res = await call('POST', '/api/v1/kv', [{ key: `cal:${CAL}:evt:${id}`, value: eventValue({ folder: FOLDER }) }]);
  eq('T7a 批量冲突 422', 422, res.status, JSON.stringify(res.body));
  eq('T7b 批量也透出 code', 'folder_attachment_conflict', res.body && res.body.code);
}

/* --------------------------------- 汇总 --------------------------------- */
const passed = results.length - failures;
console.log(`\n--- b7-kv-folder: ${passed}/${results.length} passed, ${failures} failed ---`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failures === 0 ? 0 : 1);
