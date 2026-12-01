// 0.9.6（任务书 §一·1）：附件内容寻址存储的最小积木。
//
// 一个 blob 就是一份按 sha256 命名的字节：
//
//   <blobRoot>/<sha256 前两位>/<sha256>
//
// 调用方把「同内容只占一份」交给文件系统的硬链接：blob 是唯一正本，各日程
// （或 NAS 附件库里的文件名）都是它的硬链接。这样：
//   - 旧路径、旧文件名、流式下载、备份遍历全部不用改；
//   - 删除其中一处只是少一个链接，正本不动；
//   - 部署在不支持硬链接的卷上时退回「复制」，功能不坏、只是不去重。
//
// 回收站：`<blobRoot>/.trash/<时间戳>-<sha256>`，按 mtime 过期清理。
// 本模块只做字节搬运，不做引用计数；计数由调用方按自己的 meta 口径算。

import fs from 'node:fs/promises';
import path from 'node:path';

const SHA256_RE = /^[a-f0-9]{64}$/;

export function isSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}

function looksLinked(blobStat, fileStat) {
  if (!blobStat || !fileStat) return false;
  if (Number(blobStat.ino) && Number(fileStat.ino)) {
    return Number(blobStat.ino) === Number(fileStat.ino) && Number(blobStat.dev) === Number(fileStat.dev);
  }
  return false;
}

export function createBlobStore({ root, logger = null }) {
  const log = (event, detail) => {
    if (logger && typeof logger.event === 'function') logger.event(event, detail);
  };
  const trashRoot = path.join(root, '.trash');

  function blobPathOf(sha) {
    return path.join(root, sha.slice(0, 2), sha);
  }

  async function stat(sha) {
    try {
      return await fs.stat(blobPathOf(sha));
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async function has(sha) {
    return (await stat(sha)) != null;
  }

  /** 写入一份 blob（存在则复用）。`bytes` 是 Buffer。 */
  async function ensureBytes(sha, bytes) {
    const target = blobPathOf(sha);
    const existing = await stat(sha);
    if (existing) return { path: target, created: false, bytes: existing.size };
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, bytes);
    try {
      await fs.rename(tmp, target);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      // 并发下另一个请求刚写好同名 blob：接受它。
      if (err && (err.code === 'EEXIST' || err.code === 'EPERM')) {
        const again = await stat(sha);
        if (again) return { path: target, created: false, bytes: again.size };
      }
      throw err;
    }
    return { path: target, created: true, bytes: bytes.length };
  }

  /**
   * 把已存在的文件搬成 blob（用于迁移）：同卷 rename，跨卷复制后删除源。
   * 返回 `{ path, created, bytes }`；blob 已存在时源文件原样保留，由调用方决定怎么处理。
   */
  async function ensureFile(sha, filePath) {
    const target = blobPathOf(sha);
    const existing = await stat(sha);
    if (existing) return { path: target, created: false, bytes: existing.size };
    await fs.mkdir(path.dirname(target), { recursive: true });
    try {
      await fs.rename(filePath, target);
    } catch (err) {
      if (!err || err.code !== 'EXDEV') throw err;
      const data = await fs.readFile(filePath);
      await fs.writeFile(target, data);
      await fs.unlink(filePath).catch(() => {});
    }
    const stat2 = await stat(sha);
    return { path: target, created: true, bytes: stat2 ? stat2.size : 0 };
  }

  /**
   * 在 `targetPath` 放一份 blob 的链接。硬链接失败（跨卷、FAT、权限）时读 blob 复制。
   * 返回 `'link'` 或 `'copy'`。
   */
  async function linkInto(sha, targetPath) {
    const source = blobPathOf(sha);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await fs.link(source, targetPath);
      return 'link';
    } catch (err) {
      const data = await fs.readFile(source);
      await fs.writeFile(targetPath, data);
      return 'copy';
    }
  }

  async function isLinkedTo(sha, filePath) {
    const [blobStat, fileStat] = await Promise.all([stat(sha), fs.stat(filePath).catch(() => null)]);
    return looksLinked(blobStat, fileStat);
  }

  async function sizeOf(sha) {
    const found = await stat(sha);
    return found ? found.size : 0;
  }

  /** 引用归零后把 blob 移进回收站；返回是否真的移动。 */
  async function trash(sha, nowMs = Date.now()) {
    const source = blobPathOf(sha);
    const found = await stat(sha);
    if (!found) return false;
    await fs.mkdir(trashRoot, { recursive: true });
    const target = path.join(trashRoot, `${nowMs}-${sha}`);
    try {
      await fs.rename(source, target);
    } catch (err) {
      if (err && err.code === 'EXDEV') {
        await fs.copyFile(source, target);
        await fs.unlink(source).catch(() => {});
      } else {
        throw err;
      }
    }
    // rename 保留正本 mtime；回收站的 TTL 必须从**入站时间**算，
    // 否则删一个创建已久的老附件时，回收窗口会被瞬间跳过（0.9.6 §一·3 发现）。
    const when = new Date(nowMs);
    await fs.utimes(target, when, when).catch(() => {});
    log('attachment-blob-trashed', { sha, bytes: found.size });
    return true;
  }

  /** 清理回收站里超过 ttl 的 blob；返回清理条数。 */
  async function purgeTrash(ttlMs = 24 * 60 * 60 * 1000, nowMs = Date.now()) {
    let entries = [];
    try {
      entries = await fs.readdir(trashRoot, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return 0;
      throw err;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const filePath = path.join(trashRoot, entry.name);
      const info = await fs.stat(filePath).catch(() => null);
      if (!info) continue;
      if (nowMs - info.mtimeMs < ttlMs) continue;
      await fs.unlink(filePath).catch(() => {});
      removed += 1;
    }
    if (removed) log('attachment-blob-purged', { removed });
    return removed;
  }

  /** 只读统计：blob 数量与字节数。 */
  async function usage() {
    let count = 0;
    let bytes = 0;
    let prefixes = [];
    try {
      prefixes = await fs.readdir(root, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return { count: 0, bytes: 0 };
      throw err;
    }
    for (const prefix of prefixes) {
      if (!prefix.isDirectory() || prefix.name.startsWith('.')) continue;
      let files = [];
      try {
        files = await fs.readdir(path.join(root, prefix.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.isFile() || !isSha256(file.name)) continue;
        const info = await fs.stat(path.join(root, prefix.name, file.name)).catch(() => null);
        if (!info) continue;
        count += 1;
        bytes += info.size;
      }
    }
    return { count, bytes };
  }

  return {
    root,
    trashRoot,
    blobPathOf,
    stat,
    has,
    ensureBytes,
    ensureFile,
    linkInto,
    isLinkedTo,
    sizeOf,
    trash,
    purgeTrash,
    usage,
  };
}
