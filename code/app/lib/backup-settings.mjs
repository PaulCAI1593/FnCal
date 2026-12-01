// 0.9.2（任务书 §三·五）：按用户的备份设置，`<root>/<userId>/.data/backup.json`（0600）。
//
// 读取容错：缺文件、坏 JSON、字段越界都回默认值，不阻断界面。
// 密钥只落盘不回传：`view()` 把 password / secretAccessKey 换成 hasPassword / hasSecret。

import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';

import { DestinationError } from './backup-destinations.mjs';
import {
  BackupCryptoError,
  MIN_PASSPHRASE,
  SCRYPT_DEFAULTS,
  assertPassphrase,
  deriveMasterKey,
  normalizeScryptParams,
} from './backup-crypto.mjs';

export const BACKUP_FORMAT = 'fncal-backup/1';
export const RETENTION_MIN = 1;
export const RETENTION_MAX = 100;

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function defaultSettings() {
  return {
    enabled: false,
    schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
    retention: 5,
    scope: { settings: true, calendars: true, attachments: false },
    destination: { kind: 'local' },
    // 0.9.6：可选口令加密。只存 scrypt 派生键（key）与校验值，不存口令明文。
    encryption: {
      enabled: false,
      kdf: { ...SCRYPT_DEFAULTS },
      salt: '',
      key: '',
      keyCheck: '',
      updatedAt: null,
    },
    updatedAt: null,
  };
}

function normalizeEncryption(value) {
  const base = defaultSettings().encryption;
  const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const salt = typeof src.salt === 'string' ? src.salt : '';
  const key = typeof src.key === 'string' ? src.key : '';
  return {
    enabled: src.enabled === true && Boolean(salt) && Boolean(key),
    kdf: normalizeScryptParams(src.kdf),
    salt,
    key,
    keyCheck: typeof src.keyCheck === 'string' ? src.keyCheck : '',
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : null,
  };
}

function normalizeScope(value) {
  const base = defaultSettings().scope;
  if (!value || typeof value !== 'object') return base;
  return {
    settings: value.settings !== false,
    calendars: value.calendars !== false,
    attachments: value.attachments === true,
  };
}

function normalizeDestination(value) {
  if (!value || typeof value !== 'object') return { kind: 'local' };
  const kind = value.kind;
  if (kind === 'local') return { kind: 'local' };
  if (kind === 'nas') {
    // 0.9.25 R18：历史前端写的是 path，服务端读的是 root；两边兼容，写出口统一 root。
    const rawRoot = typeof value.root === 'string' ? value.root : (typeof value.path === 'string' ? value.path : '');
    return { kind: 'nas', root: rawRoot.trim() };
  }
  if (kind === 'webdav') {
    return {
      kind: 'webdav',
      url: typeof value.url === 'string' ? value.url.trim() : '',
      username: typeof value.username === 'string' ? value.username : '',
      password: typeof value.password === 'string' ? value.password : '',
      path: typeof value.path === 'string' ? value.path.trim() : '',
    };
  }
  if (kind === 's3') {
    return {
      kind: 's3',
      endpoint: typeof value.endpoint === 'string' ? value.endpoint.trim() : '',
      region: typeof value.region === 'string' && value.region.trim() ? value.region.trim() : 'us-east-1',
      bucket: typeof value.bucket === 'string' ? value.bucket.trim() : '',
      prefix: typeof value.prefix === 'string' ? value.prefix.trim() : '',
      accessKeyId: typeof value.accessKeyId === 'string' ? value.accessKeyId.trim() : '',
      secretAccessKey: typeof value.secretAccessKey === 'string' ? value.secretAccessKey : '',
      pathStyle: value.pathStyle !== false,
    };
  }
  return { kind: 'local' };
}

export function normalizeSettings(raw) {
  const base = defaultSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const schedule = raw.schedule && typeof raw.schedule === 'object' ? raw.schedule : {};
  const kind = ['daily', 'weekly', 'everyNDays', 'monthly'].includes(schedule.kind) ? schedule.kind : base.schedule.kind;
  const time = TIME_RE.test(String(schedule.time || '')) ? String(schedule.time) : base.schedule.time;
  const weekday = Number.isInteger(schedule.weekday) && schedule.weekday >= 1 && schedule.weekday <= 7 ? schedule.weekday : base.schedule.weekday;
  const everyDays = Number.isInteger(schedule.everyDays) && schedule.everyDays >= 2 && schedule.everyDays <= 365
    ? schedule.everyDays
    : base.schedule.everyDays;
  // 0.9.26 R25：每月「日期」可选。缺省时不写这个键，老配置原样保留（锚日仍取 updatedAt）。
  const dayOfMonth = Number.isInteger(schedule.dayOfMonth) && schedule.dayOfMonth >= 1 && schedule.dayOfMonth <= 31
    ? schedule.dayOfMonth
    : null;
  const retention = Number.isInteger(raw.retention) && raw.retention >= RETENTION_MIN && raw.retention <= RETENTION_MAX
    ? raw.retention
    : base.retention;
  const scheduleNext = { kind, time, weekday, everyDays };
  if (dayOfMonth !== null) scheduleNext.dayOfMonth = dayOfMonth;
  return {
    enabled: raw.enabled === true,
    schedule: scheduleNext,
    retention,
    scope: normalizeScope(raw.scope),
    destination: normalizeDestination(raw.destination),
    encryption: normalizeEncryption(raw.encryption),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

/** 供界面读取：去掉明文密钥，只留 hasPassword / hasSecret。 */
export function viewOf(settings) {
  const destination = { ...settings.destination };
  if (destination.kind === 'webdav') {
    destination.hasPassword = Boolean(destination.password);
    delete destination.password;
  }
  if (destination.kind === 's3') {
    destination.hasSecret = Boolean(destination.secretAccessKey);
    delete destination.secretAccessKey;
  }
  const encryption = settings.encryption || defaultSettings().encryption;
  return {
    ...settings,
    destination,
    encryption: {
      enabled: encryption.enabled === true,
      hasKey: Boolean(encryption.key),
      passphraseMinLength: MIN_PASSPHRASE,
      updatedAt: encryption.updatedAt || null,
    },
  };
}

function payloadOf(body, previous) {
  // 允许不传密钥：沿用旧值（界面不回传明文）。
  const next = JSON.parse(JSON.stringify(body || {}));
  if (!next.destination || typeof next.destination !== 'object') {
    next.destination = previous.destination;
  } else if (previous.destination && next.destination.kind === previous.destination.kind) {
    if (next.destination.kind === 'webdav' && !next.destination.password) {
      next.destination.password = previous.destination.password || '';
    }
    if (next.destination.kind === 's3' && !next.destination.secretAccessKey) {
      next.destination.secretAccessKey = previous.destination.secretAccessKey || '';
    }
  }
  // 0.9.6：口令只在这里出现一次，立刻换成派生键；客户端传的 key/salt 一律不采信。
  const passphrase = typeof next.encryptionPassphrase === 'string' ? next.encryptionPassphrase : '';
  delete next.encryptionPassphrase;
  const requested = next.encryption && typeof next.encryption === 'object' && !Array.isArray(next.encryption) ? next.encryption : null;
  delete next.encryption;
  const previousEncryption = previous.encryption || defaultSettings().encryption;
  const merged = normalizeSettings({ ...previous, ...next, updatedAt: new Date().toISOString() });
  merged.encryption = { ...previousEncryption };
  if (requested) {
    if (typeof requested.enabled === 'boolean') merged.encryption.enabled = requested.enabled;
    else if (!previousEncryption.key) merged.encryption.enabled = true;
  }
  if (passphrase) {
    try {
      assertPassphrase(passphrase);
    } catch (err) {
      if (err instanceof BackupCryptoError) throw new DestinationError(err.code, err.message);
      throw err;
    }
    const derived = deriveMasterKey(passphrase, previousEncryption.kdf);
    merged.encryption = {
      enabled: requested && requested.enabled === false ? false : true,
      kdf: derived.kdf,
      salt: derived.salt,
      key: derived.key,
      keyCheck: derived.keyCheck,
      updatedAt: new Date().toISOString(),
    };
  }
  merged.encryption.enabled = merged.encryption.enabled === true && Boolean(merged.encryption.key);
  if (requested && requested.enabled === true && !merged.encryption.key) {
    throw new DestinationError('backup_passphrase_required', '开启备份加密需要先设置口令（至少 8 位）');
  }
  return merged;
}

export function validateSettingsPatch(body) {
  const errors = [];
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') errors.push('enabled 必须是布尔值');
  if (body.retention !== undefined && (!Number.isInteger(body.retention) || body.retention < RETENTION_MIN || body.retention > RETENTION_MAX)) {
    errors.push(`保留数量必须在 ${RETENTION_MIN}–${RETENTION_MAX} 之间`);
  }
  if (body.schedule !== undefined) {
    const s = body.schedule && typeof body.schedule === 'object' ? body.schedule : null;
    if (!s) errors.push('schedule 必须是对象');
    else {
      if (s.kind !== undefined && !['daily', 'weekly', 'everyNDays', 'monthly'].includes(s.kind)) errors.push('周期只能是 daily / weekly / everyNDays / monthly');
      if (s.time !== undefined && !TIME_RE.test(String(s.time))) errors.push('时间格式必须是 HH:MM');
      if (s.weekday !== undefined && (!Number.isInteger(s.weekday) || s.weekday < 1 || s.weekday > 7)) errors.push('星期必须在 1–7 之间');
      if (s.everyDays !== undefined && (!Number.isInteger(s.everyDays) || s.everyDays < 2 || s.everyDays > 365)) errors.push('间隔天数必须在 2–365 之间');
      // 0.9.26 R25：每月日期只收 1–31 的整数；缺省或 null 表示沿用锚日。
      if (s.dayOfMonth !== undefined && s.dayOfMonth !== null
        && (!Number.isInteger(s.dayOfMonth) || s.dayOfMonth < 1 || s.dayOfMonth > 31)) {
        errors.push('每月日期必须是 1–31 的整数');
      }
    }
  }
  if (body.scope !== undefined && (!body.scope || typeof body.scope !== 'object')) errors.push('scope 必须是对象');
  if (body.encryption !== undefined) {
    const enc = body.encryption && typeof body.encryption === 'object' && !Array.isArray(body.encryption) ? body.encryption : null;
    if (!enc) errors.push('encryption 必须是对象');
    else if (enc.enabled !== undefined && typeof enc.enabled !== 'boolean') errors.push('encryption.enabled 必须是布尔值');
  }
  if (body.encryptionPassphrase !== undefined && typeof body.encryptionPassphrase !== 'string') {
    errors.push('encryptionPassphrase 必须是字符串');
  }
  if (body.destination !== undefined) {
    const d = body.destination && typeof body.destination === 'object' ? body.destination : null;
    if (!d) errors.push('destination 必须是对象');
    else if (!['local', 'nas', 'webdav', 's3'].includes(d.kind)) errors.push('目的地只能是 local / nas / webdav / s3');
    else if (d.kind === 'nas' && (!(d.root ?? d.path) || !path.isAbsolute(String(d.root ?? d.path)))) errors.push('NAS 文件夹必须是绝对路径');
    else if (d.kind === 'webdav' && !/^https?:\/\//i.test(String(d.url || ''))) errors.push('WebDAV 地址必须以 http:// 或 https:// 开头');
    else if (d.kind === 's3' && !/^https?:\/\//i.test(String(d.endpoint || ''))) errors.push('S3 地址必须以 http:// 或 https:// 开头');
    else if (d.kind === 's3' && !d.bucket) errors.push('S3 存储桶不能为空');
  }
  if (errors.length) throw new DestinationError('backup_settings_invalid', errors[0], errors.join('；'));
}

export function createBackupSettingsStore({ store, logger = null }) {
  function filePath(userId) {
    return path.join(store.userPaths(userId).userDir, '.data', 'backup.json');
  }

  function statusPath(userId) {
    return path.join(store.userPaths(userId).userDir, '.data', 'backup-status.json');
  }

  async function read(userId) {
    let settings;
    try {
      const text = await fsp.readFile(filePath(userId), 'utf8');
      settings = normalizeSettings(JSON.parse(text));
    } catch {
      settings = defaultSettings();
    }
    // 0.9.17 D4：存量设置三项备份内容全关时，读取回落到默认范围（只读修复，不回写磁盘）。
    if (!hasAnyScope(settings.scope)) {
      return { ...settings, scope: defaultSettings().scope, repaired: true };
    }
    return settings;
  }

  async function write(userId, body, { allowSecrets = true } = {}) {
    validateSettingsPatch(body || {});
    const previous = await read(userId);
    const next = payloadOf(body, previous);
    // 0.9.17 D4：写入侧拒绝三项全关；repaired 只是读取期标记，不落盘。
    delete next.repaired;
    if (!hasAnyScope(next.scope)) {
      throw new DestinationError('backup_scope_empty', '至少要勾选一项备份内容');
    }
    if (!allowSecrets) {
      next.destination = previous.destination;
      next.encryption = { ...previous.encryption };
    }
    const target = filePath(userId);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    const text = JSON.stringify(next, null, 2);
    await fsp.writeFile(tmp, text, { mode: 0o600 });
    await fsp.chmod(tmp, 0o600);
    await fsp.rename(tmp, target);
    if (logger && typeof logger.event === 'function') logger.event('backup-settings-write', { userId });
    return next;
  }

  async function readStatus(userId) {
    try {
      const text = await fsp.readFile(statusPath(userId), 'utf8');
      const parsed = JSON.parse(text);
      return normalizeStatus(parsed);
    } catch {
      return normalizeStatus({});
    }
  }

  async function writeStatus(userId, status) {
    const target = statusPath(userId);
    const normalized = normalizeStatus(status);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(normalized, null, 2), { mode: 0o600 });
    await fsp.chmod(tmp, 0o600).catch(() => {});
    await fsp.rename(tmp, target);
    return normalized;
  }

  return { filePath, statusPath, read, write, readStatus, writeStatus };
}

export function hasAnyScope(scope) {
  return Boolean(scope && (scope.settings || scope.calendars || scope.attachments));
}

/** 0.9.6 S2-b：运行历史最多 10 条，字段固定，绝不写口令与派生键。 */
export const RUN_HISTORY_LIMIT = 10;

const RUN_TRIGGERS = new Set(['scheduled', 'catchup', 'manual']);

function normalizeRunEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at))) return null;
  const out = {
    at: new Date(Date.parse(entry.at)).toISOString(),
    trigger: RUN_TRIGGERS.has(entry.trigger) ? entry.trigger : 'manual',
    ok: entry.ok === true,
    bytes: Number.isFinite(entry.bytes) ? Math.max(0, Math.trunc(entry.bytes)) : 0,
    encrypted: entry.encrypted === true,
  };
  if (typeof entry.code === 'string' && entry.code) out.code = entry.code;
  if (typeof entry.error === 'string' && entry.error) out.error = entry.error;
  return out;
}

export function normalizeStatus(status) {
  const source = status && typeof status === 'object' ? status : {};
  const runs = Array.isArray(source.runs)
    ? source.runs.map(normalizeRunEntry).filter(Boolean).slice(0, RUN_HISTORY_LIMIT)
    : [];
  return { ...source, runs };
}

/** 0.9.25 R19：每个月的锚日。取「保存这份设置的那一天」，没有 updatedAt 时用传入日期。 */
function monthlyAnchorDay(settings, fallback) {
  const at = Date.parse((settings && settings.updatedAt) || '');
  const day = Number.isFinite(at) ? new Date(at).getDate() : (fallback || new Date()).getDate();
  return Math.min(31, Math.max(1, day));
}

/** 0.9.26 R25：每月实际跑哪一天。显式 schedule.dayOfMonth 优先，缺省回落到 R19 的锚日。 */
export function monthlyDayOf(settings, fallback) {
  const explicit = settings && settings.schedule ? settings.schedule.dayOfMonth : undefined;
  if (Number.isInteger(explicit) && explicit >= 1 && explicit <= 31) return explicit;
  return monthlyAnchorDay(settings, fallback);
}

function daysInMonth(year, month) {
  return new Date(year, month + 1, 0).getDate();
}

/** 0.9.25 R19：严格晚于 from 的下一个月同锚日 hh:mm；当月没有该日时回落当月最后一天。 */
export function nextMonthlyAt(settings, from, hh, mm) {
  const day = monthlyDayOf(settings, from);
  const build = (year, month) => new Date(year, month, Math.min(day, daysInMonth(year, month)), hh, mm, 0, 0);
  let candidate = build(from.getFullYear(), from.getMonth());
  if (candidate.getTime() <= from.getTime()) {
    const next = from.getMonth() + 1;
    candidate = build(from.getFullYear() + Math.floor(next / 12), next % 12);
  }
  return candidate;
}

/** 调度间隔：daily 24h、weekly 7d、everyNDays N 天；monthly 按锚日算到下一个月的实际天数。 */
export function scheduleIntervalMs(settings) {
  const schedule = (settings && settings.schedule) || {};
  if (schedule.kind === 'weekly') return 7 * 24 * 60 * 60 * 1000;
  if (schedule.kind === 'monthly') {
    const [hh, mm] = String(schedule.time || '03:30').split(':').map(Number);
    const now = new Date();
    const next = nextMonthlyAt(settings, now, hh, mm);
    const after = new Date(next.getTime());
    after.setMonth(after.getMonth() + 1);
    return Math.max(24 * 60 * 60 * 1000, after.getTime() - next.getTime());
  }
  if (schedule.kind === 'everyNDays') {
    const days = Number(schedule.everyDays);
    const safe = Number.isFinite(days) ? Math.min(365, Math.max(1, Math.trunc(days))) : 3;
    return safe * 24 * 60 * 60 * 1000;
  }
  return 24 * 60 * 60 * 1000;
}

function scheduleDaysOf(settings) {
  const days = Number(settings && settings.schedule && settings.schedule.everyDays);
  return Number.isFinite(days) ? Math.min(365, Math.max(1, Math.trunc(days))) : 3;
}

/**
 * 0.9.33 R65：从 fromMs 之后的下一个计划时刻。
 * 一律按「周期 kind + 钟点 time（+ 星期 weekday）」算，不再用「上次成功 + 固定毫秒数」，
 * 否则设了周一 00:00 也会在「上次成功 + 7 天」的同一时刻跑（用户 2026-11-26 报的 12/3 14:01）。
 */
export function scheduledAtFrom(settings, fromMs) {
  const sch = (settings && settings.schedule) || {};
  const [rawH, rawM] = String(sch.time || '03:30').split(':').map(Number);
  const hh = Number.isFinite(rawH) ? rawH : 3;
  const mm = Number.isFinite(rawM) ? rawM : 30;
  const base = new Date(fromMs);
  if (sch.kind === 'monthly') return nextMonthlyAt(settings, base, hh, mm).getTime();
  const cand = new Date(fromMs);
  cand.setHours(hh, mm, 0, 0);
  if (sch.kind === 'weekly') {
    const rawWeekday = Number(sch.weekday);
    const weekday = Number.isFinite(rawWeekday) ? rawWeekday : 0;
    let diff = (weekday - cand.getDay() + 7) % 7;
    if (diff === 0 && cand.getTime() <= base.getTime()) diff = 7;
    cand.setDate(cand.getDate() + diff);
    return cand.getTime();
  }
  if (cand.getTime() <= base.getTime()) {
    if (sch.kind === 'daily') cand.setDate(cand.getDate() + 1);
    else cand.setDate(cand.getDate() + scheduleDaysOf(settings));
  }
  return cand.getTime();
}

/** 按「上次成功之后的下一个计划时刻」算下次时间；没有成功记录时回退到按钟点算。 */
export function nextRunAtAfter(settings, lastSuccessAt, from = new Date()) {
  if (!settings || !settings.enabled) return null;
  const base = lastSuccessAt ? Date.parse(lastSuccessAt) : Number.NaN;
  if (!Number.isFinite(base)) return nextRunAt(settings, from);
  return new Date(scheduledAtFrom(settings, base)).toISOString();
}

/**
 * 0.9.6 S2-b：是否该跑。
 * due = 已过「上次成功 + 间隔」；catchup = 停机跨了不止一轮（只补一次由调用方保证）。
 */
export function catchupState(settings, status, atMs = Date.now()) {
  if (!settings || !settings.enabled) return { due: false, catchup: false, dueAt: null };
  const interval = scheduleIntervalMs(settings);
  const last = status && status.lastSuccessAt ? Date.parse(status.lastSuccessAt) : Number.NaN;
  const monthly = settings.schedule && settings.schedule.kind === 'monthly';
  const monthlyAt = (fromMs) => {
    const [hh, mm] = String(settings.schedule.time || '03:30').split(':').map(Number);
    return nextMonthlyAt(settings, new Date(fromMs), hh, mm).getTime();
  };
  if (!Number.isFinite(last)) {
    const base = Date.parse((settings && settings.updatedAt) || '') || atMs;
    const dueAt = monthly ? monthlyAt(base) : scheduledAtFrom(settings, base);
    return { due: atMs >= dueAt, catchup: false, dueAt };
  }
  const dueAt = monthly ? monthlyAt(last) : scheduledAtFrom(settings, last);
  const catchup = monthly ? atMs >= monthlyAt(dueAt) : atMs >= scheduledAtFrom(settings, dueAt);
  return { due: atMs >= dueAt, catchup, dueAt };
}

export function nextRunAt(settings, from = new Date()) {
  if (!settings || !settings.enabled) return null;
  return new Date(scheduledAtFrom(settings, from.getTime())).toISOString();
}

export function describeError(err) {
  if (err && err.code) return { code: err.code, message: err.message };
  return { code: 'backup_failed', message: (err && err.message) || '备份失败' };
}

