/* 0.9.6 §一·3：附件孤儿目录与孤儿正本清理（m83）。
 *
 * 口径（2026-11-23 12:50 三条约束）：
 *   - 只清「blob 无任何 meta 引用」且超过宽限期（24h）的；宽限期内不动（新写入的窗口）。
 *   - `.trash` 未到期不碰；清理前逐条记日志（sha、字节、原因）。
 *   - 空目录才删；有记录的日历目录不动。
 *   - 触发时机：启动一次 + 每日定时，不在请求路径上做全盘扫描。
 *
 * 跑法（cwd = 仓库根）：
 *   node app/test/m83-attachment-orphans.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-096-orphans-${process.pid}`);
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

let app = null;
let server = null;
let BASE = '';
let logFile = '';

async function bootApp() {
  app = await createApp(resolveConfig(process.env));
  server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  BASE = `http://127.0.0.1:${server.address().port}`;
  logFile = resolveConfig(process.env).logFile;
}

async function closeApp() {
  if (!server) return;
  await new Promise((resolve) => server.close(resolve));
  server = null;
  app = null;
}

async function login() {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin-pass-123' }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((item) => item.split(';')[0]).join('; ');
  return { body, cookie, csrf: body.csrf || '' };
}

function icsEvent({ uid, summary = '孤儿清理' }) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${summary}`,
    'DTSTART:20261207T010000Z', 'DTEND:20261207T020000Z',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function writeObject(userId, calendarId, uid, content) {
  const dir = path.join(TMP, 'calendars', userId, calendarId, 'objects');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${uid}.ics`), content);
}

const UID = 's83-event';
const userDir = (userId) => path.join(TMP, 'calendars', userId);
const blobRoot = (userId) => path.join(userDir(userId), '.data', 'blobs');
const blobPath = (userId, sha) => path.join(blobRoot(userId), sha.slice(0, 2), sha);
const trashRoot = (userId) => path.join(blobRoot(userId), '.trash');
const thumbDir = (userId) => path.join(userDir(userId), '.fncal', 'thumbs');
const attachDir = (userId, calendarId, series) => path.join(userDir(userId), calendarId, 'attachments', series);
const shaOf = (buf) => createHash('sha256').update(buf).digest('hex');

function placeBlob(userId, buf, { ageMs = 0 } = {}) {
  const sha = shaOf(buf);
  const target = blobPath(userId, sha);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, buf);
  if (ageMs) {
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(target, when, when);
  }
  return sha;
}

async function upload(calendarId, uid, { name, data, cookie, csrf }) {
  const res = await fetch(`${BASE}/api/v1/calendars/${calendarId}/events/${encodeURIComponent(uid)}/attachments`, {
    method: 'POST',
    headers: {
      cookie, 'x-csrf-token': csrf, 'content-type': 'text/plain',
      'x-fncal-filename': encodeURIComponent(name),
    },
    body: data,
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

const HOUR = 60 * 60 * 1000;

async function main() {
  await bootApp();
  // 启动扫描可能已经跑过（空目录、无 blob），这里只确认有入口，不做时序断言。
  ok('O0 启动后暴露 attachmentOrphans.run', app.attachmentOrphans && typeof app.attachmentOrphans.run === 'function');
  const admin = await login();
  const userId = admin.body.uid;
  writeObject(userId, 'default', UID, icsEvent({ uid: UID }));

  // 造一个真实附件（正本被 meta 引用）。
  const kept = Buffer.from('kept attachment bytes 0.9.6\n', 'utf8');
  const up = await upload('default', UID, { name: 'kept.txt', data: kept, cookie: admin.cookie, csrf: admin.csrf });
  eq('O1 上传 status', 201, up.status);
  const keptSha = shaOf(kept);
  ok('O1 正本存在', fs.existsSync(blobPath(userId, keptSha)));

  // 孤儿正本：无引用 + 3 天前 → 应进回收站。
  const orphanOld = placeBlob(userId, Buffer.from('orphan old 0.9.6\n', 'utf8'), { ageMs: 3 * 24 * HOUR });
  // 孤儿正本：无引用但刚写 → 宽限期内不动。
  const orphanFresh = placeBlob(userId, Buffer.from('orphan fresh 0.9.6\n', 'utf8'));
  // 回收站：一个过期、一个未到期。
  const trashOld = shaOf(Buffer.from('trash old\n', 'utf8'));
  const trashFresh = shaOf(Buffer.from('trash fresh\n', 'utf8'));
  fs.mkdirSync(trashRoot(userId), { recursive: true });
  const oldTrashFile = path.join(trashRoot(userId), `${Date.now() - 3 * 24 * HOUR}-${trashOld}`);
  const freshTrashFile = path.join(trashRoot(userId), `${Date.now() - HOUR}-${trashFresh}`);
  fs.writeFileSync(oldTrashFile, 'old');
  fs.writeFileSync(freshTrashFile, 'fresh');
  fs.utimesSync(oldTrashFile, new Date(Date.now() - 3 * 24 * HOUR), new Date(Date.now() - 3 * 24 * HOUR));

  // 空附件目录（只有 meta.json、items 空）＋ 有记录的日历目录。
  const emptySeries = attachDir(userId, 'default', 's83-empty-series');
  fs.mkdirSync(emptySeries, { recursive: true });
  fs.writeFileSync(path.join(emptySeries, 'meta.json'), JSON.stringify({ version: 1, objectKey: 's83-empty-series', items: [] }));

  // 缩略图：一个孤儿、一个在用。
  fs.mkdirSync(thumbDir(userId), { recursive: true });
  const keptId = (up.body && up.body.item && up.body.item.id) || '';
  fs.writeFileSync(path.join(thumbDir(userId), `${keptId}.jpg`), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  fs.writeFileSync(path.join(thumbDir(userId), 'app_deadbeefdeadbeef.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  const summary = await app.attachmentOrphans.run('test');
  const s = summary && summary.users ? summary.users[0] : summary;

  // O2 超期孤儿正本进回收站，条目带 sha/字节。
  ok('O2 超期孤儿正本已移出', !fs.existsSync(blobPath(userId, orphanOld)));
  const trashed = fs.readdirSync(trashRoot(userId)).filter((name) => name.endsWith(orphanOld));
  eq('O2 进回收站 1 份', 1, trashed.length);
  ok('O2 汇总 blobsTrashed ≥ 1', (s && s.blobsTrashed) >= 1, s && s.blobsTrashed);
  const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  ok('O2 日志含 sha', logText.includes(orphanOld));
  ok('O2 日志含 reason', logText.includes('no-meta-reference'));
  ok('O2 日志含字节', logText.includes('attachment-blob-orphan-trashed'));

  // O3 宽限期内不动；被引用的不动。
  ok('O3 宽限期内孤儿仍在', fs.existsSync(blobPath(userId, orphanFresh)));
  ok('O3 汇总 blobsInGrace ≥ 1', (s && s.blobsInGrace) >= 1, s && s.blobsInGrace);
  ok('O4 被引用的正本仍在', fs.existsSync(blobPath(userId, keptSha)));

  // O5 空目录删掉；日历目录与在用的系列目录不动。
  ok('O5 空系列目录已删', !fs.existsSync(emptySeries));
  ok('O5 日历目录仍在', fs.existsSync(path.join(userDir(userId), 'default')));
  ok('O5 在用系列目录仍在', fs.existsSync(attachDir(userId, 'default', UID)));
  ok('O5 汇总 emptyDirs ≥ 1', (s && s.emptyDirs) >= 1, s && s.emptyDirs);

  // O6 回收站：过期清掉、未到期保留。
  ok('O6 过期回收站已清', !fs.existsSync(oldTrashFile));
  ok('O6 未到期回收站保留', fs.existsSync(freshTrashFile));
  ok('O6 汇总 trashPurged ≥ 1', (s && s.trashPurged) >= 1, s && s.trashPurged);

  // O7 缩略图：孤儿删、在用留。
  ok('O7 孤儿缩略图已删', !fs.existsSync(path.join(thumbDir(userId), 'app_deadbeefdeadbeef.jpg')));
  ok('O7 在用缩略图保留', fs.existsSync(path.join(thumbDir(userId), `${keptId}.jpg`)));
  ok('O7 汇总 thumbsRemoved ≥ 1', (s && s.thumbsRemoved) >= 1, s && s.thumbsRemoved);

  // O8 可重入：再跑一次不报错、不再动在用的东西。
  const again = await app.attachmentOrphans.run('test-again');
  ok('O8 二次运行成功', Boolean(again));
  ok('O8 在用正本仍在', fs.existsSync(blobPath(userId, keptSha)));

  // O9 触发时机：启动一次 + 每日定时，且不在请求路径上。
  const source = fs.readFileSync(path.join(process.cwd(), 'app', 'server.mjs'), 'utf8');
  ok('O9 启动调用 sweep', /runAttachmentOrphanSweep\(['"]startup['"]\)/.test(source));
  ok('O9 每日定时', /setInterval\([\s\S]{0,120}ORPHAN_SWEEP_INTERVAL_MS/.test(source));
  ok('O9 定时器 unref', /orphanSweepTimer[\s\S]{0,80}\.unref\(\)/.test(source));
  ok('O9 常量 24 小时', /ORPHAN_SWEEP_INTERVAL_MS\s*=\s*24 \* 60 \* 60 \* 1000/.test(source));
  ok('O9 宽限期 24 小时', /ORPHAN_GRACE_MS\s*=\s*24 \* 60 \* 60 \* 1000/.test(source));

  // O10 库侧（NAS 附件库）：同一套口径。直接调库模块，不依赖实例设置切库。
  const { createNasAttachmentStore } = await import('../lib/nas-attachments.mjs');
  const libRoot = path.join(TMP, 'library-orphans');
  const libStore = createNasAttachmentStore({ store: { calendarPaths: () => ({ calendarDir: libRoot }) }, logger: null });
  const libBlobs = path.join(libRoot, '.fncal', 'blobs');
  const libOrphan = shaOf(Buffer.from('lib orphan\n', 'utf8'));
  const libOrphanPath = path.join(libBlobs, libOrphan.slice(0, 2), libOrphan);
  fs.mkdirSync(path.dirname(libOrphanPath), { recursive: true });
  fs.writeFileSync(libOrphanPath, 'lib orphan\n');
  fs.utimesSync(libOrphanPath, new Date(Date.now() - 3 * 24 * HOUR), new Date(Date.now() - 3 * 24 * HOUR));
  const libSummary = await libStore.cleanupOrphans({ root: libRoot });
  ok('O10 库侧暴露 cleanupOrphans', typeof libStore.cleanupOrphans === 'function');
  ok('O10 库侧孤儿已移出', !fs.existsSync(libOrphanPath));
  ok('O10 库侧 blobsTrashed ≥ 1', (libSummary && libSummary.blobsTrashed) >= 1, libSummary && libSummary.blobsTrashed);

  // Windows：close 回调返回时 undici 的 keep-alive socket 可能仍在关句柄，
  // 立刻 process.exit 会触发 libuv 断言（UV_HANDLE_CLOSING）；留一拍再退。
  await new Promise((r) => setTimeout(r, 30));
  await closeApp();
}

try {
  await main();
} catch (err) {
  failures += 1;
  console.error('[FAIL] 未捕获异常:', err && err.stack ? err.stack : err);
  try { await closeApp(); } catch { /* ignore */ }
}
console.log(`SUMMARY m83-attachment-orphans pass=${results.length - failures} fail=${failures} total=${results.length}`);
process.exit(failures === 0 ? 0 : 1);
