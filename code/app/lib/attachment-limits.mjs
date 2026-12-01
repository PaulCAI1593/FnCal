// 0.9.1（任务书 §三·八 F.4）：附件额度与 id 前缀的单点定义。
//
// 以前额度散在 attachments.mjs / nas-attachments.mjs / upload-links.mjs /
// mcp.mjs / folders.mjs 六处且互相矛盾（20 MB、4 GiB、5 MB、100 MB 混用）。
// 这里只放常量与纯函数，不引用别的模块，避免环。
//
// id 前缀（F.3）：应用内 `app_`、NAS 库 `lib_`、关联文件夹 `lnk_`。前缀只用于
// 「按 id 直送唯一后端」，落盘目录名与文件名不变。

import { ATTACHMENT_SETTINGS_DEFAULTS } from './attachment-settings-store.mjs';

export const MB = 1024 * 1024;
export const GB = 1024 * MB;

export const ATTACHMENT_ID_PREFIX = Object.freeze({
  app: 'app_',
  library: 'lib_',
  linked: 'lnk_',
});

/** 应用内附件的兜底基线（真实额度见 `appLimitsOf()` 读实例设置；这里只留不与设置连动的两项）。 */
const app = Object.freeze({
  maxFileBytes: 20 * MB,
  // 0.9.15（用户 2026-11-24）：取消单日程条数上限；只留单文件、单日程总量与每用户配额。
  maxPerEvent: null,
  // 0.9.29（用户 2026-11-26）：与实例默认一致改为 40 MB。旧值 100 MB 是 0.9.2 之前的默认，
  // 编辑器读不到设置时会退回它，导致「设置 40 MB、界面 100 MB」。真实额度仍由 appLimitsOf() 决定。
  maxEventBytes: 40 * MB,
  // 0.9.29（用户 2026-11-26）：应用文件夹也允许视频，与 NAS 库一致。
  allowVideo: true,
});

/**
 * NAS 附件库的静态兜底基线：三项上限为 null，不在这里设数值。
 * 真实额度经 `libraryLimitsOf()` 取实例 `attachment-settings.json`，与应用内共用
 * 单文件与单日程总量限额，另留 100 MB 磁盘余量；不限条数、允许视频。
 */
const library = Object.freeze({
  maxFileBytes: null,
  maxPerEvent: null,
  maxEventBytes: null,
  allowVideo: true,
});

/** 关联文件夹只读预览：列目录 500 条、文本 200 KB、单文件预览 64 MB。 */
const linkedRead = Object.freeze({
  maxListEntries: 500,
  maxTextBytes: 200 * 1024,
  maxPreviewBytes: 64 * MB,
  allowVideo: true,
});

/** 关联文件夹读写：与 NAS 库同一套额度。 */

export const ATTACHMENT_LIMITS = Object.freeze({
  app,
  library,
  linkedRead,
  /** NAS 库/关联读写写盘前必须留出的剩余空间（100 MB）。 */
  freeReserve: 100 * MB,
  /** MCP 单条读取（分享链接与图片块）上限。 */
  mcpReadMaxBytes: 5 * MB,
  /** 上传链接默认与上限（默认总量 1 GB；应用内取剩余额度与之较小者）。 */
  uploadLinkDefaultBytes: 1024 * MB,
  uploadLinkMaxBytes: 4 * GB,
  uploadLinkMaxFiles: 10,
  uploadLinkTtlMs: 30 * 60 * 1000,
});

/**
 * 应用内附件限额（0.9.1 F.4/F.4B）：实例级，仅管理员可改，存在
 * `<varDir>/attachment-settings.json`。这些数值同时约束应用内与 NAS 附件库
 * （库侧经 `libraryLimitsOf` 取同一份实例限额，见 api/attachments.mjs）；关联文件夹只读，不受限。
 */
export const APP_ATTACHMENT_LIMITS = ATTACHMENT_SETTINGS_DEFAULTS;

/** 实例设置 → 字节额度。`settings` 来自 `createAttachmentSettingsStore().read()`。 */
export function appLimitsOf(settings) {
  const source = settings || {};
  const eventLimitMB = clampLimitMB(source.attachmentEventLimitMB, ATTACHMENT_SETTINGS_DEFAULTS.eventLimitMB);
  const fileLimitMB = clampLimitMB(source.attachmentFileLimitMB, ATTACHMENT_SETTINGS_DEFAULTS.fileLimitMB);
  const fileLimitEnabled = source.attachmentFileLimitEnabled !== false;
  // 0.9.30 R56（用户 2026-11-26）：日程总量开关关掉 = 该维度不限。
  // 缺字段按开处理，旧配置行为不变。
  const eventLimitEnabled = source.attachmentEventLimitEnabled !== false;
  // 总量不限时，单文件不再被总量夹住（否则「关掉总量」等于什么都没关）。
  const fileCapMB = eventLimitEnabled ? Math.min(fileLimitMB, eventLimitMB) : fileLimitMB;
  return {
    eventLimitEnabled,
    eventLimitMB,
    fileLimitMB,
    fileLimitEnabled,
    maxPerEvent: null, // 0.9.15（用户 2026-11-24）：取消条数上限
    // 不限用 Infinity 表达「没有上限」这个语义，不写成一个很大的假数字：
    // 各调用点都是 `已用 + 本次 > maxEventBytes` 的比较，Infinity 永不为真。
    maxEventBytes: eventLimitEnabled ? eventLimitMB * MB : Number.POSITIVE_INFINITY,
    maxFileBytes: fileLimitEnabled ? fileLimitMB * MB : null,
    /** 单文件上限不可能大于日程总量：写入时已拒，这里再兜一次。 */
    effectiveFileBytes: fileLimitEnabled ? fileCapMB * MB : null,
  };
}

function clampLimitMB(value, fallback) {
  const mb = Math.floor(Number(value));
  if (!Number.isFinite(mb)) return fallback;
  return Math.min(ATTACHMENT_SETTINGS_DEFAULTS.maxMB, Math.max(ATTACHMENT_SETTINGS_DEFAULTS.minMB, mb));
}

/**
 * NAS 附件库额度（0.9.2 用户裁定）：与应用内共用实例 `attachment-settings.json`，
 * 另留 100 MB 磁盘余量；允许视频，不限条数。
 */
export function libraryLimitsOf(settings) {
  const cfg = appLimitsOf(settings);
  return { ...cfg, maxPerEvent: null, allowVideo: true, freeReserve: ATTACHMENT_LIMITS.freeReserve };
}

/**
 * 0.9.6 §一·2：每用户软配额（实例级，默认关闭、开启后默认 5 GB）。
 * @returns {{enabled:boolean, gb:number, bytes:number}}
 */
export function userQuotaOf(settings) {
  const source = settings || {};
  const gb = Number(source.attachmentUserQuotaGB);
  const safeGB = Number.isFinite(gb) && gb > 0 ? gb : ATTACHMENT_SETTINGS_DEFAULTS.userQuotaGB;
  return {
    enabled: source.attachmentUserQuotaEnabled === true,
    gb: safeGB,
    bytes: Math.round(safeGB * GB),
  };
}

/**
 * 0.9.17 D3：配额按人话显示，<1 GB 一律用 MB（0.1 MB 粒度、整数不带小数），
 * ≥1 GB 用 GB 两位小数；配额、已用与 90% 预警共用这一份，避免 0.001 GB 显示成「0 GB」。
 */
export function sizeTextOf(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < GB) {
    const mb = Math.round((n / MB) * 10) / 10;
    return `${Number.isInteger(mb) ? String(mb) : mb.toFixed(1)} MB`;
  }
  return `${(n / GB).toFixed(2)} GB`;
}

/** 超配额文案（413 `attachment_user_quota`）。 */
export function userQuotaMessage(limitBytes) {
  return `本机附件已用满 ${sizeTextOf(limitBytes)} 配额，请先删除附件或联系管理员调整`;
}

/** 90% 提示文案；未到 90% 返回空串，前端据此决定是否出提示。 */
export function userQuotaWarnMessage(limitBytes) {
  return `附件空间已用 ${sizeTextOf(limitBytes)} 配额的 90% 以上，请联系管理员调整或先删除附件`;
}

/** 超出「每个日程总量」时的文案（409 `attachment_event_limit`）。 */
export function eventLimitMessage(limitBytes) {
  const bytes = Number(limitBytes);
  // 0.9.30 R56：总量不限时理论上走不到这里；真走到了也不能回「Infinity MB」。
  if (!Number.isFinite(bytes) || bytes <= 0) return '该日程附件已达上限，可在设置里调整';
  const mb = Math.max(1, Math.round(bytes / MB));
  return `该日程附件已达 ${mb} MB 上限，可在设置里调整`;
}

/**
 * `413` 文案只有这一份；`limit` 为 null 表示该存储不限大小。
 * 单文件的实际物理上限：开了单文件上限取它，关着就是日程总量（单文件也超不过总量）。
 * 0.9.30 R56：日程总量也关掉时没有业务上限，退到服务器单次上传的物理上限，
 * 让「读请求体的上限」始终是个有限数字（不能把 Infinity 交给读体函数）。
 */
export function singleFileCeilingBytes(cfg) {
  const c = cfg || {};
  if (c.effectiveFileBytes != null) return c.effectiveFileBytes;
  const event = Number(c.maxEventBytes);
  if (Number.isFinite(event) && event > 0) return event;
  return ATTACHMENT_LIMITS.uploadLinkMaxBytes;
}

/**
 * 0.9.31 R61（用户 2026-11-26 要求核查限额真值时发现）：读请求体 / 流式写盘的字节上限。
 * 永远返回有限数——两个限额开关都关掉时也不能把 Infinity 交给 `readBinaryBody` / `streamToFile`，
 * 否则一条上传链接就能把内存或磁盘写穿。多留 1 MB 用于「超限」与「刚好」的区分。
 */
export function requestBodyCapBytes(cfg) {
  return singleFileCeilingBytes(cfg) + MB;
}

/** 单文件超限文案：上限关着时指向日程总量，而不是「该存储的上限」。 */
export function singleFileTooLargeMessage(cfg) {
  const c = cfg || {};
  if (c.effectiveFileBytes != null) return tooLargeMessage(c.effectiveFileBytes);
  const event = Number(c.maxEventBytes);
  // 0.9.30 R56：总量不限时只剩服务器物理上限这一条。
  if (!Number.isFinite(event) || event <= 0) return tooLargeMessage(ATTACHMENT_LIMITS.uploadLinkMaxBytes);
  const mb = Math.round(event / MB);
  const size = mb >= 1024 ? `${Math.round(mb / 1024)} GB` : `${mb} MB`;
  return `单个附件不能超过 ${size}（该日程附件总量上限）`;
}

export function tooLargeMessage(limit) {
  if (limit == null) return '单个附件超过该存储的上限';
  const mb = Math.round(limit / MB);
  return mb >= 1024 ? `单个附件不能超过 ${Math.round(mb / 1024)} GB` : `单个附件不能超过 ${mb} MB`;
}

/** 上传链接的默认单文件上限：按目标后端算，不在 300 行外再写死一个数。 */
export function uploadLinkDefaultBytesFor(storage, settings) {
  // 应用内与 NAS 附件库共用实例限额：默认 = 当前单文件上限 + 1 MB；
  // 单文件上限关闭时退到日程总量 + 1 MB，避免把「不限」变成 4 GiB。
  // 0.9.30 R56：日程总量也关掉时，退到服务器物理上限（singleFileCeilingBytes 已兜底），
  // 这样链接的 maxBytes 始终是个有限数字，读请求体不会无限缓冲。
  if (storage === 'app' || storage === 'library') {
    const cfg = appLimitsOf(settings);
    return Math.min(singleFileCeilingBytes(cfg) + MB, ATTACHMENT_LIMITS.uploadLinkMaxBytes + MB);
  }
  return ATTACHMENT_LIMITS.uploadLinkDefaultBytes;
}

/** 生成带前缀的新 id（8 字节随机 → 16 hex）。 */
export function prefixedId(storage, rand) {
  const prefix = ATTACHMENT_ID_PREFIX[storage];
  if (!prefix) throw new Error(`未知的附件存储：${storage}`);
  const bytes = rand(8);
  return prefix + Buffer.from(bytes).toString('hex');
}

/** 去掉前缀；无前缀的旧 id 原样返回（兼容路径用）。 */
export function bareAttachmentId(id) {
  const text = String(id == null ? '' : id);
  for (const prefix of Object.values(ATTACHMENT_ID_PREFIX)) {
    if (text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return text;
}

/** 由 id 前缀判断存储类型；无前缀/未知前缀回 null。 */
export function storageOfAttachmentId(id) {
  const text = String(id == null ? '' : id);
  for (const [storage, prefix] of Object.entries(ATTACHMENT_ID_PREFIX)) {
    if (text.startsWith(prefix)) return storage;
  }
  return null;
}
