/* 0.9.6 §一·1：附件内容去重（blob 正本 + 硬链接）与旧数据迁移。
 *
 * 覆盖：
 *   B1 同内容两次上传：两条记录、磁盘两份文件名，但是同一个 inode；blobs 只有 1 份字节。
 *   B2 不同内容：各自一份 blob（count=2），sha256 不同。
 *   B3 blob 区总字节 = 唯一内容之和（去重真的省了空间）。
 *   B4 删掉重复对里的一条：另一条仍可读，blob 仍在（还有引用）。
 *   B5 删掉最后一条引用：blob 进 `.trash`，正本路径消失。
 *   B6 旧数据迁移：没有 blob 的普通文件 + meta.json → 链接到 blob，字节不变。
 *   B7 迁移可重入：done 之后再跑 skipped=true。
 *   B8 迁移自愈：文件丢了但 blob 在 → 重新链回去（healed）。
 *   B9 迁移失败不删旧文件：大小与 meta 不符 → 跳过并记 failure，文件原地不动；
 *      修好后再跑一次能转 done（failed → done 可重试）。
 *   B10 启动接线：boot 时自动迁移，`app.blobMigration` 可等待。
 *   B11 重启后链接照旧：列表、取字节都正常。
 *   B12 附件库（NAS/library）同内容两次上传去重（同一 inode，blob 1 份）。
 *   B13 附件库旧数据迁移 + 可重入 + 按 id 读取。
 *
 * 跑法（cwd = 仓库根）：
 *   node app/test/m81-attachment-dedupe.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-0906-dedupe-${process.pid}`);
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

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const UID = 's81-event';
const PAYLOAD = Buffer.from('同内容 0.9.6 去重 hello\n', 'utf8');
const OTHER = Buffer.from('另一份内容 0.9.6\n', 'utf8');

const calRoot = (userId) => path.join(TMP, 'calendars', userId);
const blobsRoot = (userId) => path.join(calRoot(userId), '.data', 'blobs');
const statePath = (userId) => path.join(calRoot(userId), '.data', 'blobs-migrate.json');
const attachDir = (userId, calendarId, series) => path.join(calRoot(userId), calendarId, 'attachments', series);
const blobPathOf = (userId, hash) => path.join(blobsRoot(userId), hash.slice(0, 2), hash);

function filesIn(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== 'meta.json')
    .map((entry) => path.join(dir, entry.name));
}

function blobFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    for (const name of fs.readdirSync(path.join(root, entry.name))) {
      out.push(path.join(root, entry.name, name));
    }
  }
  return out;
}

function readState(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function legacyFixture(userId, series, { id = `app_${'a'.repeat(16)}`, name = '旧附件.txt', bytes, hash }) {
  const dir = attachDir(userId, 'default', series);
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `${id.slice(-16)}_${name}`;
  fs.writeFileSync(path.join(dir, fileName), bytes);
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
    version: 1,
    objectKey: series,
    items: [{
      id, kind: 'app', name, mime: 'text/plain', bytes: bytes.length, sha256: hash,
      createdAt: new Date().toISOString(),
    }],
  }, null, 2)}\n`, 'utf8');
  return { dir, filePath: path.join(dir, fileName) };
}

let app = null;
let server = null;
let BASE = '';

async function bootApp() {
  app = await createApp(resolveConfig(process.env));
  // 0.9.6：启动时的附件迁移是后台 Promise，测试里等它落定再断言。
  await app.blobMigration;
  server = app.server || http.createServer((req, res) => app.handleRequest(req, res, { gateway: false }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  BASE = `http://127.0.0.1:${server.address().port}`;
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
  const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((s) => s.split(';')[0]).join('; ');
  return { body, cookie, csrf: body.csrf || '' };
}

function icsEvent(uid) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FnCal Test//EN',
    'BEGIN:VEVENT', `UID:${uid}`, 'SUMMARY:去重',
    'DTSTART:20261206T010000Z', 'DTEND:20261206T020000Z',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function writeObject(userId, calendarId, uid, content) {
  const dir = path.join(calRoot(userId), calendarId, 'objects');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${uid}.ics`), content);
}

async function upload(calendarId, uid, { name, data, cookie, csrf }) {
  const res = await fetch(`${BASE}/api/v1/calendars/${calendarId}/events/${encodeURIComponent(uid)}/attachments`, {
    method: 'POST',
    headers: {
      'content-type': 'text/plain',
      'x-fncal-filename': encodeURIComponent(name),
      cookie,
      'x-csrf-token': csrf,
    },
    body: data,
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function main() {
  await bootApp();
  const admin = await login();
  const userId = admin.body.uid;
  writeObject(userId, 'default', UID, icsEvent(UID));

  // B1 同内容两次上传 → 一个 inode、一份 blob
  const up1 = await upload('default', UID, { name: 'same 1.txt', data: PAYLOAD, cookie: admin.cookie, csrf: admin.csrf });
  const up2 = await upload('default', UID, { name: 'same 2.txt', data: PAYLOAD, cookie: admin.cookie, csrf: admin.csrf });
  eq('B1 首次上传 201', 201, up1.status);
  eq('B1 二次上传 201', 201, up2.status);
  const id1 = up1.body.item.id;
  const id2 = up2.body.item.id;
  const sameHash = sha(PAYLOAD);
  eq('B1 两次 sha 相同', sameHash, up2.body.item.sha256);
  const dedupeFiles = filesIn(attachDir(userId, 'default', UID));
  eq('B1 磁盘两条文件名', 2, dedupeFiles.length);
  const inoA = fs.statSync(dedupeFiles[0]).ino;
  const inoB = fs.statSync(dedupeFiles[1]).ino;
  ok('B1 两条是同一个 inode（硬链接）', inoA !== 0 && inoA === inoB, `${inoA}/${inoB}`);
  ok('B1 blob 正本存在', fs.existsSync(blobPathOf(userId, sameHash)));
  eq('B1 blob 区文件数 1', 1, blobFiles(blobsRoot(userId)).length);

  // B2 不同内容 → 两份 blob
  const up3 = await upload('default', UID, { name: 'other.txt', data: OTHER, cookie: admin.cookie, csrf: admin.csrf });
  eq('B2 另一内容 201', 201, up3.status);
  eq('B2 blob 区文件数 2', 2, blobFiles(blobsRoot(userId)).length);

  // B3 blob 区总字节 = 唯一内容之和
  const blobTotal = blobFiles(blobsRoot(userId)).reduce((sum, file) => sum + fs.statSync(file).size, 0);
  eq('B3 blob 区总字节', PAYLOAD.length + OTHER.length, blobTotal);

  // B4 删掉重复对里的一条：另一条仍可读、blob 仍在
  const del1 = await fetch(`${BASE}/api/v1/attachments/${encodeURIComponent(id1)}`, {
    method: 'DELETE', headers: { cookie: admin.cookie, 'x-csrf-token': admin.csrf },
  });
  eq('B4 删除一条 200', 200, del1.status);
  const still = await fetch(`${BASE}/api/v1/attachments/${encodeURIComponent(id2)}`, { headers: { cookie: admin.cookie } });
  const stillBytes = Buffer.from(await still.arrayBuffer());
  eq('B4 另一条仍可读 status', 200, still.status);
  eq('B4 另一条内容一致', PAYLOAD.toString('utf8'), stillBytes.toString('utf8'));
  ok('B4 blob 仍有引用', fs.existsSync(blobPathOf(userId, sameHash)));

  // B5 删掉最后一条：blob 进 .trash
  const del2 = await fetch(`${BASE}/api/v1/attachments/${encodeURIComponent(id2)}`, {
    method: 'DELETE', headers: { cookie: admin.cookie, 'x-csrf-token': admin.csrf },
  });
  eq('B5 删除最后一条 200', 200, del2.status);
  eq('B5 正本已移走', false, fs.existsSync(blobPathOf(userId, sameHash)));
  const trashed = fs.existsSync(path.join(blobsRoot(userId), '.trash'))
    && fs.readdirSync(path.join(blobsRoot(userId), '.trash')).some((name) => name.endsWith(sameHash));
  ok('B5 进了 blob 回收站', trashed);

  // 留一条给重启后验（B11）
  const keep = await upload('default', UID, { name: 'keep.txt', data: OTHER, cookie: admin.cookie, csrf: admin.csrf });
  eq('B10 重启前上传保留文件 201', 201, keep.status);

  // B10 启动接线：关闭后造旧数据，再 boot，等待后台迁移。
  // 0.9.5 → 0.9.6 真实升级时没有迁移状态文件，这里删掉状态模拟首启。
  await closeApp();
  const legacyBytes = Buffer.from('legacy 旧附件 0.9.5\n', 'utf8');
  const legacyHash = sha(legacyBytes);
  const legacy = legacyFixture(userId, 's81-startup', { id: `app_${'b'.repeat(16)}`, name: '启动迁移.txt', bytes: legacyBytes, hash: legacyHash });
  fs.rmSync(statePath(userId), { force: true });
  await bootApp();
  const state = readState(statePath(userId));
  eq('B10 启动迁移 state', 'done', state.state);
  ok('B10 启动迁移扫到条目', state.scanned >= 1, JSON.stringify(state));
  ok('B10 旧文件与 blob 同 inode', fs.statSync(legacy.filePath).ino === fs.statSync(blobPathOf(userId, legacyHash)).ino);
  eq('B10 旧文件字节不变', legacyBytes.toString('utf8'), fs.readFileSync(legacy.filePath, 'utf8'));

  // B11 重启后链接照旧（B2 的 other.txt 与 keep.txt 同内容，所以是 2 条）
  const admin2 = await login();
  const listed = await fetch(`${BASE}/api/v1/calendars/default/events/${encodeURIComponent(UID)}/attachments`, { headers: { cookie: admin2.cookie } });
  const listedBody = await listed.json();
  eq('B11 重启后列表 2 条', 2, (listedBody.items || []).length);
  const keepItem = (listedBody.items || []).find((item) => item.name === 'keep.txt') || {};
  ok('B11 保留文件在列表里', Boolean(keepItem.id), keepItem.id);
  const keepRes = await fetch(`${BASE}/api/v1/attachments/${encodeURIComponent(keepItem.id)}`, { headers: { cookie: admin2.cookie } });
  eq('B11 重启后取字节一致', OTHER.toString('utf8'), Buffer.from(await keepRes.arrayBuffer()).toString('utf8'));

  // B6 旧数据迁移（无 blob 的普通文件）→ 链接
  const oldBytes = Buffer.from('旧附件 B6 内容\n', 'utf8');
  const oldHash = sha(oldBytes);
  const old = legacyFixture(userId, 's81-legacy', { id: `app_${'c'.repeat(16)}`, name: '迁移 B6.txt', bytes: oldBytes, hash: oldHash });
  const m1 = await app.attachmentStore.migrateBlobs({ userId, force: true });
  eq('B6 迁移 state', 'done', m1.state);
  ok('B6 至少链上一条', m1.linked >= 1, JSON.stringify(m1));
  ok('B6 文件与 blob 同 inode', fs.statSync(old.filePath).ino === fs.statSync(blobPathOf(userId, oldHash)).ino);
  eq('B6 字节不变', oldBytes.toString('utf8'), fs.readFileSync(old.filePath, 'utf8'));

  // B7 可重入：done 之后不再扫
  const m2 = await app.attachmentStore.migrateBlobs({ userId });
  eq('B7 第二次 skipped', true, Boolean(m2.skipped));

  // B8 自愈：文件丢了但 blob 在 → 重新链
  fs.rmSync(old.filePath);
  const m3 = await app.attachmentStore.migrateBlobs({ userId, force: true });
  eq('B8 自愈 state', 'done', m3.state);
  ok('B8 healed 计数', m3.healed >= 1, JSON.stringify(m3));
  ok('B8 文件回来了', fs.existsSync(old.filePath));
  ok('B8 回来仍是同一 inode', fs.statSync(old.filePath).ino === fs.statSync(blobPathOf(userId, oldHash)).ino);

  // B9 失败不删旧文件：大小与 meta 不符 → 跳过；修好后可转 done
  const brokenSeries = 's81-broken';
  const brokenDir = attachDir(userId, 'default', brokenSeries);
  fs.mkdirSync(path.join(brokenDir, `dddddddddddddddd_broken.txt`), { recursive: true });
  fs.writeFileSync(path.join(brokenDir, 'meta.json'), `${JSON.stringify({
    version: 1, objectKey: brokenSeries,
    items: [{
      id: `app_${'d'.repeat(16)}`, kind: 'app', name: 'broken.txt', mime: 'text/plain',
      bytes: 999, sha256: sha(Buffer.from('不存在的字节')), createdAt: new Date().toISOString(),
    }],
  }, null, 2)}\n`, 'utf8');
  const m4 = await app.attachmentStore.migrateBlobs({ userId, force: true });
  eq('B9 失败 state=failed', 'failed', m4.state);
  ok('B9 failures 计数', m4.failures >= 1, JSON.stringify(m4));
  ok('B9 旧文件原地未动', fs.statSync(path.join(brokenDir, 'dddddddddddddddd_broken.txt')).isDirectory());
  fs.rmSync(path.join(brokenDir, 'dddddddddddddddd_broken.txt'), { recursive: true, force: true });
  fs.rmSync(path.join(brokenDir, 'meta.json'));
  const m5 = await app.attachmentStore.migrateBlobs({ userId, force: true });
  eq('B9 修好后转 done', 'done', m5.state);

  // B12 附件库（NAS）去重：同内容两次 → 同一 inode、一份 blob
  const nasStore = app.nasAttachmentStore;
  const nasRoot = path.join(TMP, 'nas-lib');
  fs.mkdirSync(nasRoot, { recursive: true });
  const nasPayload = Buffer.from('NAS 附件库去重 0.9.6\n', 'utf8');
  const nasHash = sha(nasPayload);
  const t1 = await nasStore.tempFileFor(nasRoot);
  fs.writeFileSync(t1, nasPayload);
  const n1 = await nasStore.addAttachment({
    root: nasRoot, userId, objectKey: 's81-nas', date: '2026-12-06', calendarId: 'default', calendarName: '我的日历', name: 'n1.txt', tempPath: t1,
  });
  const t2 = await nasStore.tempFileFor(nasRoot);
  fs.writeFileSync(t2, nasPayload);
  const n2 = await nasStore.addAttachment({
    root: nasRoot, userId, objectKey: 's81-nas', date: '2026-12-06', calendarId: 'default', calendarName: '我的日历', name: 'n2.txt', tempPath: t2,
  });
  eq('B12 库附件 sha 一致', nasHash, n2.sha256);
  ok('B12 库两条不同文件名', n1.name !== n2.name, `${n1.name}/${n2.name}`);
  // 0.9.18 N6 + 0.9.30 A：NAS 新布局 `<根>/<userId>/<日历id>/<事件目录>`（A 批次加了 userId 层）。
  const nasDir = path.join(nasRoot, userId, 'default', 's81-nas');
  const nasIno1 = fs.statSync(path.join(nasDir, 'n1.txt')).ino;
  const nasIno2 = fs.statSync(path.join(nasDir, 'n2.txt')).ino;
  ok('B12 库两条同一 inode', nasIno1 !== 0 && nasIno1 === nasIno2, `${nasIno1}/${nasIno2}`);
  eq('B12 库 blob 一份', 1, blobFiles(path.join(nasRoot, '.fncal', 'blobs')).length);

  // B13 库旧数据迁移 + 可重入 + 按 id 读取
  const nasLegacyDir = path.join(nasRoot, '2026-12-07', 'default');
  fs.mkdirSync(nasLegacyDir, { recursive: true });
  const nasLegacyBytes = Buffer.from('NAS 旧附件 B13\n', 'utf8');
  const nasLegacyHash = sha(nasLegacyBytes);
  const nasLegacyId = `lib_${'e'.repeat(16)}`;
  fs.writeFileSync(path.join(nasLegacyDir, 'old-nas.txt'), nasLegacyBytes);
  fs.writeFileSync(path.join(nasLegacyDir, 'meta.json'), `${JSON.stringify({
    version: 1,
    relDir: '2026-12-07/default',
    calendarId: 'default',
    calendarName: '我的日历',
    entries: {
      's81-nas-old': [{
        id: nasLegacyId, kind: 'library', name: 'old-nas.txt', file: 'old-nas.txt',
        mime: 'text/plain', bytes: nasLegacyBytes.length, sha256: nasLegacyHash,
        createdAt: new Date().toISOString(),
      }],
    },
  }, null, 2)}\n`, 'utf8');
  const nm1 = await nasStore.migrateBlobs({ root: nasRoot, force: true });
  eq('B13 库迁移 state（0.9.19 O3：旧日期目录不再迁移）', 'done', nm1.state);
  eq('B13 库旧日期目录不迁移', 0, nm1.linked || 0);
  ok('B13 库旧文件未生成 blob',
    !fs.existsSync(path.join(nasRoot, '.fncal', 'blobs', nasLegacyHash.slice(0, 2), nasLegacyHash)));
  const legacyCounts = await nasStore.legacyStats({ root: nasRoot });
  ok('B13 旧布局只统计不读取', legacyCounts.dirs >= 1 && legacyCounts.files >= 1, JSON.stringify(legacyCounts));
  let legacyFound = null;
  try {
    legacyFound = await nasStore.readAttachment({ root: nasRoot, userId, attachmentId: nasLegacyId });
  } catch {
    legacyFound = null;
  }
  eq('B13 旧布局 id 不再可读', null, legacyFound);

  await closeApp();
  console.log(`SUMMARY m81-attachment-dedupe pass=${results.length - failures} fail=${failures} total=${results.length}`);
  if (failures) process.exitCode = 1;
}

await main();
