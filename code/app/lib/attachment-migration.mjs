// 0.9.18 N6（口径 `product/0.9.18-批次口径.md` N6 节）：
// 附件存放位置迁移 —— 应用文件夹 ⇄ NAS 附件库。
//
// 六条最小可用验收（写进 `M5-0.9.18-N6-迁移记录.md`）：
//   ① 未迁移时按钮可见可点；② 迁移中禁止再点、禁止上传；
//   ③ 成功给中文提示含条数与目标位置；④ 失败回滚原位置、不半途丢文件；
//   ⑤ 双向可迁；⑥ 界面像素由用户真机看。
//
// 做法（安全优先）：
//   - 先复制到目标位置，**全部复制成功后才删源**；任何一步失败就把已复制的目标条目删掉，
//     源不动，所以失败不会丢文件。
//   - 删源前再逐项校验目标字节数与源一致；不一致（写盘截断/磁盘写满）的项**不删源**，
//     计入 skipped 并在状态里给中文 message（0.9.18 N6 复核项）。
//   - 迁移期间在 `<userDir>/.data/attachment-migration.json` 写 running 标记，
//     上传接口据此返回 409 `attachment_migrating`。标记超过 15 分钟视为陈旧（进程崩溃）。
//   - 两侧统一按事件 id 分层：应用内 `<calendarId>/attachments/<事件目录>/`，
//     NAS 库 `<attachmentRoot>/<calendarId>/<事件目录>/`（0.9.18 N6 起）。
//     旧 NAS 日期目录 `<root>/<YYYY-MM-DD>/<日历id>/`：0.9.19 O3 起不再兼容，
//     既不读取也不迁移；只由设置页统计条数提示用户自行处理。

import fs from 'node:fs/promises';
import path from 'node:path';

import { attachmentStorageOf } from './nas-attachments.mjs';
import { bareAttachmentId } from './attachment-limits.mjs';

const STATE_NAME = 'attachment-migration.json';
const LEGACY_NAME_SAFE_RE = /[\\/:*?"<>|]/g;
const RUNNING_TTL_MS = 15 * 60 * 1000;

function migrationError(code, status, message) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

export function createAttachmentMigrator({
  store, appStore, nasStore, settingsOf = () => null, logger = null,
}) {
  const logEvent = (event, detail = {}) => {
    if (logger && typeof logger.event === 'function') logger.event(event, detail);
  };

  function statePathOf(userId) {
    return path.join(store.userPaths(userId).userDir, '.data', STATE_NAME);
  }

  async function readState(userId) {
    try {
      const parsed = JSON.parse(await fs.readFile(statePathOf(userId), 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      if (err && err.code === 'ENOENT') return {};
      logEvent('attachment-migration-state-unreadable', { message: err && err.message });
      return {};
    }
  }

  async function writeState(userId, state) {
    const target = statePathOf(userId);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await fs.rename(tmp, target);
  }

  function isRunning(state) {
    if (!state || state.running !== true) return false;
    const started = Date.parse(state.startedAt || 0);
    if (!Number.isFinite(started)) return true;
    return Date.now() - started < RUNNING_TTL_MS;
  }

  async function status(userId) {
    const state = await readState(userId);
    return {
      running: isRunning(state),
      target: typeof state.target === 'string' ? state.target : '',
      migrated: Number.isFinite(state.migrated) ? state.migrated : 0,
      skipped: Number.isFinite(state.skipped) ? state.skipped : 0,
      skippedTruncated: Number.isFinite(state.skippedTruncated) ? state.skippedTruncated : 0,
      skippedUnverified: Number.isFinite(state.skippedUnverified) ? state.skippedUnverified : 0,
      message: typeof state.message === 'string' ? state.message : '',
      doneAt: typeof state.doneAt === 'string' ? state.doneAt : '',
      startedAt: typeof state.startedAt === 'string' ? state.startedAt : '',
    };
  }

  /** 上传前调用：迁移中直接 409（防止两边同时写）。 */
  async function assertUploadAllowed(userId) {
    const state = await readState(userId);
    if (isRunning(state)) {
      throw migrationError('attachment_migrating', 409, '正在迁移附件，请稍候再上传');
    }
  }

  async function calendarMetaOf(userId, calendarId) {
    try {
      const paths = store.calendarPaths(userId, calendarId);
      const meta = JSON.parse(await fs.readFile(paths.metaPath, 'utf8'));
      const name = meta && typeof meta.displayName === 'string' ? meta.displayName.trim() : '';
      return { calendarId, calendarName: name || String(calendarId) };
    } catch {
      return { calendarId, calendarName: String(calendarId) };
    }
  }

  /** 应用内所有附件条目（含文件路径）。 */
  async function listAppItems(userId) {
    const out = [];
    const calendars = await store.listCalendars(userId).catch(() => []);
    for (const entry of calendars || []) {
      const calendarId = typeof entry === 'string' ? entry : (entry && entry.id);
      if (!calendarId) continue;
      const { calendarName } = await calendarMetaOf(userId, calendarId);
      const dirRoot = path.join(store.calendarPaths(userId, calendarId).calendarDir, 'attachments');
      let dirs = [];
      try {
        dirs = await fs.readdir(dirRoot, { withFileTypes: true });
      } catch {
        dirs = [];
      }
      for (const dirEntry of dirs) {
        if (!dirEntry.isDirectory() || dirEntry.name.startsWith('.')) continue;
        const dir = path.join(dirRoot, dirEntry.name);
        let meta = null;
        try {
          meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf8'));
        } catch {
          continue;
        }
        const objectKey = meta && typeof meta.objectKey === 'string' && meta.objectKey
          ? meta.objectKey
          : dirEntry.name;
        const items = Array.isArray(meta && meta.items) ? meta.items : [];
        for (const item of items) {
          if (!item || typeof item.id !== 'string' || typeof item.name !== 'string') continue;
          const fileName = typeof item.file === 'string' && item.file
            ? item.file
            : `${bareAttachmentId(item.id)}_${item.name}`;
          out.push({ storage: 'app', calendarId, calendarName, objectKey, item, filePath: path.join(dir, fileName) });
        }
      }
    }
    return out;
  }

  /**
   * NAS 附件库当前根下所有附件条目。
   * 0.9.19 O3：只扫新布局 `<日历>/<事件>`；旧的 `<日期>/<日历>` 目录不再兼容。
   * 统一走 `nasStore.scanDirs`。
   */
  async function listLibraryItems({ root, userId, calendarIds }) {
    const out = [];
    let dirs = [];
    try {
      dirs = await nasStore.scanDirs(root);
    } catch {
      return out;
    }
    for (const dir of dirs) {
      // 0.9.30 A：只搬本用户目录；旧布局（userId 空串）仍按原样列出，迁移时能读。
      const owner = typeof dir.userId === 'string' ? dir.userId : '';
      if (owner && userId && owner !== userId) continue;
      const calendarId = typeof dir.calendarId === 'string' ? dir.calendarId : '';
      if (calendarIds && calendarId && !calendarIds.has(calendarId)) continue;
      const calendarName = typeof dir.calendarName === 'string' ? dir.calendarName : '';
      const entries = dir.meta && typeof dir.meta.entries === 'object' && dir.meta.entries ? dir.meta.entries : {};
      for (const [objectKey, items] of Object.entries(entries)) {
        for (const item of Array.isArray(items) ? items : []) {
          if (!item || typeof item.id !== 'string' || typeof item.file !== 'string') continue;
          out.push({
            storage: 'library',
            calendarId,
            calendarName,
            objectKey,
            item,
            filePath: path.join(dir.dir, item.file),
            relDir: dir.relDir,
          });
        }
      }
    }
    return out;
  }

  async function deleteCreated(created, root) {
    let removed = 0;
    for (const entry of created.slice().reverse()) {
      try {
        if (entry.storage === 'library') {
          await nasStore.removeAttachment({ root, userId: entry.userId, attachmentId: entry.id });
        } else {
          await appStore.removeAttachment({ userId: entry.userId, attachmentId: entry.id });
        }
        removed += 1;
      } catch (err) {
        logEvent('attachment-migration-rollback-item-failed', {
          id: entry.id, storage: entry.storage, message: err && err.message,
        });
      }
    }
    return removed;
  }

  async function deleteSources(items) {
    let removed = 0;
    for (const entry of items) {
      try {
        if (entry.storage === 'app') {
          await appStore.removeAttachment({ userId: entry.userId, attachmentId: entry.item.id });
        } else {
          await nasStore.removeAttachment({
            root: entry.root, userId: entry.userId, attachmentId: entry.item.id,
          });
        }
        removed += 1;
      } catch (err) {
        // 源删不掉不阻断：目标已有可用副本，最多是重复占空间，下次迁移会再看到它。
        logEvent('attachment-migration-source-delete-failed', {
          id: entry.item.id, storage: entry.storage, message: err && err.message,
        });
      }
    }
    return removed;
  }

  /** 目标侧实际落盘字节数；取不到返回 null。 */
  async function targetSizeOf(entry, targetRoot) {
    try {
      if (entry.storage === 'library') {
        const found = await nasStore.locate({
          root: targetRoot, userId: entry.userId, attachmentId: entry.id,
        });
        if (!found || !found.filePath) {
          logEvent('attachment-migration-target-missing', { storage: entry.storage, id: entry.id });
          return null;
        }
        return (await fs.stat(found.filePath)).size;
      }
      // 应用内 store 只暴露 `readAttachment`（无 locate 文件路径），直接按落盘字节算。
      const found = await appStore.readAttachment({ userId: entry.userId, attachmentId: entry.id });
      if (!found || !found.data) {
        logEvent('attachment-migration-target-missing', { storage: entry.storage, id: entry.id });
        return null;
      }
      return found.data.length;
    } catch (err) {
      logEvent('attachment-migration-target-stat-failed', {
        storage: entry.storage, id: entry.id, message: err && err.message,
      });
      return null;
    }
  }

  /** 删掉目标侧已确认不完整的副本；删失败只记日志，不影响其它项。 */
  async function cleanupBrokenTarget(entry, targetRoot) {
    try {
      if (entry.storage === 'library') {
        await nasStore.removeAttachment({
          root: targetRoot, userId: entry.userId, attachmentId: entry.id,
        });
      } else {
        await appStore.removeAttachment({ userId: entry.userId, attachmentId: entry.id });
      }
    } catch (err) {
      logEvent('attachment-migration-cleanup-failed', {
        storage: entry.storage, id: entry.id, message: err && err.message,
      });
    }
  }

  /**
   * 删源前逐项校验（0.9.18 N6 复核项）：
   * NAS 写盘或磁盘写满时目标可能是截断文件，字节数与源不一致就不许删源，
   * 否则用户附件会丢。分两类：
   *   - truncated：字节数能读到但与源不一致 → 目标副本确认不完整，删掉目标副本、保留源；
   *   - unverified：字节数读不到、无法判定 → 两边都保留，只标记未搬迁。
   */
  async function verifyCreated(created, targetRoot) {
    const verified = [];
    const truncated = [];
    const unverified = [];
    for (const entry of created) {
      const actualSize = await targetSizeOf(entry, targetRoot);
      if (actualSize == null) unverified.push(entry);
      else if (actualSize === entry.sourceSize) verified.push(entry);
      else truncated.push({ ...entry, actualSize });
    }
    for (const entry of truncated) await cleanupBrokenTarget(entry, targetRoot);
    return { verified, truncated, unverified };
  }

  /**
   * 迁移到当前设置里的存放位置（另一端是源）。
   * @returns {Promise<{migrated:number, target:'app'|'library', targetLabel:string, skipped:number, message:string}>}
   */
  async function run({ userId, userName = '', roots = [] } = {}) {
    if (!userId) throw migrationError('invalid_user', 400, '缺少用户身份');
    const previous = await readState(userId);
    if (isRunning(previous)) throw migrationError('attachment_migrating', 409, '正在迁移附件，请稍候');

    const settings = settingsOf() || {};
    const target = settings.attachmentStorage === 'library' ? 'library' : 'app';
    const calendarIds = new Set((await store.listCalendars(userId).catch(() => []) || []).map((entry) => (
      typeof entry === 'string' ? entry : entry && entry.id
    )).filter(Boolean));

    let targetRoot = '';
    if (target === 'library') {
      const resolved = await attachmentStorageOf({ ...settings, attachmentStorage: 'library' }, { roots });
      targetRoot = resolved.root;
    } else if (settings.attachmentRoot) {
      // 源根：库→应用仍要能找到库；配错时视为没有库附件。
      try {
        const resolved = await attachmentStorageOf({ ...settings, attachmentStorage: 'library' }, { roots });
        targetRoot = resolved.root;
      } catch {
        targetRoot = '';
      }
    }

    await writeState(userId, {
      running: true,
      startedAt: new Date().toISOString(),
      target,
      migrated: 0,
    });
    logEvent('attachment-migration-started', { target });

    const created = [];
    const sources = [];
    try {
      if (target === 'library') {
        // 0.9.30 A 方案一：旧布局（`<根>/<日历id>/<事件目录>`）先搬到首个管理员名下，
        // 再按新布局 `<根>/<userId>/<日历id>/<事件目录>` 读写；失败会回滚原位置。
        if (targetRoot) {
          const legacyMoved = await nasStore.migrateLegacyLayout({
            root: targetRoot, userId, userName,
          });
          if (legacyMoved.moved) logEvent('attachment-legacy-layout-migrated', legacyMoved);
        }
        const appItems = await listAppItems(userId);
        sources.push(...appItems.map((entry, index) => ({ ...entry, userId, sourceKey: `app-${index}` })));
        for (const entry of sources) {
          const data = await fs.readFile(entry.filePath);
          const tempPath = await nasStore.tempFileFor(targetRoot);
          await fs.writeFile(tempPath, data);
          // 0.9.18 N6：库侧已按事件 id 分层，不再按今天日期建目录（`date` 参数保留兼容）。
          // 0.9.30 A：库写入必须带归属，目录名用不可改的 userId，显示名只进 meta。
          const added = await nasStore.addAttachment({
            root: targetRoot,
            userId,
            userName,
            objectKey: entry.objectKey,
            calendarId: entry.calendarId,
            calendarName: entry.calendarName,
            name: entry.item.name,
            tempPath,
          });
          await fs.unlink(tempPath).catch(() => {});
          created.push({
            storage: 'library', userId, id: added.id, sourceKey: entry.sourceKey, sourceSize: data.length,
          });
        }
      } else {
        const libraryItems = targetRoot
          ? await listLibraryItems({ root: targetRoot, userId, calendarIds })
          : [];
        sources.push(...libraryItems.map((entry, index) => ({ ...entry, root: targetRoot, userId, sourceKey: `lib-${index}` })));
        for (const entry of sources) {
          const data = await fs.readFile(entry.filePath);
          const added = await appStore.addAttachment({
            userId,
            calendarId: entry.calendarId,
            key: entry.objectKey,
            name: entry.item.name,
            data,
          });
          created.push({
            storage: 'app', userId, id: added.id, sourceKey: entry.sourceKey, sourceSize: data.length,
          });
        }
      }
    } catch (err) {
      const rolledBack = await deleteCreated(created, targetRoot);
      await writeState(userId, {
        running: false,
        failedAt: new Date().toISOString(),
        target,
        migrated: 0,
        rolledBack,
        message: err && err.message ? err.message : String(err),
      });
      logEvent('attachment-migration-failed', {
        target, rolledBack, message: err && err.message,
      });
      const wrapped = migrationError(
        'attachment_migration_failed',
        err && err.status ? err.status : 500,
        `迁移失败，已回滚到原位置：${err && err.message ? err.message : '未知错误'}`,
      );
      wrapped.cause = err;
      throw wrapped;
    }

    // 0.9.18 N6：删源前逐项校验目标字节数；分「目标不完整」与「无法校验」两类，
    // 不整体失败（能搬的搬完），状态里分别计数并给中文 message。
    const { verified, truncated, unverified } = await verifyCreated(created, targetRoot);
    const skippedCount = truncated.length + unverified.length;
    if (truncated.length > 0) {
      logEvent('attachment-migration-verify-failed', {
        target, kind: 'truncated', skipped: truncated.length, ids: truncated.map((entry) => entry.id),
      });
    }
    if (unverified.length > 0) {
      logEvent('attachment-migration-verify-failed', {
        target, kind: 'unverified', skipped: unverified.length, ids: unverified.map((entry) => entry.id),
      });
    }
    const verifiedKeys = new Set(verified.map((entry) => entry.sourceKey));
    const removed = await deleteSources(sources.filter((entry) => verifiedKeys.has(entry.sourceKey)));
    const messageParts = [];
    if (truncated.length > 0) {
      messageParts.push(`${truncated.length} 条目标副本不完整，已删除副本，原文件已保留`);
    }
    if (unverified.length > 0) {
      messageParts.push(`${unverified.length} 条未搬迁（无法校验），原文件已保留`);
    }
    const message = messageParts.join('；');
    await writeState(userId, {
      running: false,
      doneAt: new Date().toISOString(),
      target,
      migrated: verified.length,
      removed,
      skipped: skippedCount,
      skippedTruncated: truncated.length,
      skippedUnverified: unverified.length,
      message,
    });
    logEvent('attachment-migration-done', {
      target,
      migrated: verified.length,
      removed,
      skipped: skippedCount,
      skippedTruncated: truncated.length,
      skippedUnverified: unverified.length,
    });
    return {
      migrated: verified.length,
      skipped: skippedCount,
      skippedTruncated: truncated.length,
      skippedUnverified: unverified.length,
      message,
      target,
      targetLabel: target === 'library' ? targetRoot : '',
    };
  }

  return {
    run,
    status,
    assertUploadAllowed,
    // 测试可用的内部函数（不在接口层暴露）。
    listAppItems,
    listLibraryItems,
  };
}
