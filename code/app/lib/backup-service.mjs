// 0.9.2（任务书 §三·三）：按用户的备份服务：收集、打包、上传、保留、调度、恢复。
//
// 一切按调用者本人：userId 由会话决定，接口没有 userId 参数；管理员也不能备份别人。
// 包不设大小上限；磁盘写满才失败（ENOSPC → `backup_no_space`），开始前留 1 GB 余量。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import { runWithContext } from './request-context.mjs';
import {
  ArchiveWriter,
  extractArchive,
  digestEntries,
  sha256File,
  backupFileName,
  BACKUP_NAME_PREFIX,
  sanitizeOwnerName,
  isBackupFileName,
  isSafetyBackupName,
} from './backup-archive.mjs';
import { DestinationError, createDestination } from './backup-destinations.mjs';
import { createRestoreLock } from './restore-lock.mjs';

/**
 * 0.9.17 D1：解压失败（zip 头、截断的 gzip、空文件等）统一转成中文的 `backup_invalid`，
 * 不把 zlib 的英文报错抛到界面；已有业务码原样抛出。
 */
function rethrowArchiveError(err) {
  if (err instanceof DestinationError) throw err;
  throw new DestinationError('backup_invalid', '不是 FnCal 备份包（压缩包损坏或内容不完整）');
}
import {
  BACKUP_ENC_SUFFIX,
  BackupCryptoError,
  decryptFileTo,
  encryptFileTo,
  isEncryptedFile,
  masterKeyOf,
} from './backup-crypto.mjs';
import {
  BACKUP_FORMAT,
  createBackupSettingsStore,
  describeError,
  hasAnyScope,
  nextRunAt,
  nextRunAtAfter,
  catchupState,
  RUN_HISTORY_LIMIT,
  normalizeSettings,
  viewOf,
} from './backup-settings.mjs';
import { dirNameOf, safeAttachmentName } from './attachments.mjs';
import { bareAttachmentId } from './attachment-limits.mjs';

const GLOBAL_MAX_RUNNING = 2;
const GLOBAL_MAX_QUEUE = 5;
const MIN_FREE_BYTES = 1024 * 1024 * 1024;
// 0.9.16 B12（派单 m01933）：文件名改用 `FnCal-backup-<用户>-<时间戳>-manual|auto|safety.tar.gz`。
// 旧前缀常量只用于兼容旧包（0.9.15 及更早写出的备份）。
const BACKUP_PREFIX = 'FnCal-备份-';
const SAFETY_PREFIX = 'FnCal-安全备份-';
const SAFETY_SUFFIX_RE = /-(?:manual|auto)(-\d+)?(\.tar\.gz(?:\.enc)?)$/;

function withUser(userId, fn) {
  return runWithContext({ userId }, fn);
}

function jsonBuffer(value) {
  return Buffer.from(JSON.stringify(value, null, 2), 'utf8');
}

function sanitizeCredentials(raw) {
  if (!raw || !Array.isArray(raw.credentials)) return null;
  return {
    version: 1,
    credentials: raw.credentials.map((item) => {
      const copy = { ...item };
      delete copy.tokenHash;
      delete copy.pinHash;
      delete copy.token;
      delete copy.pin;
      return copy;
    }),
  };
}

async function listIcs(dir) {
  const names = await fsp.readdir(dir).catch(() => []);
  return names.filter((name) => name.endsWith('.ics'));
}

async function statfsFree(dir) {
  try {
    const stat = await fsp.statfs(dir);
    return stat.bavail * stat.bsize;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function createBackupService({
  store,
  attachmentSettings = null,
  aiStore = null,
  accounts = null,
  logger = null,
  now = () => Date.now(),
  version = '0.9.2',
  restoreLock = null,
}) {
  const settingsStore = createBackupSettingsStore({ store, logger });
  const running = new Map();
  const queue = [];
  // 0.9.6 S2-c：恢复期写锁（按用户；读不受影响）。由 server 注入，测试可自带。
  const locks = restoreLock || createRestoreLock({ logger, now });
  const scheduler = { timer: null, startupTimer: null, tickMs: 60 * 1000 };
  const SCHEDULER_STARTUP_DELAY_MS = 2 * 60 * 1000;

  function userDir(userId) {
    return store.userPaths(userId).userDir;
  }

  function log(event, detail = {}) {
    if (logger && typeof logger.event === 'function') logger.event(event, detail);
  }

  async function readStatus(userId) {
    const status = await settingsStore.readStatus(userId);
    const settings = await settingsStore.read(userId);
    return {
      running: running.has(userId),
      queued: queue.filter((item) => item.userId === userId).length,
      globalRunning: running.size,
      globalQueued: queue.length,
      ...status,
      nextRunAt: nextRunAtAfter(settings, status && status.lastSuccessAt, new Date(now())),
    };
  }

  async function writeStatus(userId, patch) {
    const previous = await settingsStore.readStatus(userId);
    return settingsStore.writeStatus(userId, { ...previous, ...patch });
  }

  /** 0.9.6 S2-b：终态写入同时追加一条运行历史（最多 10 条，最新的在最前）。 */
  async function writeRunStatus(userId, patch, entry) {
    const previous = await settingsStore.readStatus(userId);
    const history = Array.isArray(previous.runs) ? previous.runs : [];
    const runs = [entry, ...history].slice(0, RUN_HISTORY_LIMIT);
    return settingsStore.writeStatus(userId, { ...previous, ...patch, runs });
  }

  /**
   * 0.9.12（P10）：应用内附件落盘名是 `<id>_<安全名>`（见 attachments.mjs），
   * meta.items[].name 只是原名。备份包内仍按原名收纳，所以要先找回磁盘名。
   * 兼容：0.9.12 之前手工放的 `<原名>`、以及任何以 `<id>_` 开头的历史文件。
   */
  async function attachmentDiskName(keyDir, item) {
    const id = bareAttachmentId(item && item.id);
    const candidates = [
      `${id}_${safeAttachmentName(item && item.name)}`,
      String((item && item.name) || ''),
    ].filter(Boolean);
    for (const name of candidates) {
      if (fs.existsSync(path.join(keyDir, name))) return name;
    }
    const entries = await fsp.readdir(keyDir).catch(() => []);
    return entries.find((name) => name !== 'meta.json' && id && name.startsWith(`${id}_`)) || null;
  }

  async function collect(userId, scope, owner) {
    const files = [];
    const counts = { calendars: 0, objects: 0, attachments: 0, bytes: 0 };
    const push = async (tarPath, absPath, size) => {
      const sha256 = await sha256File(absPath);
      files.push({ path: tarPath, abs: absPath, size, sha256 });
      counts.bytes += size;
    };

    if (scope.settings) {
      const settings = await withUser(userId, () => store.readUserData('settings'));
      if (settings) {
        const abs = path.join(userDir(userId), 'backups', '.tmp', `settings-${process.pid}.json`);
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        await fsp.writeFile(abs, jsonBuffer(settings));
        await push('data/me/settings.json', abs, (await fsp.stat(abs)).size);
      }
      const kv = await withUser(userId, () => store.readUserData('kv'));
      if (kv && kv['cal:default:tags']) {
        const abs = path.join(userDir(userId), 'backups', '.tmp', `tags-${process.pid}.json`);
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        await fsp.writeFile(abs, jsonBuffer(kv['cal:default:tags']));
        await push('data/me/tags.json', abs, (await fsp.stat(abs)).size);
      }
      const credentials = sanitizeCredentials(await withUser(userId, () => store.readUserData('ai-credentials')));
      if (credentials) {
        const abs = path.join(userDir(userId), 'backups', '.tmp', `ai-credentials-${process.pid}.json`);
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        await fsp.writeFile(abs, jsonBuffer(credentials));
        await push('data/me/ai-credentials.json', abs, (await fsp.stat(abs)).size);
      }
    }

    const attachmentIndex = { version: 1, entries: [] };

    if (scope.calendars || scope.attachments) {
      const metas = await withUser(userId, () => store.listCalendarMetas());
      for (const meta of metas) {
        const calId = String(meta.id);
        if (scope.calendars) {
          counts.calendars += 1;
          const paths = store.calendarPaths(userId, calId);
          const metaAbs = paths.metaPath;
          if (fs.existsSync(metaAbs)) {
            await push(`data/me/${calId}/meta.json`, metaAbs, (await fsp.stat(metaAbs)).size);
          }
          for (const name of await listIcs(paths.objectsDir)) {
            const abs = path.join(paths.objectsDir, name);
            await push(`data/me/${calId}/objects/${name}`, abs, (await fsp.stat(abs)).size);
            counts.objects += 1;
          }
        }
        if (scope.attachments) {
          const dir = path.join(store.calendarPaths(userId, calId).calendarDir, 'attachments');
          const dirs = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
          for (const entry of dirs) {
            if (!entry.isDirectory()) continue;
            const keyDir = path.join(dir, entry.name);
            const metaPath = path.join(keyDir, 'meta.json');
            let meta;
            try {
              meta = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
            } catch {
              continue;
            }
            const objectKey = String(meta.objectKey || entry.name.replace('#', '::'));
            const filesOut = [];
            for (const item of Array.isArray(meta.items) ? meta.items : []) {
              const diskName = await attachmentDiskName(keyDir, item);
              if (!diskName) continue;
              const abs = path.join(keyDir, diskName);
              const size = (await fsp.stat(abs)).size;
              await push(`data/me/attachments/${dirNameOf(objectKey)}/${item.name}`, abs, size);
              counts.attachments += 1;
              filesOut.push({ name: item.name, mime: item.mime, id: item.id, createdAt: item.createdAt });
            }
            if (filesOut.length) {
              attachmentIndex.entries.push({ calendarId: calId, objectKey, dir: dirNameOf(objectKey), files: filesOut });
            }
          }
        }
      }
    }

    // NAS 附件库：只收 FnCal 自己上传的文件（meta.json 里属于本用户的 objectKey）。
    if (scope.attachments && attachmentSettings) {
      const cfg = attachmentSettings.read();
      if (cfg && cfg.attachmentStorage === 'library' && cfg.attachmentRoot) {
        const root = cfg.attachmentRoot;
        // 0.9.30 A：库布局为 `<root>/<userId>/<日历id>/<事件目录>/`。
        // 只收本用户目录——别人的附件不进本用户的包（用户已定：备份/恢复只针对本用户）。
        const ownerPath = path.join(root, String(userId));
        const calDirs = await fsp.readdir(ownerPath, { withFileTypes: true }).catch(() => []);
        for (const cal of calDirs) {
          if (!cal.isDirectory() || cal.name.startsWith('.')) continue;
          const calDir = path.join(ownerPath, cal.name);
          const events = await fsp.readdir(calDir, { withFileTypes: true }).catch(() => []);
          for (const ev of events) {
            if (!ev.isDirectory()) continue;
            const dir = path.join(calDir, ev.name);
            let meta;
            try {
              meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8'));
            } catch {
              continue;
            }
            for (const [objectKey, items] of Object.entries(meta.entries || {})) {
              const filesOut = [];
              for (const item of Array.isArray(items) ? items : []) {
                // 0.9.12（P12-b）：NAS 库同名附件会去重成 photo-1.jpg，meta.name 仍是原名；
                // 收集必须按落盘名取字节，包内也用落盘名，恢复才写得回同一个目录。
                const diskName = String(item.file || item.name);
                const abs = path.join(dir, diskName);
                if (!fs.existsSync(abs)) continue;
                const size = (await fsp.stat(abs)).size;
                await push(`data/me/attachments/${dirNameOf(objectKey)}/${diskName}`, abs, size);
                counts.attachments += 1;
                filesOut.push({ name: item.name, file: diskName, mime: item.mime, id: item.id, createdAt: item.createdAt });
              }
              if (filesOut.length) {
                attachmentIndex.entries.push({
                  calendarId: null,
                  storage: 'library',
                  objectKey,
                  dir: dirNameOf(objectKey),
                  relDir: String(meta.relDir || `${userId}/${cal.name}/${ev.name}`),
                  files: filesOut,
                });
              }
            }
          }
        }
      }
    }

    if (attachmentIndex.entries.length) {
      const abs = path.join(userDir(userId), 'backups', '.tmp', `attachments-index-${process.pid}.json`);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, jsonBuffer(attachmentIndex));
      await push('data/me/attachments/index.json', abs, (await fsp.stat(abs)).size);
    }

    const manifest = {
      format: BACKUP_FORMAT,
      appVersion: version,
      createdAt: new Date(now()).toISOString(),
      owner: { name: owner },
      scope,
      counts,
      entries: files.map((item) => ({ path: item.path, size: item.size, sha256: item.sha256 })).sort((a, b) => (a.path < b.path ? -1 : 1)),
    };
    manifest.entriesSha256 = digestEntries(manifest.entries);
    return { manifest, files };
  }

  async function headroom(dir) {
    const free = await statfsFree(dir);
    if (free !== Number.POSITIVE_INFINITY && free < MIN_FREE_BYTES) {
      throw new DestinationError('backup_no_space', '磁盘空间不足：备份前请至少保留 1 GB 可用空间');
    }
  }

  async function runOnce(userId, { manual = false, localOnly = false, trigger = null } = {}) {
    const runTrigger = trigger === 'catchup' || trigger === 'scheduled' ? trigger : (manual ? 'manual' : 'scheduled');
    const startedAt = new Date(now()).toISOString();
    const settings = await settingsStore.read(userId);
    const scope = settings.scope;
    if (!hasAnyScope(scope)) throw new DestinationError('backup_scope_empty', '至少要勾选一项备份内容');
    // 0.9.16 B12：用户名只走 ownerOf（findById → displayName || username）；取不到记 `unknown` 并打日志，禁止把 userId（uuid）拼进文件名。
    const owner = await ownerOf(userId);
    const tmpDir = path.join(userDir(userId), 'backups', '.tmp');
    await fsp.mkdir(tmpDir, { recursive: true });
    await headroom(userDir(userId));
    const { manifest, files } = await collect(userId, scope, owner);
    const kind = runTrigger === 'manual' ? 'manual' : 'auto';
    const name = backupFileName(owner, new Date(now()), kind);
    const tmpFile = path.join(tmpDir, `${randomBytes(6).toString('hex')}.tar.gz`);
    try {
      const writer = new ArchiveWriter(tmpFile);
      await writer.addBuffer('manifest.json', jsonBuffer(manifest));
      for (const item of files) await writer.addFile(item.path, item.abs);
      await writer.close();
      // 0.9.6：开了加密就「先 gzip 再 AES-256-GCM」，成包名换成 .tar.gz.enc。
      const encryption = settings.encryption || {};
      let uploadFile = tmpFile;
      let uploadName = name;
      let encrypted = false;
      if (encryption.enabled) {
        const masterKey = masterKeyOf(encryption);
        if (!masterKey) throw new DestinationError('backup_passphrase_required', '开启备份加密需要先设置口令（至少 8 位）');
        const encFile = `${tmpFile}${BACKUP_ENC_SUFFIX}`;
        await encryptFileTo(tmpFile, encFile, {
          masterKey,
          scrypt: { ...encryption.kdf, salt: encryption.salt },
          createdAt: new Date(now()),
        });
        await fsp.rm(tmpFile, { force: true }).catch(() => {});
        uploadFile = encFile;
        uploadName = `${name}${BACKUP_ENC_SUFFIX}`;
        encrypted = true;
      }
      const bytes = (await fsp.stat(uploadFile)).size;
      const destination = localOnly
        ? createDestination({ store, userId, owner, destination: { kind: 'local' }, logger })
        : createDestination({ store, userId, owner, destination: settings.destination, logger });
      const result = await destination.put(uploadFile, localOnly ? safetyBackupName(owner, uploadName) : uploadName);
      const finishedAt = new Date(now()).toISOString();
      await writeRunStatus(
        userId,
        {
          lastRunAt: finishedAt,
          lastSuccessAt: finishedAt,
          lastResult: 'ok',
          lastError: null,
          lastBytes: bytes,
          lastFileName: result.name,
          lastEncrypted: encrypted,
          lastManual: manual,
          nextRunAt: nextRunAtAfter(settings, finishedAt, new Date(now())),
        },
        { at: finishedAt, trigger: runTrigger, ok: true, bytes, encrypted },
      );
      await prune(destination, settings.retention, result.name);
      return { ok: true, name: result.name, bytes, manifest };
    } catch (err) {
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
      await fsp.rm(`${tmpFile}${BACKUP_ENC_SUFFIX}`, { force: true }).catch(() => {});
      const info = describeError(err.code === 'ENOSPC'
        ? new DestinationError('backup_no_space', '磁盘空间不足，备份已中止')
        : err);
      const failedAt = new Date(now()).toISOString();
      await writeRunStatus(
        userId,
        {
          lastRunAt: failedAt,
          lastResult: 'failed',
          lastError: info.message,
          lastCode: info.code,
          nextRunAt: nextRunAt(settings, new Date(now())),
        },
        { at: failedAt, trigger: runTrigger, ok: false, bytes: 0, encrypted: false, code: info.code, error: info.message },
      );
      throw err;
    } finally {
      await fsp.rm(`${tmpFile}${BACKUP_ENC_SUFFIX}`, { force: true }).catch(() => {});
      for (const item of files) {
        if (item.abs.includes(`${path.sep}.tmp${path.sep}`)) await fsp.rm(item.abs, { force: true }).catch(() => {});
      }
    }
  }

  /**
   * 0.9.16 B12 修（B12 口径）：账号表实例的公开方法是 `findById(id)`
   * （`app/auth/accounts.mjs:249`），没有 `get`。此前探的是 `accounts.get`，恒为 undefined，
   * owner 永远回落成 `user`——这就是「截图里出现 uuid / 名字不是账号名」的根因。
   * 这里改为 `findById`，取 `displayName || username`（显示名优先）；两者都空才算取不到。
   */
  async function accountOf(userId) {
    try {
      if (!accounts) return null;
      const lookup = typeof accounts.findById === 'function'
        ? accounts.findById.bind(accounts)
        : (typeof accounts.get === 'function' ? accounts.get.bind(accounts) : null);
      if (!lookup) return null;
      const account = await lookup(userId);
      if (!account) return null;
      const name = String(account.displayName || account.username || '').trim();
      return name || null;
    } catch {
      return null;
    }
  }

  /**
   * 0.9.16 B12 修：owner 取不到账号名时不再用字面量 `user` 冒充（B12-1）。
   * 返回空串，交给 `sanitizeOwnerName` 记成显式的 `unknown` 并打日志，便于出包后排查。
   */
  async function ownerOf(userId) {
    const name = await accountOf(userId);
    if (!name) log('backup_owner_unresolved', { userId });
    return sanitizeOwnerName(name);
  }

  /**
   * 0.9.16 B12：安全备份名 = 把普通名的 `-manual` / `-auto` 换成 `-safety`，
   * 保留时间戳、去重序号与 `.tar.gz[.enc]` 后缀（`FnCal-backup-<owner>-<stamp>-safety.tar.gz`）。
   * 旧名（0.9.15 及更早的 `FnCal-备份-…`）仍按旧前缀生成，保证旧调用路径不炸。
   */
  function safetyBackupName(owner, uploadName) {
    const base = String(uploadName || '');
    if (base.startsWith(BACKUP_NAME_PREFIX) && SAFETY_SUFFIX_RE.test(base)) {
      return base.replace(SAFETY_SUFFIX_RE, '-safety$1$2');
    }
    const ownPrefix = `${BACKUP_PREFIX}${owner}-`;
    const tail = base.startsWith(ownPrefix) ? base.slice(ownPrefix.length) : base.slice(BACKUP_PREFIX.length);
    return `${SAFETY_PREFIX}${owner}-${tail}`;
  }

  /**
   * 保留清理。正常备份按 `retention` 轮换；安全备份（恢复前自动生成）不参与轮换，
   * 但 0.9.11（H1）起只保留最近 1 份：本次刚写完的那份留下，更早的删掉。
   * 清理失败只记日志，不影响本次备份结果。
   */
  async function prune(destination, retention, keepName) {
    const list = await destination.list().catch(() => []);
    const backups = list.filter((item) => isBackupFileName(item.name) && !isSafetyBackupName(item.name));
    backups.sort((a, b) => (Number(b.mtimeMs || 0) - Number(a.mtimeMs || 0)) || String(b.name).localeCompare(String(a.name)));
    for (const item of backups.slice(Math.max(0, retention))) {
      if (item.name === keepName) continue;
      await destination.remove(item.name).catch(() => {});
    }
    if (!isSafetyBackupName(keepName)) return;
    const safety = list.filter((item) => isSafetyBackupName(item.name));
    if (safety.length <= 1) return;
    safety.sort((a, b) => (Number(b.mtimeMs || 0) - Number(a.mtimeMs || 0)) || String(b.name).localeCompare(String(a.name)));
    for (const item of safety) {
      if (item.name === keepName) continue;
      try {
        await destination.remove(item.name);
      } catch (err) {
        log('backup_safety_prune_failed', { name: item.name, error: err && err.message ? err.message : String(err) });
      }
    }
  }

  /** 0.9.6 S2-b：同步占位，保证「检查 + 占位」之间没有 await（tick 与手动不会双跑）。 */
  function tryReserve(userId) {
    if (running.has(userId)) return false;
    if (running.size >= GLOBAL_MAX_RUNNING) return false;
    running.set(userId, true);
    return true;
  }

  /**
   * 0.9.6 S2-c：占住该用户的「重活」名额再执行。备份与恢复共用这一层，
   * 所以恢复进行中手动备份会拿到 `backup_running`，反之亦然。
   */
  async function runExclusive(userId, task, { reserved = false } = {}) {
    // `reserved` 的调用方（startManual / enqueue）已经在同一个同步片段里占好名额；
    // 这里再 reserve 一次会必然失败并把名额泄漏出去，所以由调用方声明。
    if (!reserved && !tryReserve(userId)) throw new DestinationError('backup_running', '正在备份，请稍后再试');
    try {
      return await task();
    } finally {
      running.delete(userId);
      const next = queue.shift();
      if (next) {
        setImmediate(() => {
          enqueue(next.userId, { manual: next.manual, localOnly: next.localOnly, trigger: next.trigger }).then(next.resolve, next.reject);
        });
      }
    }
  }

  async function enqueue(userId, { manual = false, localOnly = false, trigger = null } = {}) {
    if (running.has(userId)) throw new DestinationError('backup_running', '正在备份，请稍后再试');
    if (running.size >= GLOBAL_MAX_RUNNING && queue.length < GLOBAL_MAX_QUEUE) {
      return new Promise((resolve, reject) => {
        queue.push({ userId, manual, localOnly, trigger, resolve, reject });
      });
    }
    if (!tryReserve(userId)) throw new DestinationError('backup_queue_full', '备份队列已满，请稍后再试');
    return runExclusive(userId, () => runOnce(userId, { manual, localOnly, trigger }), { reserved: true });
  }

  /** 手动入口：占位失败立刻抛 `backup_running`，接口回 409，不假装已开始。 */
  function startManual(userId) {
    if (!tryReserve(userId)) throw new DestinationError('backup_running', '正在备份，请稍后再试');
    runExclusive(userId, () => runOnce(userId, { manual: true, trigger: 'manual' }), { reserved: true }).catch((err) => {
      log('backup-manual-failed', { userId, code: err && err.code });
    });
    return true;
  }

  async function testDestination(userId, destinationOverride = null) {
    const settings = await settingsStore.read(userId);
    const destination = destinationOverride
      ? normalizeSettings({ ...settings, destination: destinationOverride }).destination
      : settings.destination;
    // 0.9.16 B12：用户名只走 ownerOf（findById → displayName || username）；取不到记 `unknown` 并打日志，禁止把 userId（uuid）拼进文件名。
    const owner = await ownerOf(userId);
    const impl = createDestination({ store, userId, owner, destination, logger });
    const result = await impl.test();
    if (result.ok) await writeStatus(userId, { lastTestAt: new Date(now()).toISOString(), lastTestOk: true });
    else await writeStatus(userId, { lastTestAt: new Date(now()).toISOString(), lastTestOk: false, lastTestError: result.message });
    return result;
  }

  async function listBackups(userId) {
    const settings = await settingsStore.read(userId);
    // 0.9.16 B12：用户名只走 ownerOf（findById → displayName || username）；取不到记 `unknown` 并打日志，禁止把 userId（uuid）拼进文件名。
    const owner = await ownerOf(userId);
    const impl = createDestination({ store, userId, owner, destination: settings.destination, logger });
    return impl.list();
  }

  async function download(userId, name) {
    // 0.9.17 D2：不是本应用的备份文件名，一律按「找不到」处理（也挡掉路径穿越）。
    if (!isBackupFileName(name)) {
      throw new DestinationError('backup_not_found', '找不到这个备份包，请刷新列表后重选');
    }
    const settings = await settingsStore.read(userId);
    // 0.9.16 B12：用户名只走 ownerOf（findById → displayName || username）；取不到记 `unknown` 并打日志，禁止把 userId（uuid）拼进文件名。
    const owner = await ownerOf(userId);
    const impl = createDestination({ store, userId, owner, destination: settings.destination, logger });
    const file = await impl.fetch(name);
    try {
      await fsp.stat(file);
    } catch {
      // 只回中文与错误码；绝对路径不进响应、不进日志。
      throw new DestinationError('backup_not_found', '找不到这个备份包，请刷新列表后重选');
    }
    return file;
  }

  /**
   * 0.9.12（P12-b）：NAS 附件库条目按原目录与落盘名写回，meta 保留原名。
   * 目录取包内记录的 relDir（`<日期>/<日历>`），桶内的去重名（photo-1.jpg）原样还原。
   */
  async function restoreLibraryEntry(item, meDir, userId = '') {
    const cfg = attachmentSettings ? attachmentSettings.read() : null;
    const root = cfg && cfg.attachmentStorage === 'library' ? cfg.attachmentRoot : '';
    if (!root) return 0;
    // 0.9.30 A：包内 relDir 只允许落在本用户目录下。
    // - 新包 relDir 已带 userId 层，原样使用；
    // - 0.9.29 及更早的包是 `<日历id>/<事件目录>`，补上 userId 层再写，仍恢复到本用户名下。
    const owner = String(userId || '');
    const parts = String(item.relDir || '').split('/').filter(Boolean);
    if (!owner || !parts.length || parts.some((seg) => seg === '..' || seg === '.')) return 0;
    const relDir = parts[0] === owner ? parts.join('/') : [owner, ...parts].join('/');
    // NAS 库的附件与 meta.json 同目录（按 objectKey 分组记在 meta.entries 里），不再开子目录。
    const targetDir = path.join(root, relDir);
    await fsp.mkdir(targetDir, { recursive: true });
    let meta;
    try {
      meta = JSON.parse(await fsp.readFile(path.join(targetDir, 'meta.json'), 'utf8'));
    } catch {
      meta = { version: 1, entries: {} };
    }
    if (!meta.entries || typeof meta.entries !== 'object') meta.entries = {};
    if (!Array.isArray(meta.entries[item.objectKey])) meta.entries[item.objectKey] = [];
    const existing = meta.entries[item.objectKey];
    let restored = 0;
    for (const file of item.files || []) {
      const diskName = String(file.file || file.name);
      const from = path.join(meDir, 'attachments', dirNameOf(item.objectKey), diskName);
      if (!fs.existsSync(from)) continue;
      const to = path.join(targetDir, diskName);
      await fsp.copyFile(from, to);
      const size = (await fsp.stat(to)).size;
      const record = {
        id: String(file.id || ''),
        name: String(file.name || diskName),
        file: diskName,
        mime: file.mime || 'application/octet-stream',
        bytes: size,
        sha256: await sha256File(to),
        createdAt: file.createdAt || new Date(now()).toISOString(),
      };
      const at = existing.findIndex((entry) => entry && entry.id === record.id);
      if (at >= 0) existing[at] = record;
      else existing.push(record);
      restored += 1;
    }
    meta.relDir = relDir;
    meta.userId = owner;
    await fsp.writeFile(path.join(targetDir, 'meta.json'), JSON.stringify(meta, null, 2));
    return restored;
  }

  async function restore(userId, { filePath, mode = 'merge', confirm = '', passphrase = '' }) {
    if (mode === 'overwrite' && confirm !== '恢复') {
      throw new DestinationError('backup_invalid', '覆盖恢复需要输入「恢复」二字确认');
    }
    return runExclusive(userId, async () => {
      const lock = locks.acquire(userId, { reason: 'restore' });
      if (!lock) throw new DestinationError('backup_running', '正在恢复备份，请稍后再试');
      const beat = () => locks.heartbeat(userId, lock.token);
      try {
        // 0.9.6：加密包先解成临时 tar.gz；明文包（0.9.5 及更早）原样走旧路径。
        let archivePath = filePath;
        let plainTmp = '';
        const encryptedPackage = await isEncryptedFile(filePath);
        if (encryptedPackage) {
          // 加密包一律要口令：设置里的派生键只用于「自动生成备份」，不代替恢复口令。
          const hasPassphrase = typeof passphrase === 'string' && passphrase.length > 0;
          if (!hasPassphrase) {
            throw new DestinationError('backup_passphrase_required', '这个备份包已加密，请输入备份口令');
          }
          plainTmp = `${filePath}.${randomBytes(6).toString('hex')}.plain.tar.gz`;
          try {
            await decryptFileTo(filePath, plainTmp, { passphrase });
          } catch (err) {
            await fsp.rm(plainTmp, { force: true }).catch(() => {});
            if (err instanceof BackupCryptoError) throw new DestinationError(err.code, err.message);
            throw err;
          }
          archivePath = plainTmp;
        }
        // 恢复前强制本机安全备份：失败就不恢复。
        await runOnce(userId, { manual: true, localOnly: true }).catch((err) => {
          throw new DestinationError('backup_safety_failed', `恢复前的安全备份失败：${err.message || '未知原因'}`);
        });
        beat();
        const staging = path.join(userDir(userId), 'backups', '.restore', `${randomBytes(6).toString('hex')}`);
        await fsp.mkdir(staging, { recursive: true });
        let manifest = null;
        try {
          // 第一遍：读 manifest，必须排在最前；同时核对 entriesSha256。
          try {
            await extractArchive(archivePath, {
              onEntry: async (entry) => {
                if (entry.path === 'manifest.json') {
                  manifest = JSON.parse((await entry.readAll()).toString('utf8'));
                } else {
                  await entry.skip();
                }
              },
            });
          } catch (err) {
            rethrowArchiveError(err);
          }
          beat();
          if (!manifest || manifest.format !== BACKUP_FORMAT) throw new DestinationError('backup_invalid', '不是 FnCal 备份包');
          if (!Array.isArray(manifest.entries)) throw new DestinationError('backup_invalid', '备份包缺少条目清单');
          const seen = [];
          try {
            await extractArchive(archivePath, {
              onEntry: async (entry) => {
                if (entry.path === 'manifest.json') return entry.skip();
                const sha256 = await sha256OfEntry(entry, staging);
                seen.push({ path: entry.path, size: entry.size, sha256 });
              },
            });
          } catch (err) {
            rethrowArchiveError(err);
          }
          beat();
          if (digestEntries(seen) !== manifest.entriesSha256) {
            throw new DestinationError('backup_invalid', '备份包校验失败（摘要不一致）');
          }
          if (mode === 'overwrite') await clearOwnSpace(userId);
          beat();
          const result = await applyStaging(userId, staging, manifest, mode);
          beat();
          await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
          return { ok: true, mode, ...result };
        } catch (err) {
          await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
          throw err;
        } finally {
          if (plainTmp) await fsp.rm(plainTmp, { force: true }).catch(() => {});
        }
  
      } finally {
        locks.release(userId, lock.token, 'done');
      }
    });
  }

  async function sha256OfEntry(entry, staging) {
    const target = path.join(staging, entry.path.replace(/^data\/me\//, 'me/'));
    await entry.saveTo(target);
    return sha256File(target);
  }

  async function clearOwnSpace(userId) {
    const metas = await withUser(userId, () => store.listCalendarMetas());
    for (const meta of metas) {
      await withUser(userId, () => store.deleteCalendar(String(meta.id))).catch(() => {});
    }
    await withUser(userId, () => store.writeUserData('settings', {}));
    const kv = await withUser(userId, () => store.readUserData('kv')) || {};
    delete kv['cal:default:tags'];
    await withUser(userId, () => store.writeUserData('kv', kv));
  }

  async function applyStaging(userId, staging, manifest, mode) {
    const meDir = path.join(staging, 'me');
    const applied = { calendars: 0, objects: 0, attachments: 0, settings: false };
    if (manifest.scope && manifest.scope.settings) {
      const settingsFile = path.join(meDir, 'settings.json');
      if (fs.existsSync(settingsFile)) {
        const value = JSON.parse(await fsp.readFile(settingsFile, 'utf8'));
        if (mode === 'overwrite') await withUser(userId, () => store.writeUserData('settings', value));
        else {
          const current = await withUser(userId, () => store.readUserData('settings')) || {};
          await withUser(userId, () => store.writeUserData('settings', { ...current, ...value }));
        }
        applied.settings = true;
      }
      const tagsFile = path.join(meDir, 'tags.json');
      if (fs.existsSync(tagsFile)) {
        const tags = JSON.parse(await fsp.readFile(tagsFile, 'utf8'));
        const kv = await withUser(userId, () => store.readUserData('kv')) || {};
        kv['cal:default:tags'] = mode === 'overwrite' ? tags : mergeTags(kv['cal:default:tags'], tags);
        await withUser(userId, () => store.writeUserData('kv', kv));
      }
      const credentialsFile = path.join(meDir, 'ai-credentials.json');
      if (fs.existsSync(credentialsFile)) {
        const incoming = JSON.parse(await fsp.readFile(credentialsFile, 'utf8'));
        const current = await withUser(userId, () => store.readUserData('ai-credentials'));
        if (current && Array.isArray(current.credentials) && incoming && Array.isArray(incoming.credentials)) {
          const byId = new Map(current.credentials.map((item) => [item.id, item]));
          for (const item of incoming.credentials) {
            const existing = byId.get(item.id);
            if (!existing) continue;
            const merged = { ...existing, ...item, tokenHash: existing.tokenHash, pinHash: existing.pinHash };
            byId.set(item.id, merged);
          }
          await withUser(userId, () => store.writeUserData('ai-credentials', { version: 1, credentials: [...byId.values()] }));
        }
      }
    }

    const calendarIds = new Set();
    if (fs.existsSync(meDir)) {
      for (const name of await fsp.readdir(meDir)) {
        if (fs.statSync(path.join(meDir, name)).isDirectory() && name !== 'attachments') calendarIds.add(name);
      }
    }
    for (const calId of calendarIds) {
      const calDir = path.join(meDir, calId);
      const metaPath = path.join(calDir, 'meta.json');
      const exists = await withUser(userId, () => store.calendarExists(calId)).catch(() => false);
      if (!exists) {
        let meta = {};
        try {
          meta = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
        } catch {
          meta = {};
        }
        await withUser(userId, () => store.createCalendar(calId, {
          displayName: meta.displayName || calId,
          color: meta.color,
          description: meta.description,
          order: meta.order,
        })).catch(() => {});
      }
      applied.calendars += 1;
      const objectsDir = path.join(calDir, 'objects');
      const names = await fsp.readdir(objectsDir).catch(() => []);
      for (const file of names) {
        if (!file.endsWith('.ics')) continue;
        const content = await fsp.readFile(path.join(objectsDir, file), 'utf8');
        await withUser(userId, () => store.putObject(calId, file.replace(/\.ics$/, ''), content)).catch(() => {});
        applied.objects += 1;
      }
      if (mode === 'overwrite') {
        // 覆盖恢复：删掉本人该日历里备份没有的对象。
        const keep = new Set(names.filter((name) => name.endsWith('.ics')).map((name) => name.replace(/\.ics$/, '')));
        const current = path.join(store.calendarPaths(userId, calId).objectsDir);
        for (const name of await listIcs(current)) {
          if (!keep.has(name.replace(/\.ics$/, ''))) await fsp.rm(path.join(current, name), { force: true }).catch(() => {});
        }
      }
    }

    // 附件：按 uid 找日历（对象文件名就是 uid），写回应用内附件目录。
    const indexFile = path.join(meDir, 'attachments', 'index.json');
    const index = fs.existsSync(indexFile)
      ? JSON.parse(await fsp.readFile(indexFile, 'utf8'))
      : { entries: [] };
    const allMetas = await withUser(userId, () => store.listCalendarMetas());
    for (const item of index.entries || []) {
      // 0.9.12（P12-b）：NAS 库附件回到 NAS 原目录，不进应用内附件目录。
      if (item.storage === 'library') {
        applied.attachments += await restoreLibraryEntry(item, meDir, userId);
        continue;
      }
      const uid = String(item.objectKey).split('::')[0];
      let calId = item.calendarId;
      if (!calId) {
        for (const meta of allMetas) {
          const dir = path.join(store.calendarPaths(userId, String(meta.id)).objectsDir, `${uid}.ics`);
          if (fs.existsSync(dir)) {
            calId = String(meta.id);
            break;
          }
        }
      }
      if (!calId) continue;
      const targetDir = path.join(store.calendarPaths(userId, calId).calendarDir, 'attachments', dirNameOf(item.objectKey));
      await fsp.mkdir(targetDir, { recursive: true });
      const items = [];
      for (const file of item.files || []) {
        const id = /^app_/.test(String(file.id)) ? file.id : `app_${randomBytes(8).toString('hex')}`;
        const archiveName = String(file.name);
        const from = path.join(meDir, 'attachments', dirNameOf(item.objectKey), archiveName);
        if (!fs.existsSync(from)) continue;
        // 0.9.12（P10）：写回时用应用内的落盘名 `<id>_<安全名>`，meta 里保留原名。
        const to = path.join(targetDir, `${bareAttachmentId(id)}_${safeAttachmentName(archiveName)}`);
        await fsp.copyFile(from, to);
        const size = (await fsp.stat(to)).size;
        items.push({
          id,
          name: archiveName,
          mime: file.mime || 'application/octet-stream',
          bytes: size,
          sha256: await sha256File(to),
          createdAt: file.createdAt || new Date(now()).toISOString(),
        });
        applied.attachments += 1;
      }
      if (items.length) {
        await fsp.writeFile(path.join(targetDir, 'meta.json'), JSON.stringify({
          version: 1,
          objectKey: item.objectKey,
          items,
        }, null, 2));
      }
    }
    log('backup-restore', { userId, mode, ...applied });
    return applied;
  }

  function mergeTags(current, incoming) {
    if (!current || typeof current !== 'object') return incoming;
    const merged = { ...current };
    for (const [key, value] of Object.entries(incoming || {})) {
      if (Array.isArray(value)) merged[key] = [...new Set([...(Array.isArray(merged[key]) ? merged[key] : []), ...value])];
      else merged[key] = value;
    }
    return merged;
  }

  /**
   * 0.9.6 S2-b：按「上次成功 + 间隔」判定。
   * 停机错过 N 轮只补一次：一次成功会把 lastSuccessAt 推到当前，下一轮再等一个间隔。
   */
  async function tick() {
    const userIds = await listUserIds();
    const fired = [];
    for (const userId of userIds) {
      if (running.has(userId)) continue;
      const settings = await settingsStore.read(userId);
      if (!settings.enabled) continue;
      const status = await settingsStore.readStatus(userId);
      const state = catchupState(settings, status, now());
      if (!state.due) continue;
      if (!tryReserve(userId)) continue;
      const trigger = state.catchup ? 'catchup' : 'scheduled';
      fired.push({ userId, trigger });
      runExclusive(userId, () => runOnce(userId, { trigger }), { reserved: true })
        .catch((err) => log('backup-auto-failed', { userId, code: err.code, trigger }));
    }
    return fired;
  }

  async function listUserIds() {
    try {
      const entries = await fsp.readdir(store.root, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  /**
   * 0.9.6 S2-b：开机后延迟起跑，给附件迁移与孤儿清理让路；
   * 首轮 tick 就是补跑的唯一入口（跨多轮也只触发一次）。
   */
  function startScheduler({ startupDelayMs = SCHEDULER_STARTUP_DELAY_MS } = {}) {
    if (scheduler.timer || scheduler.startupTimer) return;
    const runTick = () => {
      tick().catch((err) => log('backup-scheduler-error', { message: err && err.message }));
    };
    scheduler.startupTimer = setTimeout(() => {
      scheduler.startupTimer = null;
      runTick();
    }, Math.max(0, startupDelayMs));
    if (scheduler.startupTimer.unref) scheduler.startupTimer.unref();
    scheduler.timer = setInterval(runTick, scheduler.tickMs);
    if (scheduler.timer.unref) scheduler.timer.unref();
  }

  function stopScheduler() {
    if (scheduler.startupTimer) clearTimeout(scheduler.startupTimer);
    if (scheduler.timer) clearInterval(scheduler.timer);
    scheduler.timer = null;
    scheduler.startupTimer = null;
  }

  return {
    settingsStore,
    viewOf,
    readStatus,
    testDestination,
    listBackups,
    download,
    restore,
    enqueue,
    startManual,
    tick,
    startScheduler,
    stopScheduler,
    runNow: (userId, options) => enqueue(userId, { ...options, manual: true }),
  };
}
