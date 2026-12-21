// Event attachments REST (0.9.0).
//
//   GET    /api/v1/calendars/<calendarId>/events/<uid>/attachments
//   POST   /api/v1/calendars/<calendarId>/events/<uid>/attachments
//   GET    /api/v1/attachments/<attachmentId>
//   DELETE /api/v1/attachments/<attachmentId>
//
// The POST body is the raw file; the name travels in `X-FnCal-Filename`
// (URL-encoded, because HTTP header values are latin-1) and the declared type in
// `Content-Type`. The declared type is only a hint: lib/attachments.mjs decides
// the type from the extension AND the magic bytes, and refuses a mismatch.
//
// Session only, on purpose. MCP / AI credentials talk to the calendar API with
// a Bearer token; attachments are a browser feature (like the trash), so a
// credential gets 403 here and no attachment ever enters an AI answer.
//
// Writes need the cookie session plus CSRF (the gate lives in api/index.mjs, the
// same one /api/v1/calendars uses).

import {
  createAttachmentStore,
  isInlineMime,
  objectKeyOf,
} from '../lib/attachments.mjs';
import {
  forgetFolderItem,
  listFolderAttachments,
  listFolderDir,
  locateFolderItem,
  readFolderAttachment,
  resolveBoundFolder,
} from '../lib/folder-attachments.mjs';
// 0.9.28 R38：非管理员的文件夹有效根 = 管理员授予集 ∩ 允许根。
import { rootsForRequest } from '../lib/folder-grants.mjs';

import { ensureThumbnail, removeThumbnail, thumbsBytesOf } from '../lib/thumbnails.mjs';

import { createReadStream, createWriteStream } from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
const fs = fsPromises;
import { summaryOfIcs } from '../lib/ical.mjs';
import {
  NAS_ATTACHMENT_LIMITS,
  attachmentStorageOf,
  createNasAttachmentStore,
  occurrenceDateOf,
  startDateOfIcs,
  timeZoneOfIcs,
} from '../lib/nas-attachments.mjs';
import { folderRootsOf, resolveInsideRoots } from '../lib/folders.mjs';
import { createAttachmentBackends } from '../lib/attachment-backends.mjs';
import { createAttachmentMigrator } from '../lib/attachment-migration.mjs';
import { attachmentRootOf, isLibraryPath, libraryPathError } from '../lib/attachment-privacy.mjs';
import {
  appLimitsOf,
  eventLimitMessage,
  libraryLimitsOf,
  singleFileCeilingBytes,
  singleFileTooLargeMessage,
  tooLargeMessage,
  userQuotaMessage,
  userQuotaOf,
  userQuotaWarnMessage,
} from '../lib/attachment-limits.mjs';
import { ATTACHMENT_MESSAGES, decideAttachment, sessionCredential } from '../lib/attachment-policy.mjs';
import { ROLE, calendarRole } from '../lib/share-policy.mjs';

const ATTACHMENTS_PREFIX = '/api/v1/calendars/';
const FILE_PREFIX = '/api/v1/attachments/';
// 0.9.18 N2：一次挂接的文件数上限（口径 §N2，防误选整个目录）。
const FROM_FOLDER_MAX = 50;

const MESSAGES = {
  unauthorized: '请先登录',
  session_required: '附件只能在日历界面操作',
  not_found: '附件不存在',
  event_not_found: '日程不存在',
  attachment_needs_occurrence: '附件按某一次添加，请在详情卡打开那一次再上传',
  attachment_due_required: '任务没有到期日：请先设置到期日，再上传附件',
  folder_read_only: '该日程的附件在 NAS 文件夹中管理',
  method_not_allowed: '不支持的请求方法',
  // 0.9.18 N2：从 NAS 文件夹挑选文件
  invalid_json: '请求内容不是合法 JSON',
  folder_paths_required: '请选择要添加的文件',
  folder_paths_too_many: '一次最多添加 50 个文件',
  folder_not_configured: '还没有允许的文件夹：请到 设置 → 附件 添加',
  folder_symlink: '不支持符号链接：请选择真实文件',
  folder_not_file: '只能添加文件，不能添加文件夹',
};

function json(res, status, body, headers = {}) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function fail(res, status, code, message, extra = {}) {
  return json(res, status, { ok: false, code, message, ...extra });
}

/**
 * 0.9.30 R50：回 413 之前先把剩余请求体排空。
 * 早响应 + 断流时，Node 会在响应还没送达就拆掉 socket，客户端只看到 ECONNRESET；
 * 先排空（丢弃）再写响应，浏览器才能拿到「单个附件不能超过 N MB」。
 */
function drainRequestBody(req, maxBytes = 512 * 1024 * 1024) {
  return new Promise((resolve) => {
    if (!req || req.readableEnded || req.destroyed) {
      resolve();
      return;
    }
    let drained = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      req.off('data', onData);
      resolve();
    };
    const onData = (chunk) => {
      drained += chunk.length;
      if (drained > maxBytes) {
        finish();
        req.destroy();
      }
    };
    req.on('data', onData);
    req.once('end', finish);
    req.once('close', finish);
    req.once('error', finish);
    req.resume();
  });
}

/**
 * Body reader with a hard cap; the buffer is built only under the limit.
 *
 * 0.9.30 R50：超限时**不**先 destroy 请求——那样浏览器只看到「连接被重置」，
 * 413 文案根本到不了前端。这里只 reject 并停住读取，由调用方排空后回 413。
 */
function readBinaryBody(req, limit) {
  const tooLarge = () => Object.assign(new Error('附件过大'), {
    code: 'attachment_too_large',
    status: 413,
  });
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(tooLarge());
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(tooLarge());
        // 停住读取，别把整个超限文件读进内存；连接由响应侧收尾。
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * 0.9.18 N2：JSON 请求体读取（只收对象）。上限按「一次挂接最多 50 条路径」估，
 * 与附件体读取分开，避免把 JSON 当二进制。
 */
function readJsonObject(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(Object.assign(new Error('请求体过大'), { status: 413, code: 'invalid_body' }));
      req.destroy();
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413, code: 'invalid_body' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400, code: 'invalid_body' }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400, code: 'invalid_body' }));
      }
    });
    req.on('error', reject);
  });
}

function safeDecode(value) {
  try {
    return decodeURIComponent(String(value || ''));
  } catch {
    return String(value || '');
  }
}

/** `filename*=UTF-8''<encoded>` with RFC 5987 escaping. */
function contentDisposition(name, inline) {
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`;
}

/** 单区间 Range；语法不对返回 null，不可满足返回 'unsatisfiable'。 */
function parseRange(header, size) {
  const raw = String(header || '').trim();
  if (!raw) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(raw);
  if (!match) return null;
  const [, startRaw, endRaw] = match;
  if (!startRaw && !endRaw) return null;
  let start;
  let end;
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startRaw);
    end = endRaw ? Number(endRaw) : size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

/** 只读文件流（绑定文件夹）：支持 Range，视频拖动进度条靠它。 */
function sendFileStream(req, res, filePath, { name, mime, size }) {
  const headers = {
    'Content-Type': mime,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': contentDisposition(name, true),
  };
  const rangeHeader = req.headers.range;
  const range = rangeHeader ? parseRange(rangeHeader, size) : null;
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
    return res.end();
  }
  if (range) {
    res.writeHead(206, {
      ...headers,
      'Content-Length': range.end - range.start + 1,
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
    });
    return createReadStream(filePath, { start: range.start, end: range.end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  return createReadStream(filePath).pipe(res);
}

/** 事件的开始日期（E.2 目录第一级）：单次取 DTSTART，系列某一次取该次开始日期。 */
/** 0.9.2：VTODO 的日期取 DUE（任务也能挂附件）；无 DUE 返回空串。 */
function dueDateOfIcs(content) {
  const line = String(content || '').split(/\r?\n/).find((row) => /^DUE(?=[;:])/i.test(row));
  if (!line) return '';
  const value = line.slice(line.indexOf(':') + 1).trim();
  const digits = value.replace(/[^0-9]/g, '');
  if (digits.length < 8) return '';
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

function eventDateOf(parsed, content) {
  if (parsed && parsed.recurrenceId) {
    const date = occurrenceDateOf(parsed.recurrenceId, timeZoneOfIcs(content));
    if (date) return date;
  }
  return startDateOfIcs(content);
}

/** 上传流直接落盘（NAS 模式放宽到实例单文件上限，不能先缓冲到内存）。 */
function streamBodyToFile(req, filePath, limit) {
  // 0.9.20 A2：库模式也传 effectiveFileBytes（不再是 null）；null 仍归一成 Infinity。
  // 0.9.30 R50：超限不 destroy 请求，先让调用方回 413 文案（原写法浏览器只看到连接重置）。
  const cap = Number.isFinite(limit) ? limit : Number.POSITIVE_INFINITY;
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > cap) {
      reject(Object.assign(new Error('附件过大'), { code: 'attachment_too_large', status: 413 }));
      return;
    }
    const out = createWriteStream(filePath);
    let size = 0;
    let settled = false;
    const failOnce = (err) => {
      if (settled) return;
      settled = true;
      out.destroy();
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > cap) {
        req.pause();
        failOnce(Object.assign(new Error('附件过大'), { code: 'attachment_too_large', status: 413 }));
      }
    });
    out.on('error', failOnce);
    req.on('error', failOnce);
    // 客户端取消/断开：删掉半截临时文件，不留下垃圾。
    const abortOnce = () => {
      if (settled) return;
      out.destroy();
      fsPromises.rm(filePath, { force: true }).catch(() => {});
      failOnce(Object.assign(new Error('上传已取消'), { code: 'upload_cancelled', status: 499 }));
    };
    req.on('aborted', abortOnce);
    req.on('close', () => {
      if (!req.complete) abortOnce();
    });
    req.pipe(out);
    out.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve(size);
    });
  });
}

/** app 模式的字节缓冲 + Range（预览 / 视频拖动）。 */
function sendBufferRange(req, res, data, { name, mime }) {
  const size = data.length;
  const headers = {
    'Content-Type': mime,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': contentDisposition(name, true),
  };
  const range = req.headers.range ? parseRange(req.headers.range, size) : null;
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
    return res.end();
  }
  if (range) {
    res.writeHead(206, {
      ...headers,
      'Content-Length': range.end - range.start + 1,
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
    });
    return res.end(data.subarray(range.start, range.end + 1));
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  return res.end(data);
}

export function createAttachmentsApi({
  store, logger = null, attachmentStore = null, limits = null, attachmentSettings = null,
  folderGrants = null, accounts = null,
}) {
  const attachments = attachmentStore || createAttachmentStore({ store, logger, limits });
  const nasStore = createNasAttachmentStore({ store, logger });
  // F.2：三个存储收成同一份契约；本文件的读取/写入/删除只调契约。
  const backends = createAttachmentBackends({ app: attachments, library: nasStore, logger });
  // 0.9.18 N6：附件存放位置迁移（应用文件夹 ⇄ NAS 附件库），按当前用户整体搬。
  const migrator = createAttachmentMigrator({
    store,
    appStore: attachments,
    nasStore,
    settingsOf: instanceAttachmentSettings,
    logger,
  });
  const MIGRATE_PATH = '/api/v1/attachments/migrate';
  const calendarNameCache = new Map();

  /** 缩略图根：应用内放用户目录，NAS 库放附件根本身（任务书 §8.5.1）。 */
  function thumbRootOf(userId, storage) {
    if (storage === 'library') {
      const cfg = attachmentSettings && typeof attachmentSettings.read === 'function' ? attachmentSettings.read() : null;
      return cfg && cfg.attachmentRoot ? cfg.attachmentRoot : '';
    }
    return store.userPaths(userId).userDir;
  }

  /** 日历显示名；重名日历追加 id 前 4 位区分（E.2）。 */
  async function calendarNameOf(userId, calendarId) {
    const key = `${userId}/${calendarId}`;
    if (!calendarNameCache.has(key)) {
      const names = new Map();
      const ids = await store.listCalendars(userId).catch(() => []);
      for (const id of ids) {
        let name = id;
        try {
          const paths = store.calendarPaths(userId, id);
          const meta = JSON.parse(await fsPromises.readFile(paths.metaPath, 'utf8'));
          if (meta && typeof meta.displayName === 'string' && meta.displayName.trim()) name = meta.displayName.trim();
        } catch {
          // 没 meta 就用 id
        }
        names.set(id, name);
      }
      const counts = new Map();
      for (const name of names.values()) counts.set(name, (counts.get(name) || 0) + 1);
      for (const [id, name] of names) {
        const unique = counts.get(name) > 1 ? `${name}_${String(id).slice(0, 4)}` : name;
        calendarNameCache.set(`${userId}/${id}`, unique);
      }
      calendarNameCache.set(key, calendarNameCache.get(key) || calendarId);
    }
    return calendarNameCache.get(key);
  }

  /**
   * 0.9.30 A：用户显示名（只写进 meta，不参与路径）。取不到回空串。
   * 目录名一律用不可改的 userId，所以账号改名不会搬目录。
   */
  async function userNameOf(userId) {
    if (!accounts || typeof accounts.listPublic !== 'function') return '';
    try {
      const users = await accounts.listPublic();
      const found = (users || []).find((item) => item && item.id === userId);
      if (!found) return '';
      return String(found.displayName || found.username || '').trim();
    } catch {
      return '';
    }
  }

  /** 实例级附件设置；未注入时回 null（测试可直接注入）。 */
  function instanceAttachmentSettings() {
    return attachmentSettings && typeof attachmentSettings.read === 'function' ? attachmentSettings.read() : null;
  }

  /** 附件存放位置（0.9.1 F.4B：读实例设置）；NAS 配错时抛 409。 */
  async function storageOf() {
    return attachmentStorageOf(instanceAttachmentSettings());
  }

  function logEvent(event, detail = {}) {
    if (logger && typeof logger.event === 'function') logger.event(event, detail);
  }

  function userIdOf(identity) {
    return identity && identity.account ? identity.account.id : null;
  }

  /* ---- 0.9.6 §一·2：每用户用量与软配额 -------------------------------- */

  /** 该用户的日历 id 集合；拿不到就回空集合（宁少算，不跨用户统计）。 */
  async function calendarIdsOf(userId) {
    if (typeof store.listCalendars !== 'function') return new Set();
    try {
      const ids = await store.listCalendars(userId);
      return new Set((ids || []).map((id) => String(id)));
    } catch {
      return new Set();
    }
  }

  /**
   * 本用户用量：`app` + `library` 的附件正本字节 + 缩略图字节。
   * `linked` 不计入（关联文件夹的字节不在 FnCal 里）；回收站已标记删除不计。
   * 按内容去重，硬链接不会被算两遍（见两个 store 的 `usageOf`）。
   */
  async function usageOf(userId) {
    const settings = instanceAttachmentSettings();
    const appUsage = await attachmentStore.usageOf(userId)
      .catch(() => ({ attachmentBytes: 0, count: 0, ids: [] }));
    let libraryRoot = '';
    try {
      const storage = await storageOf();
      if (storage.mode === 'library') libraryRoot = storage.root;
    } catch {
      libraryRoot = '';
    }
    let libraryUsage = { attachmentBytes: 0, count: 0, ids: [] };
    if (libraryRoot) {
      const calendarIds = await calendarIdsOf(userId);
      if (calendarIds.size) {
        libraryUsage = await nasStore.usageOf({ root: libraryRoot, calendarIds })
          .catch(() => ({ attachmentBytes: 0, count: 0, ids: [] }));
      }
    }
    // 应用内缩略图在用户目录下（天然按用户）；库缩略图在共享库根，按本用户附件 id 归集。
    const appThumbs = await thumbsBytesOf(store.userPaths(userId).userDir).catch(() => 0);
    const libThumbs = libraryRoot ? await thumbsBytesOf(libraryRoot, libraryUsage.ids).catch(() => 0) : 0;
    const thumbnailBytes = appThumbs + libThumbs;
    const attachmentBytes = appUsage.attachmentBytes + libraryUsage.attachmentBytes;
    const totalBytes = attachmentBytes + thumbnailBytes;
    const quota = userQuotaOf(settings);
    const ratio = quota.bytes > 0 ? totalBytes / quota.bytes : 0;
    const warn = quota.enabled && quota.bytes > 0 && ratio >= 0.9;
    return {
      appBytes: appUsage.attachmentBytes,
      libraryBytes: libraryUsage.attachmentBytes,
      attachmentBytes,
      thumbnailBytes,
      totalBytes,
      count: appUsage.count + libraryUsage.count,
      quota: {
        enabled: quota.enabled,
        gb: quota.gb,
        bytes: quota.bytes,
        percent: quota.enabled ? Math.min(100, Math.round(ratio * 1000) / 10) : 0,
        warn,
        warning: warn ? userQuotaWarnMessage(quota.bytes) : '',
      },
    };
  }

  /** 软配额判定：放行回 null；超了回 `{ code, message }`（413）。 */
  async function quotaReject(userId, addBytes) {
    const quota = userQuotaOf(instanceAttachmentSettings());
    if (!quota.enabled) return null;
    const usage = await usageOf(userId);
    const next = usage.totalBytes + Math.max(0, Number(addBytes) || 0);
    if (next <= quota.bytes) return null;
    return { code: 'attachment_user_quota', message: userQuotaMessage(quota.bytes) };
  }

  /** `/api/v1/calendars/<calendarId>/events/<uid>/attachments` */
  function parseEventRoute(pathname) {
    if (!pathname.startsWith(ATTACHMENTS_PREFIX)) return null;
    const rest = pathname.slice(ATTACHMENTS_PREFIX.length);
    const match = /^([^/]+)\/events\/([^/]+)\/attachments\/?$/.exec(rest);
    if (!match) return null;
    return {
      calendarId: safeDecode(match[1]),
      uid: safeDecode(match[2]),
    };
  }

  /** 0.9.18 N2：`/api/v1/calendars/<calendarId>/events/<uid>/attachments/from-folder` */
  function parseFromFolderRoute(pathname) {
    if (!pathname.startsWith(ATTACHMENTS_PREFIX)) return null;
    const rest = pathname.slice(ATTACHMENTS_PREFIX.length);
    const match = /^([^/]+)\/events\/([^/]+)\/attachments\/from-folder\/?$/.exec(rest);
    if (!match) return null;
    return {
      calendarId: safeDecode(match[1]),
      uid: safeDecode(match[2]),
    };
  }

  function parseFileRoute(pathname) {
    if (!pathname.startsWith(FILE_PREFIX)) return null;
    const rest = pathname.slice(FILE_PREFIX.length).replace(/\/$/, '');
    if (!rest) return null;
    // GET /api/v1/attachments/<id>/raw：预览用（支持 Range，E.4）。
    if (rest.endsWith('/raw')) return { attachmentId: safeDecode(rest.slice(0, -4)), raw: true };
    if (rest.includes('/')) return null;
    return { attachmentId: safeDecode(rest) };
  }

  async function loadEvent(calendarId, uid) {
    if (typeof store.getEvent !== 'function') return null;
    try {
      const object = await store.getEvent(calendarId, uid);
      return object && typeof object.content === 'string' ? object : null;
    } catch {
      // invalid id / unreadable object -> treat as missing, never as an error
      return null;
    }
  }

  /**
   * The web model id IS the object uid: `api/kv.mjs` writes `<id>.ics` and reads
   * `id` back from the file name, and the store's uid charset has no `@`
   * (store/file-store.mjs:53). The ICS UID inside the file may carry
   * `@<domain>` (`uidFor()`), but that never names the attachment directory.
   */
  async function resolveEvent(calendarId, base) {
    return loadEvent(calendarId, base);
  }

  /**
   * A series master is not attachable: an attachment belongs to one concrete
   * event. A key without `::` is accepted only when the object is not recurring.
   */
  function isRecurringObject(content) {
    return /(^|\r?\n)(RRULE|RDATE|EXRULE|X-FNCAL-LUNAR-RULE)[;:]/.test(content);
  }

  /** 0.9.2：VTODO 任务的附件挂在自己的 uid 上；重复任务也只有一个 UID（完成即推进）。 */
  function isTodoObject(content) {
    return /(^|\r?\n)BEGIN:VTODO\s*(\r?\n|$)/i.test(content);
  }

  function targetDateOf(parsed, target) {
    if (isTodoObject(target.content)) {
      return dueDateOfIcs(target.content) || startDateOfIcs(target.content);
    }
    return eventDateOf(parsed, target.content);
  }

  async function handleEventRoute(req, res, route, userId) {
    // 0.9.18 N6：迁移进行中不接受上传（两侧同时写会互相踩）。
    if (req.method === 'POST') {
      try {
        await migrator.assertUploadAllowed(userId);
      } catch (err) {
        return fail(res, err.status || 409, err.code || 'attachment_migrating', err.message);
      }
    }
    let parsed;
    try {
      parsed = objectKeyOf(route.uid);
    } catch (err) {
      return fail(res, 400, 'invalid_uid', '事件标识不合法');
    }

    const target = await resolveEvent(route.calendarId, parsed.base);
    if (!target) return fail(res, 404, 'event_not_found', MESSAGES.event_not_found);

    // 2026-12-06（用户）：共享日历的附件只能查看 —— 读写档也不允许新增/删除，
    // 下载 GET 照旧。归属按 ownerId 判，不看 role 的写权限。
    if (req.method !== 'GET') {
      const access = typeof store.resolveCalendarAccess === 'function'
        ? await store.resolveCalendarAccess(route.calendarId, userId).catch(() => null)
        : null;
      if (access && calendarRole(userId, access) !== ROLE.OWNER) {
        return fail(res, 403, 'attachment_shared_view_only', '共享日历的附件只能查看，不能新增或删除');
      }
    }

    let key = '';
    if (isTodoObject(target.content)) {
      // 任务：一次任务只有一个 UID；重复任务完成时推进到期日，附件留在同一 uid 下。
      key = target.uid;
    } else if (parsed.recurrenceId) {
      key = `${target.uid}::${parsed.recurrenceId}`;
    } else if (isRecurringObject(target.content)) {
      return fail(res, 400, 'attachment_needs_occurrence', MESSAGES.attachment_needs_occurrence);
    } else {
      key = target.uid;
    }

    // 0.9.1 D：绑定了 NAS 文件夹的日程。只读模式列目录、写一律 403；
    // 关联文件夹固定只读（0.9.2 按用户裁定收回了读写模式）：只列、只读，不写不改不删。
    const settings = await store.readUserData('settings').catch(() => null);
    // 0.9.28 R38：按该用户的有效根解析绑定目录；未开放给此用户时按「不可用」返回。
    const folderRoots = await rootsForRequest({ store, folderGrants, userId, settings });
    let bound = null;
    try {
      bound = await resolveBoundFolder(settings, target.content, folderRoots.roots, attachmentRootOf(instanceAttachmentSettings()));
    } catch (err) {
      return fail(res, err.status || 409, err.code || 'attachment_folder_unavailable', err.message);
    }
    if (bound) {
      if (req.method === 'GET') {
        // 0.9.14 任务 C（规格 1）：`recursive=1` 一次列出全树媒体文件，前端同屏分组；
        // 不带该参数仍是 0.9.2 的逐层浏览（每层 ≤500 条、最多 10 层），MCP 与旧客户端不变。
        const params = new URL(req.url || '', 'http://local').searchParams;
        const rel = params.get('rel') || '';
        const recursive = /^(1|true|yes)$/i.test(params.get('recursive') || '');
        let listing;
        try {
          listing = recursive ? await listFolderAttachments(bound.folder) : await listFolderDir(bound.folder, rel);
        } catch (err) {
          return fail(res, err.status || 409, err.code || 'attachment_folder_unavailable', err.message);
        }
        const items = (listing.items || []).map((item) => (item.type === 'dir'
          ? item
          : { ...item, url: `/api/v1/attachments/${item.id}` }));
        const note = '该日程的附件在 NAS 文件夹中管理，FnCal 只读不改。';
        return json(res, 200, {
          ok: true,
          items,
          storage: 'linked',
          managedBy: 'nas',
          readOnly: true,
          recursive,
          rel: recursive ? '' : listing.rel,
          parentRel: recursive ? null : listing.parentRel,
          truncated: listing.truncated,
          total: listing.total,
          folder: bound.folder,
          note,
          message: note,
        });
      }
      if (req.method === 'POST') {
        return fail(res, 403, 'folder_read_only', ATTACHMENT_MESSAGES.linkedReadOnly);
      }
    }

    // 0.9.2 E：附件库放在 NAS 文件夹时，目录按「日期/日历 id」共享（改名不迁移），归属靠 meta.json。
    let storage;
    try {
      storage = await storageOf();
    } catch (err) {
      return fail(res, err.status || 409, err.code || 'attachment_storage_unavailable', err.message);
    }
    if (storage.mode === 'library') {
      const date = targetDateOf(parsed, target);
      if (!date) return fail(res, 400, 'attachment_due_required', MESSAGES.attachment_due_required);
      const calendarName = await calendarNameOf(userId, route.calendarId);
      const calendarDir = { calendarId: route.calendarId, calendarName };
      // 0.9.2 用户裁定：NAS 附件库与应用内共用实例限额（默认 40 MB / 20 MB），另留 100 MB 磁盘余量。
      // 0.9.30 R50/R51：读实例设置；`limits` 在生产里从未注入，读它永远回默认值。
      const libCfg = libraryLimitsOf(instanceAttachmentSettings());
      // 0.9.30 A：库附件按用户分目录，写入要带 userId 与显示名（显示名只进 meta）。
      const libCtx = {
        userId, userName: await userNameOf(userId), root: storage.root, date, ...calendarDir,
      };
      if (req.method === 'GET') {
        let result;
        try {
          result = await backends.library.list({ objectKey: key, ctx: libCtx });
        } catch (err) {
          return fail(res, err.status || 409, err.code || 'attachment_storage_unavailable', err.message);
        }
        return json(res, 200, {
          ok: true,
          items: result.items.map((item) => ({ ...item, url: `/api/v1/attachments/${item.id}` })),
          totalBytes: result.totalBytes,
          limits: {
            maxFileBytes: libCfg.effectiveFileBytes,
            maxEventBytes: libCfg.maxEventBytes,
            freeReserveBytes: libCfg.freeReserve,
            used: result.totalBytes || 0,
          },
          storage: 'library',
          objectKey: result.objectKey,
          relDir: result.relDir || '',
          folder: result.dir,
          note: '附件存放在 NAS 文件夹；FnCal 备份包含这些文件，清理请到 NAS 上做',
        });
      }
      if (req.method === 'POST') {
        let tempPath = '';
        try {
          tempPath = await nasStore.tempFileFor(storage.root);
        } catch (err) {
          return fail(res, 409, 'attachment_storage_unavailable', '附件存放文件夹不可用');
        }
        const before = await backends.library.list({ objectKey: key, ctx: libCtx }).catch(() => ({ totalBytes: 0 }));
        const room = Math.max(0, libCfg.maxEventBytes - (Number(before.totalBytes) || 0));
        if (room <= 0) {
          // 0.9.30 R50：读体前就拒，也先排空再回，否则客户端只见 ECONNRESET。
          await drainRequestBody(req);
          res.setHeader('Connection', 'close');
          return fail(res, 409, 'attachment_event_limit', eventLimitMessage(libCfg.maxEventBytes));
        }
        // 先看 Content-Length，能在读体前拒掉大文件，避免边传边断（客户端会看到连接被重置）。
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > 0) {
          const cap = Math.min(libCfg.effectiveFileBytes != null ? libCfg.effectiveFileBytes : room, room);
          if (declared > cap) {
            const tooLarge = libCfg.effectiveFileBytes != null && declared > libCfg.effectiveFileBytes;
            // 0.9.30 R50：同上（库里 49 MB 会走这一支）。
            await drainRequestBody(req);
            res.setHeader('Connection', 'close');
            return fail(
              res,
              tooLarge ? 413 : 409,
              tooLarge ? 'attachment_too_large' : 'attachment_event_limit',
              tooLarge ? tooLargeMessage(libCfg.effectiveFileBytes) : eventLimitMessage(libCfg.maxEventBytes),
            );
          }
        }
        // 0.9.6 §一·2：每用户软配额。先按 Content-Length 预判，读体前就能拒掉。
        const earlyQuota = await quotaReject(
          userId,
          Number.isFinite(declared) && declared > 0 ? declared : 0,
        );
        if (earlyQuota) {
          // 0.9.30 R50：同上。
          await drainRequestBody(req);
          res.setHeader('Connection', 'close');
          return fail(res, 413, earlyQuota.code, earlyQuota.message);
        }
        try {
          await streamBodyToFile(req, tempPath, room + 1024 * 1024);
        } catch (err) {
          await fsPromises.unlink(tempPath).catch(() => {});
          // 0.9.30 R50：先排空剩余请求体再回 413，客户端才拿得到文案。
          await drainRequestBody(req);
          res.setHeader('Connection', 'close');
          return fail(
            res,
            err.status || 413,
            err.code || 'attachment_too_large',
            err.code === 'attachment_event_limit'
              ? eventLimitMessage(libCfg.maxEventBytes)
              : singleFileTooLargeMessage(libCfg),
          );
        }
        // 声明值与实际字节可能不符：落临时文件后再按实际字节判一次，拒了就删临时文件。
        const tempStat = await fs.stat(tempPath).catch(() => null);
        const actualQuota = await quotaReject(userId, tempStat ? tempStat.size : 0);
        if (actualQuota) {
          await fsPromises.unlink(tempPath).catch(() => {});
          return fail(res, 413, actualQuota.code, actualQuota.message);
        }
        const name = safeDecode(req.headers['x-fncal-filename']) || 'file';
        try {
          const item = await backends.library.add({ objectKey: key, name, tempPath, ctx: libCtx });
          const tooBig = libCfg.effectiveFileBytes != null && Number(item.bytes) > libCfg.effectiveFileBytes;
          if (tooBig) {
            await backends.library.remove({ id: item.id, ctx: libCtx }).catch(() => null);
            return fail(res, 413, 'attachment_too_large', tooLargeMessage(libCfg.effectiveFileBytes));
          }
          if ((Number(before.totalBytes) || 0) + (Number(item.bytes) || 0) > libCfg.maxEventBytes) {
            await backends.library.remove({ id: item.id, ctx: libCtx }).catch(() => null);
            return fail(res, 409, 'attachment_event_limit', eventLimitMessage(libCfg.maxEventBytes));
          }
          return json(res, 201, { ok: true, item, storage: 'library' });
        } catch (err) {
          await fsPromises.unlink(tempPath).catch(() => {});
          if (err && err.status) return fail(res, err.status, err.code, err.message);
          if (err && err.code === 'ENOSPC') {
            return fail(res, 507, 'attachment_no_space', 'NAS 空间不足，无法保存附件');
          }
          throw err;
        }
      }
    }

    if (req.method === 'GET') {
      const { storage: _store, ...result } = await backends.app.list({
        objectKey: key,
        ctx: { userId, calendarId: route.calendarId },
      });
      return json(res, 200, { ok: true, ...result, relDir: '应用内' });
    }

    if (req.method === 'POST') {
      // 0.9.1 F.4：应用内额度来自设置。
      // 0.9.30 R50/R51：读实例设置而不是静态 `limits`（生产里没注入，读它永远回默认 20 MB）；
      // 读体上限放宽到「单文件物理上限 + 1 MB」，单文件超限由 store 用当前设置判（改设置立即生效）。
      const appCfg = appLimitsOf(instanceAttachmentSettings());
      const bodyLimit = singleFileCeilingBytes(appCfg) + 1024 * 1024;
      let data;
      try {
        data = await readBinaryBody(req, bodyLimit);
      } catch (err) {
        // 0.9.30 R50：先排空剩余请求体再回 413（早断流只让客户端看到 ECONNRESET）。
        await drainRequestBody(req);
        res.setHeader('Connection', 'close');
        return fail(
          res,
          err.status || 413,
          err.code || 'attachment_too_large',
          singleFileTooLargeMessage(appCfg),
        );
      }
      const name = safeDecode(req.headers['x-fncal-filename']) || 'file';
      // 0.9.6 §一·2：每用户软配额（应用内分支）。
      const appQuota = await quotaReject(userId, data.length);
      if (appQuota) return fail(res, 413, appQuota.code, appQuota.message);
      try {
        const item = await backends.app.add({
          objectKey: key,
          name,
          data,
          ctx: { userId, calendarId: route.calendarId },
        });
        return json(res, 201, { ok: true, item });
      } catch (err) {
        if (err && err.status) return fail(res, err.status, err.code, err.message);
        throw err;
      }
    }

    return json(res, 405, { ok: false, code: 'method_not_allowed', message: MESSAGES.method_not_allowed }, { Allow: 'GET, POST' });
  }

  /**
   * 0.9.18 N2（口径 §N2）：把 NAS 文件夹里的文件复制成该事件的普通附件。
   * - 只复制、不移动：源文件保持原位；
   * - 逐条限允许根（`resolveInsideRoots` 已挡根外、`..` 与指向根外的符号链接）；
   * - 只收常规文件；单文件、单日程上限与每用户配额沿用上传那一套；
   * - 先全部校验再复制，中途失败回滚已复制项，避免「成功一半」。
   */
  async function handleFromFolder(req, res, route, userId) {
    if (req.method !== 'POST') {
      return fail(res, 405, 'method_not_allowed', MESSAGES.method_not_allowed, { Allow: 'POST' });
    }
    // 0.9.18 N6：从 NAS 复制也是写入，迁移中同样拒绝。
    try {
      await migrator.assertUploadAllowed(userId);
    } catch (err) {
      return fail(res, err.status || 409, err.code || 'attachment_migrating', err.message);
    }

    let parsed;
    try {
      parsed = objectKeyOf(route.uid);
    } catch {
      return fail(res, 400, 'invalid_uid', '事件标识不合法');
    }
    const target = await resolveEvent(route.calendarId, parsed.base);
    if (!target) return fail(res, 404, 'event_not_found', MESSAGES.event_not_found);

    // 2026-12-06（用户）：共享日历的附件只能查看 —— 读写档也不允许新增/删除，
    // 下载 GET 照旧。归属按 ownerId 判，不看 role 的写权限。
    if (req.method !== 'GET') {
      const access = typeof store.resolveCalendarAccess === 'function'
        ? await store.resolveCalendarAccess(route.calendarId, userId).catch(() => null)
        : null;
      if (access && calendarRole(userId, access) !== ROLE.OWNER) {
        return fail(res, 403, 'attachment_shared_view_only', '共享日历的附件只能查看，不能新增或删除');
      }
    }

    let key = '';
    if (isTodoObject(target.content)) {
      key = target.uid;
    } else if (parsed.recurrenceId) {
      key = `${target.uid}::${parsed.recurrenceId}`;
    } else if (isRecurringObject(target.content)) {
      return fail(res, 400, 'attachment_needs_occurrence', MESSAGES.attachment_needs_occurrence);
    } else {
      key = target.uid;
    }

    // 绑定文件夹的日程，附件由 NAS 文件夹管理，与 POST 上传同样 403。
    const settings = await store.readUserData('settings').catch(() => null);
    const folderRoots = await rootsForRequest({ store, folderGrants, userId, settings });
    let bound = null;
    try {
      bound = await resolveBoundFolder(settings, target.content, folderRoots.roots, attachmentRootOf(instanceAttachmentSettings()));
    } catch (err) {
      return fail(res, err.status || 409, err.code || 'attachment_folder_unavailable', err.message);
    }
    if (bound) return fail(res, 403, 'folder_read_only', ATTACHMENT_MESSAGES.linkedReadOnly);

    let body;
    try {
      body = await readJsonObject(req, 128 * 1024);
    } catch (err) {
      return fail(res, err.status || 400, err.code || 'invalid_body', err.message);
    }
    const rawPaths = Array.isArray(body && body.paths) ? body.paths : [];
    const paths = [];
    for (const item of rawPaths) {
      if (typeof item !== 'string') continue;
      const tidy = item.trim();
      if (tidy) paths.push(tidy);
    }
    if (!paths.length) return fail(res, 400, 'attachment_paths_required', '请选择要挂接的文件');
    if (paths.length > FROM_FOLDER_MAX) {
      return fail(res, 400, 'attachment_paths_too_many', `一次最多挂接 ${FROM_FOLDER_MAX} 个文件`);
    }

    let storage;
    try {
      storage = await storageOf();
    } catch (err) {
      return fail(res, err.status || 409, err.code || 'attachment_storage_unavailable', err.message);
    }
    // 0.9.28 R38：只允许挂接该用户被开放目录里的文件。
    const roots = folderRoots.roots;
    if (!roots.length) {
      return fail(res, 403, 'folder_not_granted', '管理员还没有给你开放文件夹');
    }

    // 先把每一条解析成允许根内的常规文件；任何一条不合法就整单拒绝。
    const files = [];
    // 0.9.30 A：附件库根里的文件不能借「添加 NAS 文件」绕进日程（等于跨用户读私有附件）。
    // 库根取解析后的真实路径（`storage.root` 已 realpath），非库模式再回设置值。
    const attachmentRoot = storage.mode === 'library'
      ? storage.root
      : attachmentRootOf(instanceAttachmentSettings());
    for (const raw of paths) {
      let located;
      try {
        located = await resolveInsideRoots(raw, roots);
      } catch (err) {
        // 0.9.28 R38：被收窄的用户选到未授予目录，报「没有对你开放」而不是泛化的根外。
        if (folderRoots.restricted && err && err.code === 'folder_outside_root') {
          return fail(res, 403, 'folder_not_granted', '该文件夹没有对你开放，请让管理员在「其他用户 → 文件夹访问权限」里添加');
        }
        return fail(res, err.status || 400, err.code || 'folder_outside_root', err.message || '该路径不在允许的文件夹内');
      }
      if (isLibraryPath(located.real, attachmentRoot)) {
        const guard = libraryPathError('该文件夹由附件功能管理，不能在这里浏览');
        return fail(res, guard.status, guard.code, guard.message);
      }
      const stat = await fsPromises.stat(located.real).catch(() => null);
      if (!stat) return fail(res, 404, 'folder_not_found', '文件不存在或已被移动');
      if (!stat.isFile()) return fail(res, 400, 'attachment_path_not_file', '只能挂接文件，不能挂接文件夹');
      files.push({ real: located.real, name: path.basename(located.real), bytes: stat.size });
    }

    // 0.9.30 R50/R51：与 POST 同口径，读实例设置而不是静态 `limits`。
    const cfg = storage.mode === 'library'
      ? libraryLimitsOf(instanceAttachmentSettings())
      : appLimitsOf(instanceAttachmentSettings());
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    for (const file of files) {
      if (cfg.effectiveFileBytes != null && file.bytes > cfg.effectiveFileBytes) {
        return fail(res, 413, 'attachment_too_large', tooLargeMessage(cfg.effectiveFileBytes));
      }
    }
    if (totalBytes > cfg.maxEventBytes) {
      return fail(res, 409, 'attachment_event_limit', eventLimitMessage(cfg.maxEventBytes));
    }
    const overQuota = await quotaReject(userId, totalBytes);
    if (overQuota) return fail(res, 413, overQuota.code, overQuota.message);

    if (storage.mode === 'library') {
      const date = targetDateOf(parsed, target);
      if (!date) return fail(res, 400, 'attachment_due_required', MESSAGES.attachment_due_required);
      const calendarName = await calendarNameOf(userId, route.calendarId);
      const libCtx = {
        userId, userName: await userNameOf(userId), root: storage.root, date, calendarId: route.calendarId, calendarName,
      };
      const before = await backends.library.list({ objectKey: key, ctx: libCtx })
        .catch(() => ({ totalBytes: 0 }));
      if ((Number(before.totalBytes) || 0) + totalBytes > cfg.maxEventBytes) {
        return fail(res, 409, 'attachment_event_limit', eventLimitMessage(cfg.maxEventBytes));
      }
      const added = [];
      try {
        for (const file of files) {
          const tempPath = await nasStore.tempFileFor(storage.root);
          try {
            await fsPromises.copyFile(file.real, tempPath);
            added.push(await backends.library.add({ objectKey: key, name: file.name, tempPath, ctx: libCtx }));
          } finally {
            await fsPromises.unlink(tempPath).catch(() => {});
          }
        }
      } catch (err) {
        for (const item of added) {
          await backends.library.remove({ id: item.id, ctx: libCtx }).catch(() => null);
        }
        if (err && err.status) return fail(res, err.status, err.code, err.message);
        if (err && err.code === 'ENOSPC') {
          return fail(res, 507, 'attachment_no_space', 'NAS 空间不足，无法保存附件');
        }
        throw err;
      }
      return json(res, 201, { ok: true, items: added, storage: 'library', copied: added.length });
    }

    const appCtx = { userId, calendarId: route.calendarId };
    const beforeApp = await backends.app.list({ objectKey: key, ctx: appCtx }).catch(() => ({ items: [] }));
    const beforeBytes = (beforeApp.items || []).reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);
    if (beforeBytes + totalBytes > cfg.maxEventBytes) {
      return fail(res, 409, 'attachment_event_limit', eventLimitMessage(cfg.maxEventBytes));
    }
    const added = [];
    try {
      for (const file of files) {
        const data = await fsPromises.readFile(file.real);
        added.push(await backends.app.add({ objectKey: key, name: file.name, data, ctx: appCtx }));
      }
    } catch (err) {
      for (const item of added) {
        await backends.app.remove({ id: item.id, ctx: appCtx }).catch(() => null);
      }
      if (err && err.status) return fail(res, err.status, err.code, err.message);
      throw err;
    }
    return json(res, 201, { ok: true, items: added, storage: 'app', copied: added.length });
  }

  async function handleFileRoute(req, res, route, userId) {
    const settings = await store.readUserData('settings').catch(() => null);
    let nasStorage = { mode: 'app', root: '' };
    try {
      nasStorage = await storageOf();
    } catch {
      // NAS 配置不可用：退回 app 模式查找，找不到就是 404
    }
    // 0.9.1 E.6：切回应用文件夹后，旧 NAS 附件仍要能按 id 读到——
    // 契约的库后端会先按当前库根、再逐个允许根找。
    const ctx = {
      userId,
      store,
      root: nasStorage.mode === 'library' ? nasStorage.root : '',
      roots: nasStorage.mode === 'library' ? [nasStorage.root] : folderRootsOf(settings),
    };

    // F.3：带前缀的 id 直送唯一后端；只有旧 id 走一次兼容探测。
    const found = await backends.readById(route.attachmentId, ctx).catch(() => null);

    if (found) {
      const item = found.found.item || {};
      const filePath = found.found.filePath || '';
      const size = found.found.size
        || (filePath ? (await fsPromises.stat(filePath).catch(() => null))?.size : 0)
        || 0;

      if (req.method === 'DELETE') {
        let removed;
        try {
          removed = await backends.removeById(route.attachmentId, ctx);
        } catch (err) {
          return fail(res, err.status || 410, err.code || 'attachment_missing', err.message);
        }
        if (!removed) {
          // 只读绑定目录里由用户管理的文件：只能去 NAS 上删，明确 403。
          const folderItem = await locateFolderItem({ store, userId, id: route.attachmentId });
          if (folderItem) {
            forgetFolderItem(userId, route.attachmentId);
            return fail(res, 403, 'folder_read_only', MESSAGES.folder_read_only);
          }
          return fail(res, 404, 'not_found', MESSAGES.not_found);
        }
        await removeThumbnail(thumbRootOf(userId, found.storage), route.attachmentId);
        return json(res, 200, { ok: true, removed: removed.item || removed });
      }

      if (route.raw) {
        const thumbRoot = thumbRootOf(userId, found.storage);
        // 0.9.2 §8.5.1：图片先给 256px 缩略图；生成不了回退原图并标 `fallback`。
        const wantsThumb = new URL(req.url || '', 'http://local').searchParams.get('thumb') === '1';
        if (wantsThumb && thumbRoot) {
          const thumb = await ensureThumbnail({
            root: thumbRoot,
            id: route.attachmentId,
            buffer: found.storage === 'app' ? found.found.data : null,
            filePath: found.storage === 'app' ? '' : filePath,
            mime: item.mime,
            name: item.name,
            logger,
          });
          if (thumb.ok) {
            return sendFileStream(req, res, thumb.path, { name: 'thumb.jpg', mime: 'image/jpeg', size: thumb.bytes });
          }
          res.setHeader('X-FnCal-Thumb', 'fallback');
        }
        if (found.storage === 'app') {
          return sendBufferRange(req, res, found.found.data, { name: item.name, mime: item.mime });
        }
        return sendFileStream(req, res, filePath, { name: item.name, mime: item.mime, size });
      }
      if (req.method === 'GET') {
        if (found.storage !== 'app') {
          return sendFileStream(req, res, filePath, { name: item.name, mime: item.mime, size });
        }
        const inline = isInlineMime(item.mime);
        res.writeHead(200, {
          'Content-Type': item.mime,
          'Content-Length': found.found.data.length,
          // The bytes are served from the user's own calendar data; a download
          // must never be sniffed into something executable.
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': contentDisposition(item.name, inline),
          'Cache-Control': 'private, no-store',
          ...(inline ? { 'Content-Security-Policy': 'sandbox' } : {}),
        });
        return res.end(found.found.data);
      }

      return json(res, 405, { ok: false, code: 'method_not_allowed', message: MESSAGES.method_not_allowed }, { Allow: 'GET, DELETE' });
    }

    if (req.method === 'DELETE') {
      // 绑定文件夹里由用户在 NAS 上管理的文件只能去 NAS 上删；这里明确 403，不伪装成 404。
      const folderItem = await locateFolderItem({ store, userId, id: route.attachmentId });
      if (folderItem) {
        forgetFolderItem(userId, route.attachmentId);
        return fail(res, 403, 'folder_read_only', MESSAGES.folder_read_only);
      }
    }

    return fail(res, 404, 'not_found', MESSAGES.not_found);
  }

  /**
   * @param {object} identity result of `auth.authenticate` (spread by api/index.mjs)
   */
  async function handle(req, res, url, identity) {
    const userId = userIdOf(identity);
    if (!identity || !identity.ok || !userId) return fail(res, 401, 'unauthorized', MESSAGES.unauthorized);
    if (identity.via !== 'session') {
      return fail(res, 403, 'session_required', MESSAGES.session_required);
    }

    // F.5：附件判定走单点策略，与 MCP 同一套顺序与错误码。
    const action = req.method === 'GET' || req.method === 'HEAD'
      ? 'read'
      : req.method === 'DELETE' ? 'delete' : 'upload';
    const gate = decideAttachment({ credential: sessionCredential(), action });
    if (!gate.ok) return fail(res, gate.http || 403, gate.code, gate.message);

    const pathname = url.pathname;
    // 0.9.18 N2：必须在 parseEventRoute 之前判——/attachments/from-folder 不能被
    // 普通附件路由吞掉（普通路由以 /attachments 结尾）。
    const fromFolderRoute = parseFromFolderRoute(pathname);
    if (fromFolderRoute) {
      try {
        return await handleFromFolder(req, res, fromFolderRoute, userId);
      } catch (err) {
        logEvent('attachment-api-failed', { message: err && err.message, route: pathname, method: req.method });
        return fail(res, 500, 'internal', '附件操作失败');
      }
    }
    const eventRoute = parseEventRoute(pathname);
    if (eventRoute) {
      try {
        return await handleEventRoute(req, res, eventRoute, userId);
      } catch (err) {
        logEvent('attachment-api-failed', { message: err && err.message, route: pathname, method: req.method });
        return fail(res, 500, 'internal', '附件操作失败');
      }
    }

    // 0.9.6 §一·2：附件页签顶部的只读统计行（当前用户，含缩略图，按内容去重）。
    if ((req.method === 'GET' || req.method === 'HEAD')
      && url.pathname.replace(/\/$/, '') === '/api/v1/attachments/usage') {
      try {
        return json(res, 200, { ok: true, usage: await usageOf(userId) });
      } catch (err) {
        logEvent('attachment-usage-failed', { message: err && err.message });
        return fail(res, 500, 'internal', '读取附件用量失败');
      }
    }

    // 0.9.18 N6：附件存放位置迁移（当前用户）。GET 读状态，POST 执行迁移。
    if (pathname.replace(/\/$/, '') === MIGRATE_PATH) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        try {
          const status = await migrator.status(userId);
          // 0.9.19 O3：旧日期布局已不再读取，只给只读统计，提示用户自行处理。
          const legacy = await nasStore.legacyStats({ root: (instanceAttachmentSettings() || {}).attachmentRoot });
          return json(res, 200, { ok: true, status: { ...status, legacy } });
        } catch (err) {
          logEvent('attachment-migration-status-failed', { message: err && err.message });
          return fail(res, 500, 'internal', '读取迁移状态失败');
        }
      }
      if (req.method === 'POST') {
        const settings = instanceAttachmentSettings();
        const roots = folderRootsOf(settings);
        try {
          const result = await migrator.run({ userId, userName: await userNameOf(userId), roots });
          const label = result.target === 'library'
            ? `NAS 文件夹 ${result.targetLabel || ''}`.trim()
            : '应用文件夹';
          const moved = result.migrated
            ? `已迁移 ${result.migrated} 个附件到${label}`
            : `没有需要迁移的附件（当前位置：${label}）`;
          // 0.9.18 N6 复核项：两类校验结果分开写，不说含糊话。
          const parts = [];
          if (result.skippedTruncated) {
            parts.push(`${result.skippedTruncated} 条目标副本不完整，已删除副本，原文件已保留`);
          }
          if (result.skippedUnverified) {
            parts.push(`${result.skippedUnverified} 条未搬迁（无法校验），原文件已保留`);
          }
          const message = parts.length ? `${moved}；${parts.join('；')}` : moved;
          return json(res, 200, { ok: true, ...result, message });
        } catch (err) {
          logEvent('attachment-migration-failed', { message: err && err.message });
          return fail(res, err.status || 500, err.code || 'attachment_migration_failed', err && err.message ? err.message : '迁移失败');
        }
      }
      return fail(res, 405, 'method_not_allowed', MESSAGES.method_not_allowed, { Allow: 'GET, POST' });
    }

    const fileRoute = parseFileRoute(pathname);    if (fileRoute) {
      try {
        return await handleFileRoute(req, res, fileRoute, userId);
      } catch (err) {
        logEvent('attachment-api-failed', { message: err && err.message, route: pathname, method: req.method });
        return fail(res, 500, 'internal', '附件操作失败');
      }
    }

    return fail(res, 404, 'not_found', '接口不存在');
  }

  // 0.9.34 R62：不再回写死的 limits 字段（无消费者；限额统一由 attachment-limits.mjs 按实例设置算）。
  return { handle };
}
