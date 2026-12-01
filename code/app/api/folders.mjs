// 0.9.1 · NAS 文件夹 REST（B 项，只读）。
//
//   GET  /api/v1/folders/roots        允许的根目录 + 状态
//   POST /api/v1/folders/test         { path } 只读测试（CSRF）
//   GET  /api/v1/folders/list?path=   列目录（500 条上限 + truncated）
//   GET  /api/v1/folders/file?path=   预览/下载；视频支持 Range（206/416）
//
// 会话限定；写操作一个都没有。路径必须落在设置里的允许根目录内，越权 403
// `folder_outside_root`，不存在 404 `folder_not_found`。
//
// 视频不整体进内存：`GET .../file` 按 Range 流式返回，无 Range 时 200 流式。

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

import {
  FOLDER_LIMITS,
  folderError,
  folderRootsOf,
  isVideoPath,
  listDirectory,
  mimeForPath,
  resolveInsideRoots,
  readPreviewFile,
  resolveRoots,
  testFolder,
} from '../lib/folders.mjs';
import {
  FOLDER_GRANT_MESSAGES,
  effectiveFolderRoots,
  normalizeGrantPaths,
  withinPath,
} from '../lib/folder-grants.mjs';
import { testAttachmentRoot } from '../lib/nas-attachments.mjs';
import {
  attachmentRootOf,
  filterRootsOutsideLibrary,
  isLibraryPath,
  libraryPathError,
} from '../lib/attachment-privacy.mjs';
import { authorisationEnabled, authorisedRoots, checkUserAcl, uidFromRequest } from '../lib/trim-acl.mjs';

/**
 * 0.9.19 O2（口径 `product/0.9.19-批次口径.md` §O2）：fnOS 授权状态的唯一判定。
 *
 * 「授权行」与「测试可写」必须用同一次读回结果，前端各算一次就会出现
 * 「未确认：读不到 fnOS 的权限结果」与「fnOS 授权：已开启」同页并存。
 *   - `disabled`：环境变量快照里没有授权根（本机开发/测试）；
 *   - `unknown` ：有授权根，但 `checkUserACL` 读不到结果 → 只能报未确认；
 *   - `ok`      ：读到了 ACL 结果。
 * 只回状态与原因，不回环境变量原文。
 */
export async function fnosPermission({
  uid = null,
  enabled = authorisationEnabled(),
  roots = authorisedRoots(),
  check = checkUserAcl,
} = {}) {
  const paths = (roots || [])
    .map((item) => (typeof item === 'string' ? item : item && item.path))
    .filter(Boolean);
  if (!enabled || !paths.length) return { state: 'disabled', degraded: false, reason: '', checked: 0 };
  const result = await check(uid, paths);
  if (result && result.degraded) {
    return {
      state: 'unknown',
      degraded: true,
      reason: String(result.error || '权限服务不可用').slice(0, 200),
      checked: paths.length,
    };
  }
  return { state: 'ok', degraded: false, reason: '', checked: paths.length };
}

/** fnOS 用户 id：优先网关头 `X-Trim-Userid`，本地测试退回数值 userId。 */
function aclUidOf(req, userId) {
  const fromHeader = uidFromRequest(req);
  if (fromHeader != null) return fromHeader;
  const n = Number(userId);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

const MESSAGES = {
  unauthorized: '请先登录',
  session_required: '文件夹只能在日历界面浏览',
  method_not_allowed: '不支持的请求方法',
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

function failure(res, err, fallbackMessage) {
  if (err && err.status) return fail(res, err.status, err.code || 'folder_error', err.message);
  return fail(res, 500, 'internal', fallbackMessage);
}

function readJsonBody(req, limit = 8 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const err = new Error('请求体过大');
        err.status = 413;
        reject(err);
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
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        const err = new Error('请求体不是 JSON');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function contentDisposition(name, inline) {
  const encoded = encodeURIComponent(name);
  const ascii = `FnCal-folder${path.extname(name) || '.bin'}`;
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** 单区间 Range 解析；语法不对返回 null（按无 Range 处理），不可满足返回 'unsatisfiable'。 */
export function parseRange(header, size) {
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
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return 'unsatisfiable';
  if (start >= size) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

function baseHeaders(name, mime) {
  return {
    'Content-Type': mime,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': contentDisposition(name, true),
  };
}

/** 视频/其它大文件：流式 + Range。无 Range 时 200 全量流式。 */
async function sendStream(req, res, filePath, { name, mime }) {
  const stat = await fsPromises.stat(filePath);
  const size = stat.size;
  const headers = baseHeaders(name, mime);
  const rangeHeader = req.headers.range;
  if (!rangeHeader) {
    res.writeHead(200, { ...headers, 'Content-Length': size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
    return undefined;
  }
  const range = parseRange(rangeHeader, size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
    return res.end();
  }
  if (!range) {
    res.writeHead(200, { ...headers, 'Content-Length': size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
    return undefined;
  }
  const { start, end } = range;
  res.writeHead(206, {
    ...headers,
    'Content-Length': end - start + 1,
    'Content-Range': `bytes ${start}-${end}/${size}`,
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath, { start, end }).pipe(res);
  return undefined;
}

/**
 * @param {object} options
 * @param {object} options.store file-store
 * @param {function} [options.logger]
 * @param {object} [options.folderGrants] 实例级「其他用户文件夹访问权限」表（0.9.28 R38）
 * @param {object} [options.accounts] 账号表，用于校验被授权用户是否存在
 * @param {object} [options.attachmentSettings] 实例级附件设置（0.9.30 A：取附件库根做隔离）
 */
export function createFoldersApi({
  store, logger = null, folderGrants = null, accounts = null, attachmentSettings = null,
} = {}) {
  function log(event, detail) {
    if (logger && typeof logger.event === 'function') logger.event(event, detail);
  }

  /**
   * 0.9.30 A：附件库根。库根与它下面的一切都不进通用浏览/测试/绑定，
   * 也不进「允许根」列表；拒绝时统一报 `folder_not_granted`，不暴露存在性。
   */
  function libraryRoot() {
    const instance = attachmentSettings && typeof attachmentSettings.read === 'function'
      ? attachmentSettings.read()
      : null;
    return attachmentRootOf(instance);
  }

  /** 目标落在附件库根内时回 403；解析失败回 null（交给原有错误处理）。 */
  async function libraryGuard(target, roots) {
    const attachmentRoot = libraryRoot();
    if (!attachmentRoot) return null;
    let located;
    try {
      located = await resolveInsideRoots(target, roots);
    } catch {
      return null;
    }
    return isLibraryPath(located.real, attachmentRoot) ? libraryPathError() : null;
  }

  function isAdmin(identity) {
    return Boolean(identity && identity.account && identity.account.role === 'admin');
  }

  /**
   * 本次请求的有效根目录（0.9.28 R38）。
   * 管理员：`folderRootsOf(自己的设置)`；其他用户：授予集 ∩ 允许根，未授予回空。
   */
  async function rootsContext(userId, identity) {
    const admin = isAdmin(identity);
    const settings = await store.readUserData('settings').catch(() => null);
    const grants = folderGrants ? folderGrants.grantsFor(userId) : [];
    const effective = await effectiveFolderRoots({ settings, grants, admin });
    return { ...effective, admin, settings };
  }

  async function rootsOf(userId, identity) {
    const context = await rootsContext(userId, identity);
    return resolveRoots(context.roots);
  }

  /** 空根时的拒绝：非管理员说「管理员还没有给你开放文件夹」，管理员维持原提示。 */
  function rootMissing(res, context) {
    if (!context.admin) {
      return fail(res, 403, 'folder_not_granted', FOLDER_GRANT_MESSAGES.not_granted, { restricted: true });
    }
    return fail(res, 400, 'folder_root_invalid', '请先在设置里添加允许的文件夹');
  }

  async function handleRoots(req, res, userId, identity) {
    const context = await rootsContext(userId, identity);
    // 0.9.30 A：附件库根不是「可浏览的允许根」，从列表里摘掉。
    const roots = filterRootsOutsideLibrary(await resolveRoots(context.roots), libraryRoot());
    // 0.9.19 O2：授权状态以 ACL 读回为准；`authorisationEnabled` 只留作旧客户端兼容。
    const permission = await fnosPermission({ uid: aclUidOf(req, userId) });
    return json(res, 200, {
      ok: true,
      roots,
      limits: { maxRoots: FOLDER_LIMITS.maxRoots, maxListEntries: FOLDER_LIMITS.maxListEntries, maxPathLength: FOLDER_LIMITS.maxPathLength },
      readOnly: true,
      // 0.9.28 R38：非管理员受「文件夹访问权限」约束时 restricted=true、grantedCount 是授予条数。
      restricted: context.restricted,
      grantedCount: context.grantedCount,
      // 任务书 §3.2.1：授权根只来自环境变量（启动快照），改完授权要重启 FnCal。
      authorisationEnabled: authorisationEnabled(),
      authorised: authorisedRoots(),
      permission,
    });
  }

  async function handleTest(req, res, userId, identity) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return fail(res, err.status || 400, 'bad_request', err.message || '请求不合法');
    }
    const target = String(body.path || '').trim();
    if (!target) return fail(res, 400, 'folder_not_found', '请选择要测试的文件夹');
    const context = await rootsContext(userId, identity);
    const roots = context.roots;
    if (!roots.length) return rootMissing(res, context);
    // 0.9.30 A：附件库根不可测试（管理员也拒）。
    const guard = await libraryGuard(target, roots);
    if (guard) return fail(res, guard.status, guard.code, guard.message);
    try {
      const result = await testFolder(target, roots, { uid: aclUidOf(req, userId) });
      log('folder-test', { ok: result.ok, ms: result.ms, readOnly: true });
      return json(res, 200, { ok: result.ok, ...result });
    } catch (err) {
      return failure(res, err, '文件夹测试失败');
    }
  }

  async function handleTestStorage(req, res, userId) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return fail(res, 400, 'invalid_body', '请求内容不合法');
    }
    const settings = await store.readUserData('settings').catch(() => null);
    let located;
    try {
      located = await resolveInsideRoots(String(body && body.path || ''), folderRootsOf(settings));
    } catch (err) {
      return failure(res, err, '无法使用该文件夹');
    }
    const probe = await testAttachmentRoot(located.real, { uid: aclUidOf(req, userId) });
    // 0.9.19 O2：与授权行同源，避免「未确认」与「已开启」同页并存。
    const permission = await fnosPermission({ uid: aclUidOf(req, userId) });
    if (!probe.ok) return fail(res, 400, 'attachment_root_unwritable', '文件夹不可读写');
    return json(res, 200, {
      ok: true,
      path: located.real,
      writable: probe.writable !== false,
      readable: probe.readable == null ? null : probe.readable,
      degraded: Boolean(probe.degraded),
      reason: probe.reason || '',
      message: probe.message || '',
      permission,
      readOnly: false,
    });
  }

  async function handleList(res, url, userId, identity) {
    const target = String(url.searchParams.get('path') || '').trim();
    const context = await rootsContext(userId, identity);
    const roots = context.roots;
    if (!target) {
      // 没有 path：把有效根目录当作第一层。0.9.30 A：附件库根不进这一层。
      const attachmentRoot = libraryRoot();
      const resolved = filterRootsOutsideLibrary(await resolveRoots(roots), attachmentRoot);
      return json(res, 200, {
        ok: true,
        path: '',
        parent: '',
        entries: resolved.map((root) => ({
          name: path.basename(root.path) || root.path,
          path: root.path,
          type: 'dir',
          bytes: null,
          mtime: null,
          mime: null,
          kind: null,
          previewable: false,
          root: true,
          readable: root.readable,
        })),
        truncated: false,
        total: resolved.length,
        // 0.9.16 B8（口径 §B8 目标 3）：根层空态要能分两句——未启用授权 / 收窄到 0。
        // 只回状态数字，不回环境变量原文。
        authorisation: {
          enabled: authorisationEnabled(),
          authorisedCount: authorisedRoots().length,
          effectiveCount: resolved.length,
        },
        // 0.9.28 R38：非管理员还要能区分「fnOS 没授权」与「管理员还没给你开放文件夹」。
        grant: { restricted: context.restricted, grantedCount: context.grantedCount },
      });
    }
    if (!roots.length) return rootMissing(res, context);
    // 0.9.30 A：附件库根与库内子目录一律 403 `folder_not_granted`，不区分存在性。
    const guard = await libraryGuard(target, roots);
    if (guard) return fail(res, guard.status, guard.code, guard.message);
    try {
      const listing = await listDirectory(target, roots, { hidePaths: [libraryRoot()] });
      return json(res, 200, { ok: true, ...listing });
    } catch (err) {
      // 0.9.28 R38：被收窄的用户访问未授予目录，报「没有对你开放」而不是泛化的根外。
      if (context.restricted && err && err.code === 'folder_outside_root') {
        return json(res, 403, {
          ok: false,
          code: 'folder_not_granted',
          message: FOLDER_GRANT_MESSAGES.outside,
          restricted: true,
        });
      }
      return failure(res, err, '无法列出文件夹');
    }
  }

  async function handleFile(req, res, url, userId, identity) {
    const target = String(url.searchParams.get('path') || '').trim();
    if (!target) return fail(res, 400, 'folder_not_found', '缺少文件路径');
    const context = await rootsContext(userId, identity);
    const roots = context.roots;
    if (!roots.length) return rootMissing(res, context);
    // 0.9.30 A：库内文件不能借通用预览/下载（含 Range 流式）读出来。
    const libraryGuardHit = await libraryGuard(target, roots);
    if (libraryGuardHit) {
      return fail(res, libraryGuardHit.status, libraryGuardHit.code, libraryGuardHit.message);
    }
    // 视频总是流式（支持 Range）；其它类型只要客户端要 Range 也直接流式，
    // 这样 2 GB 以上的文件永远不会整段进内存（也不受 64 MB 预览上限影响）。
    if (req.headers && req.headers.range) {
      let resolved;
      try {
        resolved = await resolveInsideRoots(target, roots);
      } catch (err) {
        return failure(res, err, '无法读取文件');
      }
      const name = path.basename(resolved.real);
      return sendStream(req, res, resolved.real, { name, mime: mimeForPath(name) });
    }
    let preview;
    try {
      preview = await readPreviewFile(target, roots);
    } catch (err) {
      return failure(res, err, '无法读取文件');
    }
    if (preview.kind === 'video' || isVideoPath(preview.name)) {
      return sendStream(req, res, preview.path, { name: preview.name, mime: preview.mime });
    }
    if (!preview.inline) {
      res.writeHead(200, {
        ...baseHeaders(preview.name, preview.mime),
        'Content-Length': preview.bytes.length,
        'Content-Disposition': contentDisposition(preview.name, false),
        ...(/(svg|html)/i.test(preview.mime) ? { 'Content-Security-Policy': 'sandbox' } : {}),
      });
      return res.end(preview.bytes);
    }
    res.writeHead(200, {
      ...baseHeaders(preview.name, preview.mime),
      'Content-Length': preview.bytes.length,
      ...(preview.truncated ? { 'X-FnCal-Truncated': '1' } : {}),
    });
    return res.end(preview.bytes);
  }

  /**
   * 0.9.28 R38：管理员读写「其他用户的文件夹访问权限」。
   * GET 回当前授予表 + 可作为选项的允许根；PUT 覆盖某个用户的授予集（空数组 = 收回）。
   */
  async function handleGrantsGet(req, res, identity) {
    if (!folderGrants) return fail(res, 501, 'folder_grants_unavailable', '文件夹访问权限不可用');
    if (!isAdmin(identity)) return fail(res, 403, 'folder_grant_forbidden', FOLDER_GRANT_MESSAGES.forbidden);
    const context = await rootsContext(identity.account.id, identity);
    let users = [];
    if (accounts && typeof accounts.listPublic === 'function') {
      users = (await accounts.listPublic()).map((item) => ({
        id: item.id,
        username: item.username,
        displayName: item.displayName || item.username,
        role: item.role,
        paths: folderGrants.grantsFor(item.id),
      }));
    }
    return json(res, 200, {
      ok: true,
      grants: folderGrants.read().users,
      users,
      roots: await resolveRoots(context.roots),
      updatedAt: folderGrants.read().updatedAt,
      updatedBy: folderGrants.read().updatedBy,
    });
  }

  async function handleGrantsPut(req, res, identity) {
    if (!folderGrants) return fail(res, 501, 'folder_grants_unavailable', '文件夹访问权限不可用');
    if (!isAdmin(identity)) return fail(res, 403, 'folder_grant_forbidden', FOLDER_GRANT_MESSAGES.forbidden);
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return fail(res, err.status || 400, 'bad_request', err.message || '请求不合法');
    }
    const targetUser = String(body.userId || '').trim();
    if (!targetUser) return fail(res, 400, 'folder_grant_user_unknown', FOLDER_GRANT_MESSAGES.user_unknown);
    if (accounts && typeof accounts.findById === 'function') {
      const found = await accounts.findById(targetUser).catch(() => null);
      if (!found) return fail(res, 400, 'folder_grant_user_unknown', FOLDER_GRANT_MESSAGES.user_unknown);
    }
    const context = await rootsContext(identity.account.id, identity);
    const allowed = context.roots;
    const raw = Array.isArray(body.paths) ? body.paths : [];
    const paths = [];
    for (const item of raw) {
      const tidy = normalizeGrantPaths([item])[0];
      if (!tidy) return fail(res, 400, 'folder_grant_path_invalid', FOLDER_GRANT_MESSAGES.path_invalid);
      // 授予项必须是管理员自己的允许根（或它的子目录），不能凭空指定目录。
      if (!allowed.some((root) => withinPath(root, tidy))) {
        return fail(res, 400, 'folder_grant_outside_root', FOLDER_GRANT_MESSAGES.path_invalid, {
          path: tidy,
          roots: allowed,
        });
      }
      if (!paths.some((item2) => item2 === tidy)) paths.push(tidy);
    }
    const result = folderGrants.replaceUser(targetUser, paths, {
      updatedBy: (identity.account && identity.account.username) || '',
    });
    if (!result.ok) return fail(res, 400, result.code, result.message);
    log('folder-grants-updated', { userId: targetUser, count: paths.length });
    return json(res, 200, { ok: true, userId: targetUser, paths, grants: result.value.users });
  }

  /**
   * @param {object} identity result of `auth.authenticate`
   * @param {boolean} csrfOk result of `auth.validateCsrf`
   */
  async function handle(req, res, url, identity, csrfOk = false) {
    const userId = identity && identity.account ? identity.account.id : '';
    if (!identity || !identity.ok || !userId) return fail(res, 401, 'unauthorized', MESSAGES.unauthorized);
    if (identity.via !== 'session') {
      return fail(res, 403, 'session_required', MESSAGES.session_required);
    }
    const pathname = url.pathname;
    try {
      if (pathname === '/api/v1/folders/roots') {
        if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', MESSAGES.method_not_allowed);
        return await handleRoots(req, res, userId, identity);
      }
      if (pathname === '/api/v1/folders/test') {
        if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', MESSAGES.method_not_allowed);
        if (!csrfOk) return fail(res, 403, 'csrf', 'CSRF 校验失败，请刷新后重试');
        return await handleTest(req, res, userId, identity);
      }
      // 0.9.1（E.1）：附件存放位置选 NAS 时的一次性读写测试（会建一个临时文件再删）。
      if (pathname === '/api/v1/folders/test-storage') {
        if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', MESSAGES.method_not_allowed);
        if (!csrfOk) return fail(res, 403, 'csrf', 'CSRF 校验失败，请刷新后重试');
        return await handleTestStorage(req, res, userId);
      }
      // 0.9.28 R38：其他用户的文件夹访问权限（仅管理员；写要 CSRF）。
      if (pathname === '/api/v1/folders/grants') {
        if (req.method === 'GET') return await handleGrantsGet(req, res, identity);
        if (req.method === 'PUT') {
          if (!csrfOk) return fail(res, 403, 'csrf', 'CSRF 校验失败，请刷新后重试');
          return await handleGrantsPut(req, res, identity);
        }
        return fail(res, 405, 'method_not_allowed', MESSAGES.method_not_allowed);
      }
      if (pathname === '/api/v1/folders/list') {
        if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', MESSAGES.method_not_allowed);
        return await handleList(res, url, userId, identity);
      }
      if (pathname === '/api/v1/folders/file') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return fail(res, 405, 'method_not_allowed', MESSAGES.method_not_allowed);
        }
        return await handleFile(req, res, url, userId, identity);
      }
      return fail(res, 404, 'not_found', '接口不存在');
    } catch (err) {
      log('folder-api-failed', {
        message: err && err.message,
        route: pathname,
        method: req.method,
      });
      return failure(res, err, '文件夹操作失败');
    }
  }

  return { handle, limits: { ...FOLDER_LIMITS }, readOnly: true };
}
