/* 0.9.28 R38（用户 2026-11-26 04:27 定）：其他用户的文件夹访问权限。
 *
 * 背景：`settings.folderRoots` 是**每用户**设置，而 Web 端没有写它的入口
 * （0.9.16 B8），实际恒为空 → `folderRootsOf()` 回退到全部 fnOS 授权根，
 * 于是任何登录用户都能浏览、绑定全部授权目录。管理员无法按用户收窄。
 *
 * 现在：管理员在「安全设置 → 其他用户 → 文件夹访问权限」里给某个用户勾选目录，
 * 存在实例级 `<varDir>/folder-grants.json`（0600）：
 *   { version:1, users:{ <accountId>: ['/vol1/photos', ...] }, updatedAt, updatedBy }
 *
 * 有效根（非管理员）= 授予集 ∩ `folderRootsOf(settings)`：
 *   - 未授予 → 空，不回退到全部目录（用户要求：未授予时空态，不得回退）；
 *   - 授予了但 fnOS 授权已撤 → 交集为空，同样不列；
 *   - 管理员自己 → 原样走 `folderRootsOf(settings)`，不受本表限制。
 *
 * 授予项允许是允许根本身，也允许是其子目录（v1 界面只列允许根）。
 */

import fs from 'node:fs';
import path from 'node:path';

import { FOLDER_LIMITS, folderRootsOf } from './folders.mjs';
import { currentContext } from './request-context.mjs';

export const FOLDER_GRANTS_FILE = 'folder-grants.json';

const VERSION = 1;
/** 账号 id 是 UUID；这里只做形状与长度的兜底，挡掉控制字符与超长键。 */
const USER_ID_RE = /^[A-Za-z0-9._:@-]{1,64}$/;

export const FOLDER_GRANT_MESSAGES = Object.freeze({
  not_granted: '管理员还没有给你开放文件夹',
  outside: '该文件夹没有对你开放，请让管理员在「其他用户 → 文件夹访问权限」里添加',
  forbidden: '只有管理员可以设置文件夹访问权限',
  user_unknown: '没有这个用户',
  path_invalid: '只能选择「允许的文件夹」里的目录',
});

function comparable(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 同一路径（Win 下大小写不敏感）。 */
export function samePath(a, b) {
  const left = String(a || '').trim();
  const right = String(b || '').trim();
  if (!left || !right) return false;
  return comparable(left) === comparable(right);
}

/** `child` 是否等于 `parent` 或在 `parent` 之内。 */
export function withinPath(parent, child) {
  const base = comparable(parent);
  const target = comparable(child);
  if (!base || !target) return false;
  if (base === target) return true;
  return target.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

/** 单条授予路径：绝对路径、去掉尾斜杠、去重、≤ maxRoots 条。 */
export function normalizeGrantPaths(value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    let tidy = raw.trim();
    if (tidy.length > 1) tidy = tidy.replace(/[\\/]+$/, '');
    if (!tidy || !path.isAbsolute(tidy)) continue;
    if (tidy.length > FOLDER_LIMITS.maxPathLength) continue;
    if (out.some((item) => samePath(item, tidy))) continue;
    out.push(tidy);
    if (out.length >= FOLDER_LIMITS.maxRoots) break;
  }
  return out;
}

/** 只保留已知字段；读盘也走这里。空授予不落键（等价「没授予」）。 */
export function normalizeFolderGrants(input) {
  const source = input && typeof input === 'object' ? input : {};
  const rawUsers = source.users && typeof source.users === 'object' ? source.users : {};
  const users = {};
  for (const [key, value] of Object.entries(rawUsers)) {
    const id = String(key || '').trim();
    if (!USER_ID_RE.test(id)) continue;
    const paths = normalizeGrantPaths(value);
    if (paths.length) users[id] = paths;
  }
  return {
    version: VERSION,
    users,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : '',
    updatedBy: typeof source.updatedBy === 'string' ? source.updatedBy : '',
  };
}

/**
 * 实例级授予表。写盘口径与 `attachment-settings-store.mjs` 一致：
 * 0600、tmp + rename、按 `mtimeMs` 缓存、损坏回默认（不阻断浏览）。
 *
 * @param {{varDir:string, logger?:object}} options
 */
export function createFolderGrantsStore({ varDir, logger = null } = {}) {
  const filePath = path.join(varDir, FOLDER_GRANTS_FILE);
  let cache = null;
  let cacheMtime = -1;

  function read() {
    let stat = null;
    try {
      stat = fs.statSync(filePath);
    } catch {
      cache = null;
      cacheMtime = -1;
      return normalizeFolderGrants(null);
    }
    if (cache && stat.mtimeMs === cacheMtime) return cache;
    try {
      cache = normalizeFolderGrants(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    } catch (err) {
      if (logger && typeof logger.event === 'function') {
        logger.event('folder-grants-unreadable', { reason: err && err.message ? err.message : String(err) });
      }
      cache = normalizeFolderGrants(null);
    }
    cacheMtime = stat.mtimeMs;
    return cache;
  }

  /** 某个用户的授予路径（未授予回空数组）。 */
  function grantsFor(userId) {
    const id = String(userId == null ? '' : userId).trim();
    if (!id) return [];
    const value = read();
    return (value.users[id] || []).slice();
  }

  /**
   * 覆盖某个用户的授予集。空数组 = 收回全部权限。
   * 调用方负责权限判定与「路径必须落在允许根内」的校验。
   * @returns {{ok:true, value:object}|{ok:false, code:string, message:string}}
   */
  function replaceUser(userId, paths, { updatedBy = '' } = {}) {
    const id = String(userId == null ? '' : userId).trim();
    if (!USER_ID_RE.test(id)) {
      return { ok: false, code: 'folder_grant_user_unknown', message: FOLDER_GRANT_MESSAGES.user_unknown };
    }
    const current = read();
    const next = normalizeFolderGrants({
      ...current,
      users: { ...current.users, [id]: normalizeGrantPaths(paths) },
      updatedAt: new Date().toISOString(),
      updatedBy,
    });
    if (!next.users[id]) delete next.users[id];
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, filePath);
      fs.chmodSync(filePath, 0o600);
    } catch (err) {
      return {
        ok: false,
        code: 'folder_grant_unwritable',
        message: `文件夹访问权限写入失败：${err && err.message ? err.message : String(err)}`,
      };
    }
    cache = next;
    try {
      cacheMtime = fs.statSync(filePath).mtimeMs;
    } catch {
      cacheMtime = -1;
    }
    if (logger && typeof logger.event === 'function') {
      logger.event('folder-grants-updated', { userId: id, count: (next.users[id] || []).length, updatedBy });
    }
    return { ok: true, value: next };
  }

  return { filePath, read, grantsFor, replaceUser };
}

async function realish(target) {
  try {
    return await fs.promises.realpath(target);
  } catch {
    return path.resolve(String(target || ''));
  }
}

/**
 * 有效根：管理员原样，非管理员取「授予集 ∩ 允许根」。
 *
 * @param {{settings?:object, grants?:string[], admin?:boolean}} options
 * @returns {Promise<{roots:string[], restricted:boolean, grantedCount:number}>}
 */
export async function effectiveFolderRoots({ settings = null, grants = [], admin = false } = {}) {
  const base = folderRootsOf(settings);
  if (admin) return { roots: base, restricted: false, grantedCount: base.length };
  const wanted = normalizeGrantPaths(grants);
  if (!wanted.length || !base.length) return { roots: [], restricted: true, grantedCount: wanted.length };
  const baseReal = [];
  for (const root of base) baseReal.push({ root, real: await realish(root) });
  const roots = [];
  for (const want of wanted) {
    const real = await realish(want);
    // 授予项可以是允许根本身，也可以是它的子目录；父目录不会因此被列出。
    const hit = baseReal.find((item) => withinPath(item.real, real));
    if (!hit) continue;
    if (roots.some((item) => samePath(item, real))) continue;
    roots.push(real);
  }
  return { roots, restricted: true, grantedCount: wanted.length };
}

/**
 * 供附件、KV 与 MCP 复用：从请求上下文取角色，读该用户设置与授予表。
 *
 * 上下文里没有 `role` 字段（CalDAV / 审批页这些非会话通道）时按管理员处理，
 * 保持旧行为；会话通道由 `api/index.mjs` 写入 role，非管理员才受授予集约束。
 *
 * 0.9.29 R40（用户 2026-11-26 12:49「MCP与所属的用户同权限」）：MCP 通道没有
 * 会话身份，调用方可以显式传 `role`（由凭据所属账号读出），传了优先于上下文。
 * 不传时完全保持旧行为。
 *
 * @param {{store:object, folderGrants?:object, userId:string, settings?:object, role?:string}} options
 */
export async function rootsForRequest({ store, folderGrants = null, userId = '', settings = null, role = '' }) {
  const ctx = currentContext();
  // 调用方不传 userId 时按当前请求的用户算（kv / attachments 都只传 store）。
  const uid = String(userId || (ctx && ctx.userId) || '');
  const explicitRole = role === 'admin' || role === 'user' ? role : '';
  const admin = explicitRole ? explicitRole === 'admin' : (ctx ? ctx.role === undefined || ctx.role === 'admin' : false);
  const own = settings || (store && uid ? await store.readUserData('settings').catch(() => null) : null);
  const grants = folderGrants ? folderGrants.grantsFor(uid) : [];
  return effectiveFolderRoots({ settings: own, grants, admin });
}
