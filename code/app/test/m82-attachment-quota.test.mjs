/* 0.9.6 §一·2：每用户附件用量与软配额。
 *
 * 覆盖：
 *   Q1 默认关闭：GET /api/v1/attachments/usage 可读，quota.enabled=false、默认 5 GB。
 *   Q2 用量单调增加：上传前后 totalBytes 的增量等于写盘字节（按内容去重后的正本字节）。
 *   Q3 90% 提示：开启配额并压到 90% 以上，quota.warn=true 且带中文提示。
 *   Q4 100% 拒绝：413 `attachment_user_quota`，磁盘无新文件、blob 不增、用量不变。
 *   Q5 关闭不拦：同一个文件在关闭配额后能传上去。
 *   Q6 权限：普通用户 PUT 403、GET canEdit=false；管理员 PUT 生效。
 *   Q7 缩略图：缩略图字节只进 thumbnailBytes，不计入 attachmentBytes；totalBytes = 两者之和。
 *
 * 跑法（cwd = 仓库根）：
 *   node app/test/m82-attachment-quota.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0906-quota-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.TRIM_PKGVAR = TMP;
process.env.CALDAV_ADMIN_PASSWORD = 'admin-pass-123';
process.env.CALDAV_USER = 'admin';
process.env.CALDAV_AUTH = 'on';
process.env.FNCAL_BCRYPT_ROUNDS = '10';
// 缩略图要解码图片；本机不设默认会缺 skia 二进制。
const VENDOR = path.join(process.cwd(), 'build-tmp', '_cvwin', 'node_modules', '@napi-rs', 'canvas', 'index.js');
if (!process.env.FNCAL_CANVAS_VENDOR && fs.existsSync(VENDOR)) process.env.FNCAL_CANVAS_VENDOR = VENDOR;

const { createApp, resolveConfig } = await import('../server.mjs');

const results = [];
let failures = 0;
function record(name, expected, actual, pass, detail = '') {
  results.push({ name, pass });
  if (!pass) failures += 1;
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name} | expected=${expected} actual=${actual}${detail ? ` | ${detail}` : ''}`);
}
const eq = (name, expected, actual, detail = '') => record(name, expected, actual, expected === actual, detail);
const ok = (name, actual, detail = '') => record(name, 'true', String(actual), Boolean(actual), detail);

const UID = 'm82-event';
const GB = 1024 * 1024 * 1024;
const QUOTA_GB = 0.002;                      // 服务端下限 0.001 GB，测试用 2 MB 方便压边界
const QUOTA_BYTES = Math.round(QUOTA_GB * GB);
const SMALL = Buffer.alloc(40 * 1024, 0x41); // 40 KB
const BIG = Buffer.alloc(1992 * 1024, 0x42); // 1.9 MB

const calRoot = (userId) => path.join(TMP, 'calendars', userId);
const attachDir = (userId, calendarId, series) => path.join(calRoot(userId), calendarId, 'attachments', series);
const blobsRoot = (userId) => path.join(calRoot(userId), '.data', 'blobs');
const thumbsRoot = (userId) => path.join(calRoot(userId), '.fncal', 'thumbs');

function filesIn(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== 'meta.json')
    .map((entry) => path.join(dir, entry.name));
}

function blobCount(root) {
  if (!fs.existsSync(root)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    count += fs.readdirSync(path.join(root, entry.name)).length;
  }
  return count;
}

let app = null;
let server = null;
let BASE = '';

async function bootApp() {
  app = await createApp(resolveConfig(process.env));
  await app.blobMigration;
  server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  BASE = `http://127.0.0.1:${server.address().port}`;
}

async function login(username = 'admin', password = 'admin-pass-123') {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((s) => s.split(';')[0]).join('; ');
  return { body, cookie, csrf: body.csrf || '' };
}

function icsEvent(uid) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, 'SUMMARY:配额',
    'DTSTART:20261207T010000Z', 'DTEND:20261207T020000Z',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function writeObject(userId, calendarId, uid, content) {
  const dir = path.join(calRoot(userId), calendarId, 'objects');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${uid}.ics`), content);
}

async function upload(auth, { name, data, mime = 'text/plain', calendarId = 'default', uid = UID }) {
  const res = await fetch(`${BASE}/api/v1/calendars/${calendarId}/events/${encodeURIComponent(uid)}/attachments`, {
    method: 'POST',
    headers: {
      'content-type': mime,
      'x-fncal-filename': encodeURIComponent(name),
      cookie: auth.cookie,
      'x-csrf-token': auth.csrf,
    },
    body: data,
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function usage(auth) {
  const res = await fetch(`${BASE}/api/v1/attachments/usage`, { headers: { cookie: auth.cookie } });
  const body = await res.json().catch(() => null);
  return { status: res.status, body, usage: body && body.usage };
}

async function putQuota(auth, patch) {
  const res = await fetch(`${BASE}/api/v1/instance/attachment-settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-csrf-token': auth.csrf },
    body: JSON.stringify(patch),
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function pngBytes() {
  const { getCanvas } = await import('../lib/card-render.mjs');
  const canvas = getCanvas();
  if (!canvas) throw new Error('canvas 不可用：请设置 FNCAL_CANVAS_VENDOR');
  const c = canvas.createCanvas(16, 16);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#c33';
  ctx.fillRect(0, 0, 16, 16);
  return Buffer.from(await c.encode('png'));
}

async function main() {
  await bootApp();
  const admin = await login();
  const userId = admin.body.uid;
  writeObject(userId, 'default', UID, icsEvent(UID));
  const dir = attachDir(userId, 'default', UID);

  // Q1 默认关闭 + 可读
  const u0 = await usage(admin);
  eq('Q1 GET usage 200', 200, u0.status);
  eq('Q1 默认关闭配额', false, u0.usage.quota.enabled);
  eq('Q1 默认 5 GB', 5, u0.usage.quota.gb);
  eq('Q1 新用户 totalBytes 0', 0, u0.usage.totalBytes);

  // Q2 用量单调增加 = 写盘字节
  const up1 = await upload(admin, { name: 'small.txt', data: SMALL });
  eq('Q2 首次上传 201', 201, up1.status);
  const u1 = await usage(admin);
  eq('Q2 attachmentBytes = 文件字节', SMALL.length, u1.usage.attachmentBytes);
  eq('Q2 totalBytes = attachmentBytes（此刻无缩略图）', SMALL.length, u1.usage.totalBytes);
  eq('Q2 计数 1', 1, u1.usage.count);
  const diskBytes = filesIn(dir).reduce((sum, file) => sum + fs.statSync(file).size, 0);
  eq('Q2 用量等于磁盘字节', diskBytes, u1.usage.attachmentBytes);

  // Q3/Q4 配额开启 → 90% 提示 → 100% 拒绝
  const put1 = await putQuota(admin, { attachmentUserQuotaEnabled: true, attachmentUserQuotaGB: QUOTA_GB });
  eq('Q3 管理员开启配额 200', 200, put1.status);
  eq('Q3 回包 enabled', true, put1.body.values.attachmentUserQuotaEnabled);
  eq('Q3 回包 gb', QUOTA_GB, put1.body.values.attachmentUserQuotaGB);

  const up2 = await upload(admin, { name: 'big.txt', data: BIG });
  eq('Q3 未到 100% 允许 201', 201, up2.status);
  const u2 = await usage(admin);
  ok('Q3 超过 90%', u2.usage.quota.percent >= 90, `percent=${u2.usage.quota.percent}`);
  eq('Q3 warn=true', true, u2.usage.quota.warn);
  ok('Q3 带中文提示', typeof u2.usage.quota.warning === 'string' && u2.usage.quota.warning.includes('90%'), u2.usage.quota.warning);
  eq('Q3 用量 = 两次之和', SMALL.length + BIG.length, u2.usage.totalBytes);

  const filesBefore = filesIn(dir).length;
  const blobsBefore = blobCount(blobsRoot(userId));
  const extra = Buffer.alloc(100 * 1024, 0x43); // 会把总量推过配额
  const rejected = await upload(admin, { name: 'over.txt', data: extra });
  eq('Q4 超配额 413', 413, rejected.status);
  eq('Q4 错误码', 'attachment_user_quota', rejected.body && rejected.body.code);
  ok('Q4 中文文案', typeof (rejected.body && rejected.body.message) === 'string' && rejected.body.message.includes('配额'), rejected.body && rejected.body.message);
  eq('Q4 磁盘无新文件', filesBefore, filesIn(dir).length);
  eq('Q4 blob 不增', blobsBefore, blobCount(blobsRoot(userId)));
  const u3 = await usage(admin);
  eq('Q4 用量不变', u2.usage.totalBytes, u3.usage.totalBytes);
  void QUOTA_BYTES;

  // Q5 关闭不拦
  const put2 = await putQuota(admin, { attachmentUserQuotaEnabled: false });
  eq('Q5 关闭配额 200', 200, put2.status);
  const allowed = await upload(admin, { name: 'over.txt', data: extra });
  eq('Q5 关闭后同一文件 201', 201, allowed.status);

  // Q6 权限：普通用户只读
  const created = await fetch(`${BASE}/api/v1/admin/users`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: admin.cookie, 'x-csrf-token': admin.csrf },
    body: JSON.stringify({ username: 'quota-user', password: 'quota-pass-123', displayName: '配额用户', role: 'user' }),
  });
  eq('Q6 建普通用户 201', 201, created.status);
  const normal = await login('quota-user', 'quota-pass-123');
  const nGet = await fetch(`${BASE}/api/v1/instance/attachment-settings`, { headers: { cookie: normal.cookie } });
  const nGetBody = await nGet.json();
  eq('Q6 普通用户 GET 200', 200, nGet.status);
  eq('Q6 普通用户 canEdit=false', false, nGetBody.canEdit);
  const nPut = await putQuota(normal, { attachmentUserQuotaEnabled: true });
  eq('Q6 普通用户 PUT 403', 403, nPut.status);
  const aPut = await putQuota(admin, { attachmentUserQuotaEnabled: true, attachmentUserQuotaGB: QUOTA_GB });
  eq('Q6 管理员 PUT 生效 200', 200, aPut.status);

  // Q7 缩略图字节单列（与配额无关，先关掉免得多出的字节把配额顶满）
  await putQuota(admin, { attachmentUserQuotaEnabled: false });
  const png = await pngBytes();
  const upPng = await upload(admin, { name: 'shot.png', data: png, mime: 'image/png' });
  eq('Q7 上传 PNG 201', 201, upPng.status);
  const pngId = upPng.body.item.id;
  const beforeThumb = await usage(admin);
  const thumbRes = await fetch(`${BASE}/api/v1/attachments/${encodeURIComponent(pngId)}/raw?thumb=1`, { headers: { cookie: admin.cookie } });
  eq('Q7 取缩略图 200', 200, thumbRes.status);
  await thumbRes.arrayBuffer();
  const afterThumb = await usage(admin);
  ok('Q7 生成了缩略图文件', fs.existsSync(thumbsRoot(userId)) && fs.readdirSync(thumbsRoot(userId)).length > 0);
  const thumbBytes = afterThumb.usage.thumbnailBytes - beforeThumb.usage.thumbnailBytes;
  ok('Q7 thumbnailBytes 增加', thumbBytes > 0, `delta=${thumbBytes}`);
  eq('Q7 缩略图不计入 attachmentBytes', beforeThumb.usage.attachmentBytes, afterThumb.usage.attachmentBytes);
  eq(
    'Q7 totalBytes = attachmentBytes + thumbnailBytes',
    afterThumb.usage.attachmentBytes + afterThumb.usage.thumbnailBytes,
    afterThumb.usage.totalBytes,
  );

  if (server) await new Promise((resolve) => server.close(resolve));
  const pass = results.filter((row) => row.pass).length;
  console.log(`\nSUMMARY m82 pass=${pass} fail=${failures} total=${results.length}`);
  if (failures > 0) process.exitCode = 1;
}

main().catch(async (err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
  // 断言中途抛错也要关掉监听，否则进程会一直挂着（跑测试时会像卡死）。
  if (server) await new Promise((resolve) => server.close(resolve));
});
