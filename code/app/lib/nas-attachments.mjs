// 0.9.1 · E 项：FnCal 自己的附件库放到 NAS 文件夹（可写）。
//
// 与 D 项（只读浏览别人的文件夹，lib/folder-attachments.mjs）是两件事：
//
//   - 应用文件夹模式（默认，0.9.0 行为）：`<数据目录>/<userId>/<calendarId>/attachments/...`
//   - NAS 模式（E，0.9.30 A 起按用户分目录）：`<attachmentRoot>/<userId>/<日历id>/<事件目录>/`
//     （0.9.18 N6 起按事件 id 分层，与「应用文件夹」同一套结构；日历改名不迁移目录）
//       meta.json   { version, relDir, calendarId, calendarName, userId, userName, entries: { ... } }
//       <原名>      原始字节；重名加 ` (2)`
//     0.9.18 之前的旧布局 `<attachmentRoot>/<YYYY-MM-DD>/<日历id>/`：0.9.19 O3 起
//     不再读取，也不再参与迁移；旧目录只由设置页统计条数提示用户自行处理。
//
// 规则（任务书 §三·七 E）：
//   - `settings.attachmentStorage` = 'app' | 'library'，`settings.attachmentRoot` 是
//     允许根目录之一（folderRoots）；选 NAS 时保存前做读写测试；
//   - 每个 objectKey 的附件归属记在共享目录的 meta.json 里，删一条日程只删它名下；
//   - NAS 模式不设 20 MB / 100 MB / 10 个上限，只留单文件 4 GiB 与磁盘不足；
//   - 删除进 `<root>/.fncal/trash/<时间戳>/`，保留 24 小时；
//   - NAS 附件随 FnCal 备份一起收集（0.9.2 起），.ics 导出仍不含附件；
//   - 目录被用户改走：报 `attachment_missing`（410），不重建、不删记录。

import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

import {
  safeAttachmentName,
  sniffAttachmentType,
  resolveAttachmentType,
  dirNameOf,
} from './attachments.mjs';
import { authorisationEnabled, authorisedRoots } from './trim-acl.mjs';
import { folderAccess, folderRootsOf, resolveInsideRoots } from './folders.mjs';
import { bareAttachmentId, prefixedId } from './attachment-limits.mjs';
import { createBlobStore, isSha256 } from './attachment-blobs.mjs';
import { sameOrInside, safeResolve } from './attachment-privacy.mjs';

// 用户 2026-11-20：NAS 附件库取消单文件硬上限，只留磁盘剩余检查（`ATTACHMENT_FREE_RESERVE`）。
export const NAS_ATTACHMENT_LIMITS = Object.freeze({
  maxFileBytes: null,
  maxPerEvent: Number.POSITIVE_INFINITY,
  maxEventBytes: Number.POSITIVE_INFINITY,
});

export const NAS_TRASH_DIR = '.fncal/trash';
export const NAS_TMP_DIR = '.fncal/tmp';
export const NAS_TRASH_TTL_MS = 24 * 60 * 60 * 1000;
/** 写入前要求的剩余空间余量：剩余 < 文件大小 + 100 MB 时报 attachment_no_space。 */
export const ATTACHMENT_FREE_RESERVE = 100 * 1024 * 1024;

/** 目录所在卷的剩余字节；平台不支持 statfs 时回 null（不阻断写入）。 */
async function freeBytesOf(dir) {
  if (typeof fs.statfs !== 'function') return null;
  try {
    const stats = await fs.statfs(dir);
    const bsize = Number(stats.bsize) || Number(stats.frsize) || 0;
    const bavail = Number(stats.bavail);
    if (!bsize || !Number.isFinite(bavail)) return null;
    return bsize * bavail;
  } catch {
    return null;
  }
}

const META_NAME = 'meta.json';
const META_VERSION = 1;
// 0.9.19 O3：旧日期目录只用于设置页统计，不再用于任何读取路径。
const LEGACY_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// F.3：兼容带前缀的新 id 与无前缀的旧 id。
const ATTACHMENT_ID_RE = /^(?:app_|lib_|lnk_)?[0-9a-f]{16}$/;
const MEDIA_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.pdf', '.txt',
  '.mp4', '.webm', '.mov', '.m4v'];

function nasError(code, status, message) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

export function isAttachmentId(value) {
  return ATTACHMENT_ID_RE.test(String(value || ''));
}

/** 目录名里的非法字符换成 `_`（Windows/Linux 都能建）。 */
export function safeDirName(value, fallback = '未命名') {
  const raw = String(value == null ? '' : value).trim();
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim();
  return (cleaned || fallback).slice(0, 60);
}

/** DTSTART 的日期（事件本地日期，取日期数字本身）。 */
export function startDateOfIcs(content) {
  const match = /\nDTSTART[^:\r\n]*:(\d{4})(\d{2})(\d{2})/.exec(String(content || ''));
  if (!match) return '';
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/** 系列某一次：按该次开始时间在事件时区里的日期。 */
export function occurrenceDateOf(ms, zone) {
  const date = new Date(Number(ms));
  if (!Number.isFinite(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone || 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function timeZoneOfIcs(content) {
  const match = /\nDTSTART[^:\r\n]*;TZID=([^:\r\n;]+)/.exec(String(content || ''));
  return match ? match[1].trim() : '';
}

/**
 * 当前附件存放位置：`{mode:'app'|'library', root}`。NAS 模式下 root 必须是允许根
 * 目录里的真实路径；不可用抛 409 `attachment_storage_unavailable`。
 */
export async function attachmentStorageOf(settings, options = {}) {
  const raw = settings && typeof settings === 'object' ? settings : {};
  const mode = raw.attachmentStorage === 'library' ? 'library' : 'app';
  if (mode === 'app') return { mode, root: '' };
  const configured = typeof raw.attachmentRoot === 'string' ? raw.attachmentRoot.trim() : '';
  if (!configured) throw nasError('attachment_storage_unavailable', 409, '附件存放位置未设置');
  // 0.9.1（F.4B）：存放位置是实例级设置，不含 folderRoots。允许根取调用方传入的
  // 列表，否则 fnOS 授权根；两者都没有（本地开发/未启用授权）时只要求路径本身可解析。
  let roots = Array.isArray(options.roots) ? options.roots.filter(Boolean) : [];
  if (!roots.length) roots = folderRootsOf(raw);
  if (!roots.length) {
    roots = authorisedRoots()
      .map((item) => (typeof item === 'string' ? item : item && item.path))
      .filter(Boolean);
  }
  try {
    if (roots.length) {
      const located = await resolveInsideRoots(configured, roots);
      return { mode, root: located.real };
    }
    const real = await fs.realpath(path.resolve(configured));
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) throw new Error('not a directory');
    return { mode, root: real };
  } catch (err) {
    throw nasError('attachment_storage_unavailable', 409, '附件存放文件夹不可用');
  }
}

/** 读写测试：在本目录建临时文件再删；只用于设置保存与测试接口。 */
export async function testAttachmentRoot(root, options = {}) {
  const dir = path.join(root, NAS_TMP_DIR);
  const probe = path.join(dir, `probe-${process.pid}-${Date.now()}.tmp`);
  let wrote = false;
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(probe, 'fncal');
    await fs.unlink(probe);
    wrote = true;
  } catch {
    wrote = false;
  }
  // 任务书 §3.2.1：ACL 判权 + 真实写入两条；ACL 拿不到时「未确认」，不默认可写。
  const access = await folderAccess(root, options.uid == null ? null : options.uid);
  const writable = wrote && access.writable !== false;
  return {
    ok: writable,
    writable,
    readable: access.readable,
    degraded: access.degraded,
    reason: access.reason,
    message: writable ? '可读写' : access.message || '文件夹不可写',
  };
}

function withLock(map, key, fn) {
  const previous = map.get(key) || Promise.resolve();
  const next = previous.then(fn, fn);
  map.set(key, next.catch(() => {}));
  return next;
}

export function createNasAttachmentStore({ store, logger = null }) {
  const locks = new Map();
  const locateCache = new Map();
  // 0.9.6 §一·1：NAS 附件库也按内容寻址——正本在 `<root>/.fncal/blobs`，
  // 每个附件是它的一条硬链接；共享盘不支持硬链接时退回复制（语义不变，只是不省空间）。
  const blobStores = new Map();

  function blobStoreFor(root) {
    const key = path.resolve(String(root));
    let blobs = blobStores.get(key);
    if (!blobs) {
      blobs = createBlobStore({ root: path.join(key, '.fncal', 'blobs'), logger });
      blobStores.set(key, blobs);
    }
    return blobs;
  }

  function logEvent(event, detail = {}) {
    if (logger && typeof logger.event === 'function') logger.event(event, detail);
  }

  function cacheKey(userId, id) {
    return `${userId}/${id}`;
  }

  function safeCalendarDir(calendarId) {
    const id = String(calendarId || '').trim();
    if (!id) throw nasError('attachment_calendar_invalid', 400, '日历 id 不合法');
    return safeDirName(id, 'cal');
  }

  /**
   * 0.9.18 N6：按事件 id 分层的旧布局 `<root>/<日历id>/<事件目录>`（0.9.30 A 之前写入）。
   * 0.9.30 A 起新写入走 `userEventDirOf`；这里保留只读兼容，迁移前的老数据仍能读到。
   */
  function eventDirOf(root, calendarId, objectKey) {
    return path.join(root, safeCalendarDir(calendarId), dirNameOf(String(objectKey || '')));
  }

  function eventRelDirOf(calendarId, objectKey) {
    return `${safeCalendarDir(calendarId)}/${dirNameOf(String(objectKey || ''))}`;
  }

  /** 用户目录名：只认不可改的 userId（改名不影响路径），空值直接报错，不落到库根。 */
  function safeUserDir(userId) {
    const id = String(userId || '').trim();
    if (!id) throw nasError('attachment_user_invalid', 400, '缺少用户标识');
    return safeDirName(id, 'user');
  }

  /**
   * 0.9.30 A：按用户分目录的新布局 `<root>/<userId>/<日历id>/<事件目录>`。
   * 用户裁定：目录名用不可改的 userId；显示名只写进 meta，不改路径。
   */
  function userEventDirOf(root, userId, calendarId, objectKey) {
    return path.join(root, safeUserDir(userId), safeCalendarDir(calendarId), dirNameOf(String(objectKey || '')));
  }

  function userEventRelDirOf(userId, calendarId, objectKey) {
    return `${safeUserDir(userId)}/${safeCalendarDir(calendarId)}/${dirNameOf(String(objectKey || ''))}`;
  }

  async function subDirs(dir) {
    try {
      const rows = await fs.readdir(dir, { withFileTypes: true });
      return rows.filter((row) => row.isDirectory() && !row.name.startsWith('.')).map((row) => row.name);
    } catch {
      return [];
    }
  }

  /**
   * 统一遍历库根下的附件目录（0.9.30 A）：
   *   - 新布局 `<root>/<userId>/<日历id>/<事件目录>/`，`userId` 取目录名；
   *   - 旧布局 `<root>/<日历id>/<事件目录>/`，只读兼容，`userId` 记空串，
   *     归属由 meta.calendarId 是否属于请求用户判定（见 `locate`）。
   * 0.9.19 O3：旧的 `<root>/<YYYY-MM-DD>/<日历id>/` 仍不扫描。
   * `layout` 与 `date` 字段保留给既有调用方，值固定为 `'event'` 与 `''`。
   */
  async function layoutDirs(root) {
    const out = [];
    let tops = [];
    try {
      tops = await fs.readdir(root, { withFileTypes: true });
    } catch {
      return out;
    }
    const hasMeta = async (dir) => {
      try {
        const stat = await fs.lstat(path.join(dir, META_NAME));
        return stat.isFile();
      } catch {
        return false;
      }
    };
    for (const top of tops) {
      if (!top.isDirectory() || top.name.startsWith('.') || LEGACY_DATE_RE.test(top.name)) continue;
      const topPath = path.join(root, top.name);
      const children = await subDirs(topPath);
      if (!children.length) continue;
      // 旧布局：`<日历id>/<事件目录>/meta.json`。
      let legacyCount = 0;
      for (const child of children) {
        if (!(await hasMeta(path.join(topPath, child)))) continue;
        legacyCount += 1;
        out.push({
          dir: path.join(topPath, child),
          relDir: `${top.name}/${child}`,
          layout: 'event',
          date: '',
          calendarIdFromPath: top.name,
          userId: '',
        });
      }
      if (legacyCount) continue;
      // 新布局：`<userId>/<日历id>/<事件目录>/meta.json`。
      for (const cal of children) {
        const calPath = path.join(topPath, cal);
        for (const eventName of await subDirs(calPath)) {
          if (!(await hasMeta(path.join(calPath, eventName)))) continue;
          out.push({
            dir: path.join(calPath, eventName),
            relDir: `${top.name}/${cal}/${eventName}`,
            layout: 'event',
            date: '',
            calendarIdFromPath: cal,
            userId: top.name,
          });
        }
      }
    }
    return out;
  }

  /**
   * 0.9.19 O3：只读统计旧日期布局 `<root>/<YYYY-MM-DD>/<日历id>/`。
   * 只数目录与文件名，不读附件内容、不建缓存；供设置页提示用户自行处理。
   * `files` 不计 `meta.json` 与隐藏文件。
   */
  async function legacyStats({ root }) {
    const out = { dirs: 0, files: 0 };
    if (!root) return out;
    let tops = [];
    try {
      tops = await fs.readdir(root, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const top of tops) {
      if (!top.isDirectory() || !LEGACY_DATE_RE.test(top.name)) continue;
      out.dirs += 1;
      for (const cal of await subDirs(path.join(root, top.name))) {
        let rows = [];
        try {
          rows = await fs.readdir(path.join(root, top.name, cal), { withFileTypes: true });
        } catch {
          continue;
        }
        for (const row of rows) {
          if (!row.isFile() || row.name.startsWith('.') || row.name === META_NAME) continue;
          out.files += 1;
        }
      }
    }
    return out;
  }

  async function readMeta(dir) {
    try {
      const text = await fs.readFile(path.join(dir, META_NAME), 'utf8');
      const parsed = JSON.parse(text);
      const entries = parsed && typeof parsed.entries === 'object' && parsed.entries ? parsed.entries : {};
      const clean = {};
      for (const [objectKey, items] of Object.entries(entries)) {
        if (!Array.isArray(items)) continue;
        clean[objectKey] = items.filter((item) => item
          && typeof item.id === 'string' && ATTACHMENT_ID_RE.test(item.id)
          && typeof item.name === 'string'
          && typeof item.file === 'string'
          && typeof item.mime === 'string'
          && Number.isFinite(item.bytes));
      }
      return {
        version: META_VERSION,
        entries: clean,
        relDir: typeof parsed.relDir === 'string' ? parsed.relDir : '',
        calendarId: typeof parsed.calendarId === 'string' ? parsed.calendarId : '',
        calendarName: typeof parsed.calendarName === 'string' ? parsed.calendarName : '',
        // 0.9.30 A：目录名用不可改的 userId；显示名只写 meta。
        userId: typeof parsed.userId === 'string' ? parsed.userId : '',
        userName: typeof parsed.userName === 'string' ? parsed.userName : '',
      };
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { version: META_VERSION, entries: {} };
      logEvent('nas-attachment-meta-unreadable', { dir, message: err && err.message });
      return { version: META_VERSION, entries: {} };
    }
  }

  async function writeMeta(dir, meta) {
    const target = path.join(dir, META_NAME);
    const tmp = `${target}.tmp`;
    const payload = JSON.stringify({
      version: META_VERSION,
      relDir: meta.relDir || '',
      calendarId: meta.calendarId || '',
      calendarName: meta.calendarName || '',
      userId: meta.userId || '',
      userName: meta.userName || '',
      entries: meta.entries,
    }, null, 2);
    await fs.writeFile(tmp, payload, 'utf8');
    await fs.rename(tmp, target);
  }

  function itemView(item) {
    return {
      id: item.id,
      name: item.name,
      mime: item.mime,
      bytes: item.bytes,
      sha256: item.sha256,
      createdAt: item.createdAt,
      storage: 'library',
      readOnly: false,
    };
  }

  async function listAttachments({ root, userId, objectKey, date, calendarId, relDir, calendarName = '' }) {
    const key = String(objectKey || '');
    // 0.9.30 A：新布局按用户分目录；旧布局只读兼容（同一日历 id 只属于一个用户）。
    const dirs = [];
    if (relDir) {
      const first = String(relDir).split(/[\\/]/)[0];
      // 0.9.19 O3：调用方传旧日期 relDir 时也不再读。
      // 0.9.30 A：relDir 必须在库根内，且不能指向别人目录（仅作只读回退）。
      const candidate = safeResolve(path.join(root, String(relDir)));
      if (!LEGACY_DATE_RE.test(first) && sameOrInside(candidate, root)) dirs.push(candidate);
    }
    if (calendarId && userId) dirs.push(userEventDirOf(root, userId, calendarId, key));
    if (calendarId) dirs.push(eventDirOf(root, calendarId, key));
    const visited = new Set();
    const items = [];
    const seenIds = new Set();
    let chosenDir = '';
    let chosenMeta = null;
    for (const dir of dirs) {
      if (visited.has(dir)) continue;
      visited.add(dir);
      const meta = await readMeta(dir);
      const list = meta.entries[key] || [];
      if (!list.length) continue;
      if (!chosenDir) {
        chosenDir = dir;
        chosenMeta = meta;
      }
      for (const item of list) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        items.push(itemView(item));
      }
    }
    if (!chosenDir) {
      chosenDir = relDir
        ? safeResolve(path.join(root, String(relDir)))
        : (userId ? userEventDirOf(root, userId, calendarId, key) : eventDirOf(root, calendarId, key));
    }
    const totalBytes = items.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);
    const relDirOut = (chosenMeta && chosenMeta.relDir)
      || relDir
      || (chosenDir ? path.relative(root, chosenDir).split(path.sep).join('/') : '');
    return {
      items,
      totalBytes,
      limits: { ...NAS_ATTACHMENT_LIMITS },
      objectKey: key,
      storage: 'library',
      dir: chosenDir,
      relDir: relDirOut,
      calendarId: (chosenMeta && chosenMeta.calendarId) || String(calendarId || ''),
      calendarName: (chosenMeta && chosenMeta.calendarName) || String(calendarName || ''),
    };
  }

  /** 上传前先建临时文件（必须与目标同盘，rename 才是原子的）。 */
  async function tempFileFor(root) {
    const dir = path.join(root, NAS_TMP_DIR);
    await fs.mkdir(dir, { recursive: true });
    return path.join(dir, `upload-${randomBytes(8).toString('hex')}.part`);
  }

  /** 同名去重：同一实例内 `photo.png` → `photo-1.png`、`photo-2.png`。 */
  function dedupeName(name, used) {
    if (!used.has(name)) return name;
    const ext = path.extname(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    for (let index = 1; index < 999; index += 1) {
      const candidate = `${stem}-${index}${ext}`;
      if (!used.has(candidate)) return candidate;
    }
    return `${stem}-${randomBytes(3).toString('hex')}${ext}`;
  }

  async function addAttachment({
    root, userId, userName = '', objectKey, date, calendarId, calendarName = '', name, tempPath,
  }) {
    // 0.9.19 O3：不在日期桶里写；0.9.30 A：按用户分目录写入。
    const dir = userEventDirOf(root, userId, calendarId, objectKey);
    const lockKey = `${root}/${dir}/${objectKey}`;
    return withLock(locks, lockKey, async () => {
      const head = Buffer.alloc(0);
      const handle = await fs.open(tempPath, 'r');
      let bytes = 0;
      try {
        const stat = await handle.stat();
        bytes = stat.size;
        if (!bytes) throw nasError('attachment_empty', 400, '附件内容为空');
        if (Number.isFinite(NAS_ATTACHMENT_LIMITS.maxFileBytes) && bytes > NAS_ATTACHMENT_LIMITS.maxFileBytes) {
          throw nasError('attachment_too_large', 413, '单个附件超过上限');
        }
      } finally {
        await handle.close();
      }
      const safe = safeAttachmentName(name);
      const headHandle = await fs.open(tempPath, 'r');
      let firstBytes = Buffer.alloc(0);
      try {
        const buf = Buffer.alloc(Math.min(512, bytes));
        await headHandle.read(buf, 0, buf.length, 0);
        firstBytes = buf;
      } finally {
        await headHandle.close();
      }
      const mime = resolveAttachmentType(safe, firstBytes, { allowVideo: true });
      const digest = createHash('sha256');
      await new Promise((resolve, reject) => {
        const stream = createReadStream(tempPath);
        stream.on('data', (chunk) => digest.update(chunk));
        stream.on('end', resolve);
        stream.on('error', reject);
      });
      await fs.mkdir(dir, { recursive: true });
      // 用户 2026-11-20：没有单文件硬上限，改为剩余空间检查（剩余 < 文件 + 100 MB 就拒绝）。
      const free = await freeBytesOf(dir);
      if (free != null && free < bytes + ATTACHMENT_FREE_RESERVE) {
        throw nasError('attachment_no_space', 507, 'NAS 剩余空间不足');
      }
      const meta = await readMeta(dir);
      const items = meta.entries[objectKey] || [];
      // 目录是同日历共享的：同名判断看整个目录里已有的文件名（不只本日程名下的）。
      const used = new Set();
      for (const list of Object.values(meta.entries)) {
        for (const entry of list) used.add(entry.file);
      }
      let existing = [];
      try {
        existing = await fs.readdir(dir);
      } catch {
        existing = [];
      }
      for (const fileName of existing) used.add(fileName);
      const fileName = dedupeName(safe, used);
      // 0.9.6 §一·1：先落 blob 正本，再在目标目录建链接。中途失败字节仍在
      // blobs 里，条目未写 meta，重传或迁移可自愈；不会出现「meta 有、字节无」。
      const sha256 = digest.digest('hex');
      const blobs = blobStoreFor(root);
      await blobs.ensureFile(sha256, tempPath);
      const mode = await blobs.linkInto(sha256, path.join(dir, fileName));
      if (mode === 'copy') logEvent('nas-attachment-blob-copied', { root, sha256 });
      const item = {
        // F.3：库附件 id 带 `lib_` 前缀；文件名仍是原文件名，布局不变。
        id: prefixedId('library', randomBytes),
        kind: 'library',
        name: safe,
        file: fileName,
        mime,
        bytes,
        sha256,
        createdAt: new Date().toISOString(),
      };
      meta.entries[objectKey] = [...items, item];
      meta.relDir = userEventRelDirOf(userId, calendarId, objectKey);
      meta.calendarId = String(calendarId);
      meta.calendarName = String(calendarName || meta.calendarName || '');
      // 0.9.30 A：目录名是不可改的 userId，显示名只写 meta（改名不影响路径）。
      meta.userId = String(userId || '');
      meta.userName = String(userName || meta.userName || '');
      await writeMeta(dir, meta);
      logEvent('nas-attachment-added', { root, objectKey, id: item.id, bytes, mime });
      return itemView(item);
    });
  }

  /**
   * 按 id 找文件（0.9.30 A）：只返回属于 `userId` 的附件。
   * - 新布局：目录第一层就是 userId，直接比对；
   * - 旧布局（无用户目录）：用 meta.calendarId 是否在 `ownedCalendarIds` 判定归属；
   *   调用方不给集合时旧布局一律不返回（失败关闭，宁可读不到也不跨用户读）。
   * 旧的日期目录 0.9.19 O3 起不再扫。
   */
  async function locate({ root, userId, attachmentId, ownedCalendarIds = null }) {
    const id = bareAttachmentId(attachmentId);
    if (!ATTACHMENT_ID_RE.test(id)) return null;
    const key = cacheKey(userId, id);
    const cached = locateCache.get(key);
    if (cached && cached.root === root) return cached;
    const viewerId = String(userId || '');
    const owned = ownedCalendarIds instanceof Set
      ? ownedCalendarIds
      : (ownedCalendarIds ? new Set(Array.from(ownedCalendarIds, String)) : null);
    for (const layout of await layoutDirs(root)) {
      const meta = await readMeta(layout.dir);
      const owner = String(layout.userId || meta.userId || '');
      if (owner) {
        if (owner !== viewerId) continue;
      } else if (!owned || !meta.calendarId || !owned.has(String(meta.calendarId))) {
        continue;
      }
      for (const [objectKey, items] of Object.entries(meta.entries)) {
        const item = items.find((entry) => bareAttachmentId(entry.id) === id);
        if (!item) continue;
        const entry = {
          root,
          dir: layout.dir,
          relDir: layout.relDir,
          filePath: path.join(layout.dir, item.file),
          objectKey,
          date: layout.date,
          calendarId: meta.calendarId || layout.calendarIdFromPath,
          calendarName: meta.calendarName || '',
          item,
        };
        locateCache.set(key, entry);
        return entry;
      }
    }
    return null;
  }

  async function locateAttachment({ root, userId, attachmentId, ownedCalendarIds = null }) {
    const found = await locate({ root, userId, attachmentId, ownedCalendarIds });
    if (!found) return null;
    return { objectKey: found.objectKey, item: { ...found.item, storage: 'library' } };
  }

  async function readAttachment({ root, userId, attachmentId, ownedCalendarIds = null }) {
    const found = await locate({ root, userId, attachmentId, ownedCalendarIds });
    if (!found) return null;
    return {
      item: { ...found.item, storage: 'library' },
      filePath: found.filePath,
      size: found.item.bytes,
      data: null,
    };
  }

  /** 删一条：移进 `<root>/.fncal/trash/<时间戳>/`，保留 24 小时。 */
  async function removeAttachment({ root, userId, attachmentId, ownedCalendarIds = null, now = Date.now() }) {
    const found = await locate({ root, userId, attachmentId, ownedCalendarIds });
    if (!found) return null;
    const trashDir = path.join(root, NAS_TRASH_DIR, String(now));
    await fs.mkdir(trashDir, { recursive: true });
    await fs.rename(found.filePath, path.join(trashDir, found.item.file)).catch(async (err) => {
      if (err && err.code === 'ENOENT') throw nasError('attachment_missing', 410, '附件不存在');
      throw err;
    });
    const meta = await readMeta(found.dir);
    const kept = (meta.entries[found.objectKey] || []).filter((item) => item.id !== found.item.id);
    if (kept.length) meta.entries[found.objectKey] = kept;
    else delete meta.entries[found.objectKey];
    await writeMeta(found.dir, meta);
    locateCache.delete(cacheKey(userId, attachmentId));
    logEvent('nas-attachment-removed', { root, id: found.item.id, objectKey: found.objectKey });
    return { ...found.item };
  }

  /**
   * 0.9.6 §一·2：库根下属于这些日历的附件占用（不含缩略图，按内容去重）。
   * `calendarIds` 传该用户的日历 id 集合；不给则统计整个库根（仅供诊断）。
   * 回收站（`.fncal/trash`）不计；同一 sha 只算一次。
   * @returns {Promise<{attachmentBytes:number, count:number, ids:string[]}>}
   */
  async function usageOf({ root, calendarIds = null } = {}) {
    const empty = { attachmentBytes: 0, count: 0, ids: [] };
    if (!root) return empty;
    const wanted = calendarIds instanceof Set
      ? calendarIds
      : (calendarIds ? new Set(Array.from(calendarIds, String)) : null);
    const seen = new Set();
    const ids = [];
    let attachmentBytes = 0;
    let count = 0;
    for (const entry of await scanDirs(root)) {
      if (wanted && !wanted.has(String(entry.calendarId))) continue;
      for (const items of Object.values(entry.meta.entries)) {
        for (const item of items) {
          count += 1;
          ids.push(item.id);
          const sha = item.sha256;
          if (isSha256(sha)) {
            if (seen.has(sha)) continue;
            seen.add(sha);
            const info = await blobStoreFor(root).stat(sha);
            attachmentBytes += info ? info.size : (Number(item.bytes) || 0);
            continue;
          }
          const info = await fs.stat(path.join(entry.dir, item.file)).catch(() => null);
          attachmentBytes += info ? info.size : (Number(item.bytes) || 0);
        }
      }
    }
    return { attachmentBytes, count, ids };
  }

  /** 扫新布局 `<日历>/<事件>` 下带 meta 的目录清单；0.9.19 O3 起不再扫旧日期布局。 */
  async function scanDirs(root) {
    const out = [];
    for (const layout of await layoutDirs(root)) {
      const meta = await readMeta(layout.dir);
      if (!Object.keys(meta.entries).length) continue;
      out.push({
        dir: layout.dir,
        relDir: layout.relDir,
        layout: layout.layout,
        date: layout.date,
        calendarId: meta.calendarId || layout.calendarIdFromPath,
        calendarName: meta.calendarName || '',
        // 0.9.30 A：新布局目录第一层是 userId；旧布局记空串（只读兼容）。
        userId: layout.userId || '',
        meta,
      });
    }
    return out;
  }

  /**
   * 0.9.30 A 方案一：把旧布局 `<root>/<日历id>/<事件目录>/` 整体搬到
   * `<root>/<userId>/<日历id>/<事件目录>/`（搬到首个管理员名下）。
   * 目录名用不可改的 userId，显示名只写 meta；中途失败把已搬的目录搬回去再报错。
   * 目标已存在时跳过（不覆盖、不合并），计入 skipped。
   * @returns {Promise<{moved:number, skipped:number, failed:number}>}
   */
  async function migrateLegacyLayout({ root, userId, userName = '' }) {
    const result = { moved: 0, skipped: 0, failed: 0 };
    if (!root) return result;
    const owner = safeUserDir(userId);
    const legacy = (await layoutDirs(root)).filter((layout) => !layout.userId);
    const done = [];
    try {
      for (const layout of legacy) {
        const parts = String(layout.relDir || '').split('/');
        if (parts.length < 2) { result.skipped += 1; continue; }
        const target = path.join(root, owner, parts[0], parts[1]);
        let taken = false;
        try {
          await fs.lstat(target);
          taken = true;
        } catch (err) {
          if (!err || err.code !== 'ENOENT') throw err;
        }
        if (taken) { result.skipped += 1; continue; }
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.rename(layout.dir, target);
        done.push({ from: layout.dir, to: target });
        const meta = await readMeta(target);
        meta.userId = String(owner);
        if (userName) meta.userName = String(userName);
        meta.relDir = `${owner}/${parts[0]}/${parts[1]}`;
        await writeMeta(target, meta);
      }
    } catch (err) {
      for (const item of done.reverse()) {
        await fs.rename(item.to, item.from).catch(() => {});
      }
      throw nasError('attachment_migration_failed', 500, '旧附件目录迁移失败，已回滚到原位置');
    }
    result.moved = done.length;
    return result;
  }

  /**
   * 删除整条日程（或系列某一次）的附件：搬进 `<root>/.fncal/trash/<trashId>/`，
   * 写 `manifest.json` 供恢复；`objectKey` 传基础键时连同 `基础键::<rid>` 一起搬。
   */
  async function moveObjectToTrash({ root, objectKey, trashId, userId = '' }) {
    const base = String(objectKey || '');
    if (!base) return [];
    const trashDir = path.join(root, NAS_TRASH_DIR, String(trashId || `t${Date.now()}`));
    await fs.mkdir(trashDir, { recursive: true });
    const dirs = await scanDirs(root);
    const moved = [];
    for (const entry of dirs) {
      let changed = false;
      for (const [key, items] of Object.entries(entry.meta.entries)) {
        if (key !== base && !key.startsWith(`${base}::`)) continue;
        for (const item of items) {
          const fileName = `${moved.length}-${safeAttachmentName(item.name || item.file)}`;
          await fs.rename(path.join(entry.dir, item.file), path.join(trashDir, fileName)).catch((err) => {
            if (err && err.code === 'ENOENT') return;
            throw err;
          });
          moved.push({
            ...item,
            objectKey: key,
            relDir: entry.relDir || path.relative(root, entry.dir).split(path.sep).join('/'),
            file: fileName,
          });
        }
        delete entry.meta.entries[key];
        changed = true;
      }
      if (changed) await writeMeta(entry.dir, entry.meta);
    }
    await fs.writeFile(
      path.join(trashDir, 'manifest.json'),
      `${JSON.stringify({ version: 1, trashId: String(trashId || ''), userId: String(userId || ''), objectKey: base, entries: moved }, null, 2)}\n`,
      'utf8',
    );
    logEvent('nas-attachment-trashed', { root, objectKey: base, count: moved.length, trashId });
    return moved;
  }

  /** 恢复：按 manifest 把文件搬回原目录并把条目写回 meta。 */
  async function restoreObjectFromTrash({ root, trashId }) {
    const trashDir = path.join(root, NAS_TRASH_DIR, String(trashId || ''));
    let manifest = null;
    try {
      manifest = JSON.parse(await fs.readFile(path.join(trashDir, 'manifest.json'), 'utf8'));
    } catch {
      return [];
    }
    const entries = Array.isArray(manifest && manifest.entries) ? manifest.entries : [];
    const restored = [];
    for (const row of entries) {
      const rel = String(row.relDir || row.dir || '');
      if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) continue;
      const dir = path.join(root, rel);
      const meta = await readMeta(dir);
      const list = meta.entries[row.objectKey] || [];
      const used = new Set(list.map((item) => item.file));
      const name = dedupeName(row.name || row.file, used);
      await fs.mkdir(dir, { recursive: true });
      try {
        await fs.rename(path.join(trashDir, row.file), path.join(dir, name));
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }
      const { file: _file, ...rest } = row;
      list.push({ ...rest, file: name });
      meta.entries[row.objectKey] = list;
      await writeMeta(dir, meta);
      locateCache.delete(cacheKey(manifest && manifest.userId, row.id));
      restored.push({ ...rest, file: name });
    }
    await fs.rm(trashDir, { recursive: true, force: true }).catch(() => {});
    logEvent('nas-attachment-restored', { root, trashId, count: restored.length });
    return restored;
  }

  /** 只清一个桶（回收站彻底删除一条）。 */
  async function purgeTrashBucket({ root, trashId }) {
    await fs.rm(path.join(root, NAS_TRASH_DIR, String(trashId || '')), { recursive: true, force: true }).catch(() => {});
  }

  /** 到期清理：删 24 小时前的桶；`now` 可注入（测试）。 */
  async function purgeExpiredTrash({ root, now = Date.now(), ttlMs = NAS_TRASH_TTL_MS }) {
    const trashRoot = path.join(root, NAS_TRASH_DIR);
    let buckets = [];
    try {
      buckets = await fs.readdir(trashRoot, { withFileTypes: true });
    } catch {
      return { removed: 0 };
    }
    let removed = 0;
    for (const entry of buckets) {
      if (!entry.isDirectory()) continue;
      const stamp = Number(entry.name);
      if (!Number.isFinite(stamp)) continue;
      if (now - stamp < ttlMs) continue;
      await fs.rm(path.join(trashRoot, entry.name), { recursive: true, force: true }).catch(() => {});
      removed += 1;
    }
    return { removed };
  }

  /** 回收站「清空」一并清掉 NAS 垃圾桶。 */
  async function purgeAllTrash({ root }) {
    const trashRoot = path.join(root, NAS_TRASH_DIR);
    await fs.rm(trashRoot, { recursive: true, force: true }).catch(() => {});
    return { removed: true };
  }

  async function cleanupTemp({ root }) {
    const dir = path.join(root, NAS_TMP_DIR);
    let files = [];
    try {
      files = await fs.readdir(dir);
    } catch {
      return { removed: 0 };
    }
    let removed = 0;
    for (const file of files) {
      await fs.unlink(path.join(dir, file)).catch(() => {});
      removed += 1;
    }
    return { removed };
  }

  /**
   * 0.9.6 §一·1：把 NAS 库里已有的附件就地转成 blob 链接（可重入、可回滚）。
   * 状态 `<root>/.fncal/blobs-migrate.json`：`done` 不再扫，`failed` 下次重跑。
   * 顺序是「先写 blob、再换链接」，崩在任何一步都不丢字节：文件没了但 blob 在
   * 会重新链回去（healed）。大小与 meta 记录不符的条目跳过（外部改过，不猜）。
   */
  // ---- 0.9.6 §一·3：库侧孤儿清理（与 app 侧同口径） ----------------------
  // 附件库是共享根：一次扫全部日期/日历目录，引用集合就是全库的 meta。
  const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
  const ORPHAN_TRASH_TTL_MS = 24 * 60 * 60 * 1000;

  async function pruneLibraryThumbs(root, validIds) {
    const dir = path.join(root, '.fncal', 'thumbs');
    let names = [];
    try {
      names = await fs.readdir(dir);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return 0;
      throw err;
    }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith('.jpg')) continue;
      if (validIds.has(name.slice(0, -4))) continue;
      await fs.rm(path.join(dir, name), { force: true }).catch(() => {});
      removed += 1;
    }
    if (removed) {
      const left = await fs.readdir(dir).catch(() => ['x']);
      if (!left.length) await fs.rmdir(dir).catch(() => {});
    }
    return removed;
  }

  /**
   * 库侧孤儿清理：无 meta 引用且超过宽限期的 blob 进回收站、空前缀目录删掉、
   * 孤儿缩略图删掉、过期回收站清掉。只删空目录，不动日期/日历目录本身。
   */
  async function cleanupOrphans({
    root, graceMs = ORPHAN_GRACE_MS, ttlMs = ORPHAN_TRASH_TTL_MS, nowMs = Date.now(),
  } = {}) {
    const summary = {
      blobsTrashed: 0, bytesTrashed: 0, blobsInGrace: 0,
      prefixesRemoved: 0, emptyDirs: 0, thumbsRemoved: 0, trashPurged: 0, failures: 0,
    };
    if (!root) return summary;
    const referenced = new Set();
    const validIds = new Set();
    let scanned = [];
    try {
      scanned = await scanDirs(root);
    } catch (err) {
      summary.failures += 1;
      logEvent('nas-attachment-orphan-sweep-failed', { root, message: err && err.message });
      return summary;
    }
    for (const entry of scanned) {
      for (const items of Object.values(entry.meta.entries)) {
        for (const item of items) {
          if (isSha256(item.sha256)) referenced.add(item.sha256);
          if (item.id) validIds.add(item.id);
        }
      }
    }
    const blobs = blobStoreFor(root);
    let prefixes = [];
    try {
      prefixes = await fs.readdir(blobs.root, { withFileTypes: true });
    } catch {
      prefixes = [];
    }
    for (const prefix of prefixes) {
      if (!prefix.isDirectory() || prefix.name.startsWith('.')) continue;
      const prefixDir = path.join(blobs.root, prefix.name);
      const names = await fs.readdir(prefixDir).catch(() => []);
      for (const name of names) {
        if (!isSha256(name) || referenced.has(name)) continue;
        const info = await fs.stat(path.join(prefixDir, name)).catch(() => null);
        if (!info) continue;
        const ageMs = nowMs - info.mtimeMs;
        if (ageMs < graceMs) {
          summary.blobsInGrace += 1;
          continue;
        }
        try {
          if (!(await blobs.trash(name, nowMs))) continue;
          summary.blobsTrashed += 1;
          summary.bytesTrashed += info.size;
          logEvent('attachment-blob-orphan-trashed', {
            storage: 'library', root, sha: name, bytes: info.size,
            reason: 'no-meta-reference', ageMs,
          });
        } catch (err) {
          summary.failures += 1;
          logEvent('attachment-blob-orphan-trash-failed', { storage: 'library', sha: name, message: err && err.message });
        }
      }
      const left = await fs.readdir(prefixDir).catch(() => ['x']);
      if (left.length) continue;
      await fs.rmdir(prefixDir).catch(() => {});
      summary.prefixesRemoved += 1;
    }
    summary.thumbsRemoved = await pruneLibraryThumbs(root, validIds).catch(() => 0);
    summary.trashPurged = await blobs.purgeTrash(ttlMs, nowMs).catch(() => 0);
    if (summary.blobsTrashed || summary.thumbsRemoved || summary.trashPurged) {
      logEvent('attachment-orphans-cleaned', { storage: 'library', ...summary });
    }
    return summary;
  }

  async function migrateBlobs({ root, force = false } = {}) {
    if (!root) throw nasError('attachment_root_invalid', 400, '附件根目录不合法');
    const base = path.resolve(String(root));
    const stateDir = path.join(base, '.fncal');
    const statePath = path.join(stateDir, 'blobs-migrate.json');
    const blobs = blobStoreFor(base);
    let state = null;
    try {
      state = JSON.parse(await fs.readFile(statePath, 'utf8'));
    } catch {
      state = null;
    }
    if (!force && state && state.state === 'done') return { skipped: true, ...state };
    const summary = {
      state: 'pending', startedAt: new Date().toISOString(), finishedAt: '',
      scanned: 0, linked: 0, deduped: 0, healed: 0, copied: 0, bytesSaved: 0, failures: 0,
    };
    const writeState = async () => {
      await fs.mkdir(stateDir, { recursive: true });
      const tmp = `${statePath}.${randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
      await fs.rename(tmp, statePath);
    };
    await writeState();
    try {
      for (const entry of await scanDirs(base)) {
        for (const items of Object.values(entry.meta.entries)) {
          for (const item of items) {
            const sha = item.sha256;
            if (!isSha256(sha) || !item.file) continue;
            summary.scanned += 1;
            const filePath = path.join(entry.dir, path.basename(String(item.file)));
            try {
              const info = await fs.stat(filePath).catch(() => null);
              const blobInfo = await blobs.stat(sha);
              if (info && (await blobs.isLinkedTo(sha, filePath))) continue;
              if (info && Number.isFinite(Number(item.bytes)) && info.size !== Number(item.bytes)) {
                summary.failures += 1;
                logEvent('nas-attachment-blob-migrate-item-failed', {
                  dir: entry.dir, id: item.id, reason: 'size-mismatch',
                  size: info.size, bytes: item.bytes,
                });
                continue;
              }
              if (!info) {
                if (!blobInfo) continue;
                await blobs.linkInto(sha, filePath);
                summary.healed += 1;
                continue;
              }
              if (!blobInfo) {
                await blobs.ensureFile(sha, filePath);
                summary.linked += 1;
              } else {
                await fs.unlink(filePath).catch((err) => {
                  if (err && err.code !== 'ENOENT') throw err;
                });
                summary.deduped += 1;
                summary.bytesSaved += info.size;
              }
              const mode = await blobs.linkInto(sha, filePath);
              if (mode === 'copy') summary.copied += 1;
            } catch (err) {
              summary.failures += 1;
              logEvent('nas-attachment-blob-migrate-item-failed', {
                dir: entry.dir, id: item.id, message: err && err.message,
              });
            }
          }
        }
        // 每目录落一次状态：大库中断后不用从零重扫。
        await writeState().catch(() => {});
      }
      summary.state = summary.failures ? 'failed' : 'done';
      summary.finishedAt = new Date().toISOString();
      await writeState();
      logEvent('nas-attachment-blobs-migrated', {
        root: base, state: summary.state, scanned: summary.scanned,
        linked: summary.linked, deduped: summary.deduped, failures: summary.failures,
      });
      return summary;
    } catch (err) {
      summary.state = 'failed';
      summary.finishedAt = new Date().toISOString();
      summary.message = err && err.message;
      await writeState().catch(() => {});
      throw err;
    }
  }

  return {
    limits: NAS_ATTACHMENT_LIMITS,
    listAttachments,
    addAttachment,
    locate,
    locateAttachment,
    readAttachment,
    removeAttachment,
    moveObjectToTrash,
    restoreObjectFromTrash,
    purgeTrashBucket,
    purgeExpiredTrash,
    purgeAllTrash,
    cleanupTemp,
    tempFileFor,
    eventDirOf,
    eventRelDirOf,
    userEventDirOf,
    userEventRelDirOf,
    scanDirs,
    legacyStats,
    migrateLegacyLayout,
    readMeta,
    migrateBlobs,
    cleanupOrphans,
    blobStoreFor,
    usageOf,
  };
}

/** 兼容导出：上传时按扩展名 + 魔数判类型。 */
export { resolveAttachmentType, sniffAttachmentType };
