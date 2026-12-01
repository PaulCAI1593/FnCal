// 0.9.30 A：附件库与 NAS 浏览的隔离。
//
// 用户裁定（2026-11-26）：
// 1. NAS 附件库按用户分目录：`<attachmentRoot>/<userId>/<日历id>/<事件目录>/`；
// 2. 附件库根整体排除在「选择 NAS 文件夹 / 绑定文件夹 / 添加 NAS 文件」的
//    可浏览范围之外，通用浏览永远看不到别人（也看不到自己）的库目录；
// 3. 越界返回 `folder_not_granted` 一类错误，不暴露目录是否存在。
//
// 这里只放纯路径判定，不读写磁盘，避免和 folders / nas-attachments 互相依赖。

import path from 'node:path';

/** 库根下的内部工作目录（blobs / trash / tmp / thumbs），任何浏览都要隐藏。 */
export const NAS_HIDDEN_DIR = '.fncal';

/** 历史版本可能出现的另一写法，为兼容一并隐藏。 */
export const NAS_HIDDEN_PREFIX = '.fncal-';

export function safeResolve(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) return '';
  try {
    return path.resolve(raw);
  } catch {
    return '';
  }
}

/** child 与 parent 相同，或 child 在 parent 之下（按路径段，不是字符串前缀）。 */
export function sameOrInside(child, parent) {
  const c = safeResolve(child);
  const p = safeResolve(parent);
  if (!c || !p) return false;
  if (c === p) return true;
  const prefix = p.endsWith(path.sep) ? p : `${p}${path.sep}`;
  return c.startsWith(prefix);
}

/** 设置里的附件库根；未配置或为空时回空串（表示没有库根可保护）。 */
export function attachmentRootOf(settings) {
  if (!settings) return '';
  return safeResolve(settings.attachmentRoot);
}

/** 名字是不是 `Attachment` 视角的内部目录。 */
export function isHiddenNasName(name) {
  const value = String(name || '');
  return value === NAS_HIDDEN_DIR || value.startsWith(NAS_HIDDEN_PREFIX);
}

/** 允许根里去掉落在附件库根内的条目（库根本身不该成为浏览根）。 */
export function filterRootsOutsideLibrary(roots, attachmentRoot) {
  if (!attachmentRoot) return Array.isArray(roots) ? roots : [];
  return (Array.isArray(roots) ? roots : []).filter((root) => {
    const value = typeof root === 'string' ? root : (root && (root.real || root.path));
    return !sameOrInside(value, attachmentRoot);
  });
}

/**
 * 通用浏览/绑定是否要拒绝这个路径。
 * @returns {boolean} true = 落在附件库根内，必须拒绝
 */
export function isLibraryPath(target, attachmentRoot) {
  if (!attachmentRoot) return false;
  return sameOrInside(target, attachmentRoot);
}

/** 统一拒绝体：不区分「存在但无权限」与「不存在」，避免探测。 */
export function libraryPathError(message = '该文件夹由附件功能管理，不能在这里浏览') {
  const err = new Error(message);
  err.code = 'folder_not_granted';
  err.status = 403;
  return err;
}
