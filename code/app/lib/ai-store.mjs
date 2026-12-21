// 0.3.0 P1：AI 数据层（凭据 / 提案 / 实例级设置）。
//
// 存储：沿用 file-store 的「每用户辅助 JSON」——`<calendars>/<user>/.data/<name>.json`
// （`readUserData` / `writeUserData` / `deleteUserData`，原子写、按用户分区）。
// 两个集合：`ai-credentials`、`ai-proposals`。实例级开关 `ai-settings.json` 放在
// `<var>/` 根（MCP 是整实例一个端点，不按用户分开；决策见 P1 报告）。
//
// 安全（三条硬要求）：
//   - 令牌只存哈希（`security/tokens.mjs` 的 hashSecret），明文只在创建时返回一次；
//   - AI 凭据**单独一张表**，绝不与 CalDAV 专用密码表混用（否则一个令牌可当 CalDAV
//     密码）；这里连表名都带 `ai-` 前缀；
//   - 零依赖：只用 node 内置模块。
//
// 幂等：`ensureAiCollections()` 在迁移里跑，老数据没有集合就按空建；文件损坏时
// 先改名留证（`.corrupt-<ts>.json`）再建空，绝不静默丢弃旧字节。

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { hashSecret, randomToken, verifySecretHash } from '../security/tokens.mjs';
// 0.4.22（M4 §S1）：审批页 PIN，只存 bcrypt 哈希（与登录口令同一套实现）。
import { hashPin } from './pin.mjs';
import { runWithContext } from './request-context.mjs';
// 1.0.19（H2）：AI 写入共享日历也走统一权限判定。
import {
  ROLE, ACTION, calendarRole, decideCalendar, decideEvent,
} from './share-policy.mjs';
import { normalizeRetentionDays } from './ai-trash.mjs';
import {
  DEFAULT_FIELD_MASK,
  DEFAULT_FUTURE_DAYS,
  DEFAULT_PAST_DAYS,
  DELETE_MODES,
  GRANT_LEVELS,
  GRANT_HIDDEN,
  GRANT_READ,
  GRANT_WRITE,
  NOT_FOUND_BODY,
  SHARE_INVITE_MODES,
  WRITE_MODES,
  canAcceptProposal,
  deleteModeOf,
  grantLevel,
  isVisible,
  normalizeCredentialLimits,
  proposalEffectiveStatus,
  shareInviteModeOf,
  shareInviteOutboundOf,
  writeModeOf,
} from './ai-grants.mjs';

export const AI_CREDENTIALS_NAME = 'ai-credentials';
export const AI_PROPOSALS_NAME = 'ai-proposals';
export const AI_SETTINGS_FILE = 'ai-settings.json';
export const AI_TOKEN_PREFIX = 'fncal_ai_';
export const DEFAULT_MCP_PATH = '/mcp';
export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
// 0.4.12：两个时间常量语义不同，别混用——
//   TTL       = 一条 pending 提案「待确认多久算过期」；
//   RETENTION = 一条非 pending 提案（过期/已接受/已拒绝/冲突）「再保留多久就删掉」。
export const PROPOSAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const PROPOSAL_ACTIONS = Object.freeze([
  'create',
  'update',
  'delete',
  // 0.7.11（M6 §4）：标签类提案，payload 与事件提案不同（无 calendarId / uid / ICS）。
  'tag_create',
  'tag_update',
  'tag_delete',
]);
/** 只有这三种动作走标签受理路径；其余仍按事件 ICS 写入。 */
export const TAG_PROPOSAL_ACTIONS = Object.freeze(['tag_create', 'tag_update', 'tag_delete']);
export function isTagProposalAction(action) {
  return TAG_PROPOSAL_ACTIONS.includes(String(action || ''));
}

/**
 * 0.7.11（M6 §4）：三类标签提案的卡片数据（MCP `list_proposals`、用户侧列表、前端卡片共用一种形状）。
 * 只读快照，不做校验；缺字段给空值，坏数据不会让列表 500。
 */
export function tagProposalCard(action, before = {}, after = {}) {
  if (action === 'tag_create') {
    const draft = after && typeof after.tag === 'object' && after.tag ? after.tag : {};
    return {
      kind: 'create',
      emoji: String(draft.emoji || ''),
      name: String(draft.name || ''),
      groupId: String(draft.groupId || ''),
    };
  }
  if (action === 'tag_update') {
    const prev = before && typeof before === 'object' ? before : {};
    return {
      kind: 'update',
      before: { emoji: String(prev.emoji || ''), name: String(prev.name || '') },
      after: {
        ...(after && typeof after === 'object' ? after : {}),
        emoji: String((after && after.emoji) || ''),
        name: String((after && after.name) || ''),
      },
    };
  }
  const prev = before && typeof before === 'object' ? before : {};
  return {
    kind: 'delete',
    emoji: String(prev.emoji || ''),
    name: String(prev.name || ''),
    affected: Number(prev.affected) || 0,
  };
}
export const PROPOSAL_STATUSES = Object.freeze(['pending', 'accepted', 'rejected', 'expired', 'conflict']);
// P2：AI 侧请求限流（次/60 秒）。默认 60，上限 6000，避免凭据写个天文数字。
export const RATE_LIMIT_DEFAULT = 60;
export const RATE_LIMIT_MAX = 6000;
export const RATE_LIMIT_WINDOW_MS = 60 * 1000;

const LABEL_MAX = 80;
const NOTE_MAX = 500;
const UID_RE = /^[A-Za-z0-9._@-]{1,200}$/;

export function mintToken() {
  // fncal_ai_ + 32 字符 base64url（randomToken(24) 正好 32 个字符）。
  return `${AI_TOKEN_PREFIX}${randomToken(24)}`;
}

export function isAiToken(value) {
  return typeof value === 'string' && new RegExp(`^${AI_TOKEN_PREFIX}[A-Za-z0-9_-]{32}$`).test(value);
}

export function tokenHintOf(token) {
  return typeof token === 'string' && token.startsWith(AI_TOKEN_PREFIX)
    ? token.slice(AI_TOKEN_PREFIX.length, AI_TOKEN_PREFIX.length + 4)
    : '';
}

/**
 * 凭据级限流值：必须是正整数，超出上限收到 RATE_LIMIT_MAX，非法值回默认 60。
 * P2 起允许用户侧 PATCH 调整（测试也要能把它调小验证 429）。
 */
export function normalizeRateLimit(value, fallback = RATE_LIMIT_DEFAULT) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) throw invalid('rateLimit', 'rateLimit 必须是数字');
  if (num <= 0) throw invalid('rateLimit', 'rateLimit 必须大于 0');
  return Math.min(RATE_LIMIT_MAX, Math.floor(num));
}

export function emptyCredentials() {
  return { version: 1, credentials: [] };
}

export function emptyProposals() {
  return { version: 1, proposals: [] };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function invalid(field, message, code = 'invalid') {
  return Object.assign(new Error(message), { code, field });
}

function conflict(reason, details = {}) {
  return Object.assign(new Error(`提案无法受理：${reason}`), { code: 'conflict', reason, details });
}

/** 0.7.11：标签提案受理前发现标签已被改过 / 已不存在 → 409 tag_changed。 */
function tagChanged(message = '标签已被修改或删除，请重新发起') {
  return Object.assign(new Error(message), { code: 'tag_changed', status: 409 });
}

/**
 * 0.7.11（M6 §3）：把标签注册表的错误翻译成 MCP/REST 口径。
 * 注册表本身用的是 TAG_NAME_DUPLICATE(400) / TAG_NOT_FOUND(404) 这类历史码；
 * AI 面统一成 `tag_exists`(409) / `tag_not_found`(404) / `invalid`(400)。
 */
export function tagErrorOf(err) {
  const code = String((err && err.code) || '');
  const message = String((err && err.message) || '标签操作失败');
  if (code === 'TAG_NAME_DUPLICATE' || code === 'GROUP_NAME_DUPLICATE') {
    return Object.assign(new Error(message), { code: 'tag_exists', status: 409 });
  }
  if (code === 'TAG_NOT_FOUND' || code === 'GROUP_NOT_FOUND') {
    return Object.assign(new Error(message), { code: 'tag_not_found', status: 404 });
  }
  if (code === 'tag_exists' || code === 'tag_not_found' || code === 'tag_changed' || code === 'invalid') return err;
  return Object.assign(new Error(message), { code: 'invalid', status: 400, cause: code || null });
}

function normalizeLabel(value) {
  const label = String(value === undefined || value === null ? '' : value).trim();
  if (!label) throw invalid('label', '请填写凭据名称');
  if (label.length > LABEL_MAX) throw invalid('label', `凭据名称最多 ${LABEL_MAX} 个字符`);
  return label;
}

function normalizeUid(value) {
  const uid = String(value === undefined || value === null ? '' : value).trim();
  if (!uid || !UID_RE.test(uid)) throw invalid('uid', 'UID 不合法');
  return uid;
}

function normalizeCalendarId(value) {
  const id = String(value === undefined || value === null ? '' : value).trim();
  if (!id || !/^[A-Za-z0-9._-]{1,128}$/.test(id)) throw invalid('calendarId', '日历 ID 不合法');
  return id;
}

/**
 * 校验并归一 grants：只接受**当前真实存在**的日历 ID（M8 §2「grants 只对存在的
 * 日历有意义」）。未知 ID 直接 400，不静默忽略——静默忽略会让用户以为授权成功。
 */
export function normalizeGrantsInput(grantsInput, calendarIds = []) {
  if (grantsInput === undefined) return {};
  if (!isPlainObject(grantsInput)) throw invalid('grants', 'grants 必须是对象');
  const known = new Set(calendarIds);
  // 1.0.22（E5）：输入侧不再把未知档位静默降级为 hidden，非法档位直接 400。
  // 读取旧数据仍走 normalizeCredentialLimits 的容错（查看下方 loadCredentials）。
  for (const [calendarId, level] of Object.entries(grantsInput)) {
    if (!GRANT_LEVELS.includes(level)) {
      const message = `日历「${calendarId}」的权限档位不合法：只能是 hidden / read / write`;
      throw Object.assign(invalid('grants', message), { fields: { grants: message } });
    }
  }
  const normalized = normalizeCredentialLimits({ grants: grantsInput }).grants;
  for (const calendarId of Object.keys(normalized)) {
    if (!known.has(calendarId)) throw invalid('grants', `日历不存在：${calendarId}`);
  }
  return normalized;
}

/**
 * 对外可见的凭据视图：**绝不含 tokenHash**；附 grants 摘要。
 */
export function publicCredential(credential, { calendarIds = [] } = {}) {
  if (!credential) return null;
  const grants = {};
  const summary = { read: 0, write: 0, hidden: 0 };
  const ids = calendarIds.length ? calendarIds : Object.keys(credential.grants || {});
  for (const calendarId of ids) {
    const level = grantLevel(credential, calendarId);
    grants[calendarId] = level;
    summary[level] += 1;
  }
  const window = normalizeCredentialLimits({
    timeWindow: credential.timeWindow,
    fieldMask: credential.fieldMask,
    writeMode: credential.writeMode,
    deleteMode: credential.deleteMode,
    tagWriteMode: credential.tagWriteMode,
    tagDeleteMode: credential.tagDeleteMode,
    shareInviteMode: credential.shareInviteMode,
    shareInviteOutbound: credential.shareInviteOutbound,
    grants: credential.grants,
  });
  // 0.4.23（M4 §S13/A11）：存量凭据兼容——没有提案模式时对外按「代办批准关闭、未设 PIN」读。
  const approvalEffective = credential.agentApproval === true
    && (writeModeOf(credential) === 'proposal' || deleteModeOf(credential) === 'proposal');
  return {
    id: credential.id,
    label: credential.label,
    grants,
    grantSummary: summary,
    timeWindow: window.timeWindow,
    fieldMask: window.fieldMask,
    writeMode: writeModeOf(credential),
    // 0.4.13（M4 §2 硬规则①）：删除模式按凭据返回；旧凭据补默认 proposal。
    deleteMode: deleteModeOf(credential),
    // 0.7.12（M6 §2.1）：标签两项权限回读（新建与编辑 / 删除），旧凭据补默认 proposal。
    tagWriteMode: window.tagWriteMode,
    tagDeleteMode: window.tagDeleteMode,
    // 1.0.19 阶段 6：共享邀请处理档位（A，默认提案）与主动发起开关（B，默认关）。
    shareInviteMode: shareInviteModeOf(credential),
    shareInviteOutbound: shareInviteOutboundOf(credential),
    // 0.4.13（M4 §4）：允许 AI 助手经 MCP 批准该凭据自己产生的提案；默认关。
    agentApproval: approvalEffective,
    // 0.4.22（M4 §S1）：审批页是否需要 PIN；只回「是否已设置」，绝不回显哈希或 PIN。
    pinSet: approvalEffective && Boolean(credential.pinHash),
    // 0.9.1（C.4 用户）：凭据的「附件」开关；默认开，升级后已有凭据不受影响。
    allowAttachments: credential.allowAttachments !== false,
    rateLimit: Number.isFinite(Number(credential.rateLimit)) ? Number(credential.rateLimit) : 60,
    createdAt: credential.createdAt || null,
    lastUsedAt: credential.lastUsedAt || null,
    revokedAt: credential.revokedAt || null,
    tokenHint: credential.tokenHint || '',
  };
}

export function createAiStore({
  store,
  accounts,
  varDir,
  logger = null,
  now = () => Date.now(),
  // 0.7.11（M6 §4）：标签注册表。受理标签提案时要按 `before` 校验并写注册表，
  // 与 AI 直写同一份实现；未装配（老测试/精简装配）时标签提案受理报 tag_unavailable。
  tags = null,
} = {}) {
  if (!store) throw new Error('createAiStore 需要 store');
  const root = path.resolve(varDir || store.root || process.cwd());
  const settingsPath = path.join(root, AI_SETTINGS_FILE);

  function logEvent(event, detail = {}) {
    if (logger && typeof logger.event === 'function') logger.event(event, detail);
  }

  function withUser(userId, fn) {
    return runWithContext({ userId }, fn);
  }

  /* ------------------------------------------------------------- 设置（实例级） */

  function normalizeSettings(input = {}) {
    return {
      enabled: Boolean(input && input.enabled),
      // 0.4.13（M4 §2 硬规则⑩）：回收站保留期是**全局**设置；删除方式已改为凭据字段，
      // 不再存在这里（旧文件里残留的 deleteMode 读取时丢弃，不会回流到接口）。
      trashRetentionDays: normalizeRetentionDays(input && input.trashRetentionDays),
      mcpPath: DEFAULT_MCP_PATH,
      updatedAt: typeof (input && input.updatedAt) === 'string' ? input.updatedAt : null,
      updatedBy: typeof (input && input.updatedBy) === 'string' ? input.updatedBy : null,
    };
  }

  async function readSettings() {
    try {
      const raw = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
      return normalizeSettings(raw);
    } catch {
      return normalizeSettings({});
    }
  }

  async function writeSettings(patch = {}, { actor = null } = {}) {
    const current = await readSettings();
    const next = normalizeSettings({
      ...current,
      enabled: patch.enabled === undefined ? current.enabled : Boolean(patch.enabled),
      // 0.4.13：保留期和其他设置一起原子写；非法值由 normalize 收口。
      trashRetentionDays: patch.trashRetentionDays === undefined
        ? current.trashRetentionDays
        : patch.trashRetentionDays,
      updatedAt: new Date(now()).toISOString(),
      updatedBy: actor,
    });
    await fs.mkdir(root, { recursive: true });
    const tmp = `${settingsPath}.${process.pid}.${now()}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o640 });
    await fs.rename(tmp, settingsPath);
    logEvent('ai-settings-updated', {
      enabled: next.enabled,
      trashRetentionDays: next.trashRetentionDays,
      actor,
    });
    return next;
  }

  async function ensureSettingsFile() {
    try {
      await fs.access(settingsPath);
      return { created: false };
    } catch {
      await writeSettings({ enabled: false }, { actor: 'migration' });
      return { created: true };
    }
  }

  /* --------------------------------------------------------------- 凭据（按用户） */

  function credentialFile(userId) {
    return path.join(store.userPaths(userId).userDir, '.data', `${AI_CREDENTIALS_NAME}.json`);
  }

  function proposalsFile(userId) {
    return path.join(store.userPaths(userId).userDir, '.data', `${AI_PROPOSALS_NAME}.json`);
  }

  async function fileExists(file) {
    try {
      await fs.access(file);
      return true;
    } catch {
      return false;
    }
  }

  /** 把损坏文件改名留证（不删除）：`ai-credentials.corrupt-<ts>.json`。 */
  async function quarantine(userId, name) {
    const file = path.join(store.userPaths(userId).userDir, '.data', `${name}.json`);
    const target = path.join(
      store.userPaths(userId).userDir,
      '.data',
      `${name}.corrupt-${new Date(now()).toISOString().replace(/[:.]/g, '-')}.json`,
    );
    try {
      await fs.rename(file, target);
      return target;
    } catch {
      return null;
    }
  }

  function normalizeCredentialsFile(raw) {
    if (!isPlainObject(raw) || !Array.isArray(raw.credentials)) return null;
    const credentials = raw.credentials.filter((item) => isPlainObject(item) && item.id);
    return { version: 1, credentials };
  }

  async function readCredentialsRaw(userId) {
    return withUser(userId, () => store.readUserData(AI_CREDENTIALS_NAME));
  }

  async function writeCredentialsRaw(userId, value) {
    return withUser(userId, () => store.writeUserData(AI_CREDENTIALS_NAME, value));
  }

  async function loadCredentials(userId) {
    const raw = await readCredentialsRaw(userId);
    const normalized = normalizeCredentialsFile(raw);
    if (normalized) return normalized;
    if (raw !== null || (await fileExists(credentialFile(userId)))) {
      // 形状不对 / 读不出来但文件在：留证 + 建空（老数据或手工改坏都不会让服务起不来）。
      const moved = await quarantine(userId, AI_CREDENTIALS_NAME);
      logEvent('ai-credentials-quarantined', { userId, moved });
    }
    const empty = emptyCredentials();
    await writeCredentialsRaw(userId, empty);
    return empty;
  }

  async function saveCredentials(userId, value) {
    await writeCredentialsRaw(userId, { version: 1, credentials: value.credentials });
    return value;
  }

  async function listCredentials(userId) {
    const file = await loadCredentials(userId);
    return file.credentials.slice();
  }

  async function getCredential(userId, id) {
    const list = await listCredentials(userId);
    return list.find((item) => item.id === id) || null;
  }

  async function calendarIdsFor(userId) {
    return withUser(userId, async () => {
      const own = await store.listCalendars();
      // 1.0.0 P1：已接受的共享日历也算该用户的日历（授权按 role 映射）。
      if (typeof store.listSharedCalendars !== 'function') return own;
      let shared = [];
      try {
        shared = await store.listSharedCalendars();
      } catch {
        shared = [];
      }
      const merged = own.slice();
      for (const item of shared) {
        const calendarId = item && item.meta ? item.meta.id : null;
        if (calendarId && !merged.includes(calendarId)) merged.push(calendarId);
      }
      return merged;
    });
  }

  /* ------------------------------------------------- 事件读写（P2 唯一写路径） */

  /** 日历元数据（id/displayName/color/order/type），P2 列表用。 */
  async function listCalendarMetasFor(userId) {
    return withUser(userId, async () => {
      const own = await store.listCalendarMetas();
      if (typeof store.listSharedCalendars !== 'function') return own;
      let shared = [];
      try {
        shared = await store.listSharedCalendars();
      } catch {
        shared = [];
      }
      const seen = new Set(own.map((meta) => meta && meta.id));
      const merged = own.slice();
      for (const item of shared) {
        const meta = item && item.meta;
        if (!meta || seen.has(meta.id)) continue;
        seen.add(meta.id);
        merged.push({
          ...meta,
          shared: true,
          role: item.role === 'write' ? 'write' : 'read',
          ownerId: item.ownerId,
        });
      }
      return merged;
    });
  }

  async function calendarExistsFor(userId, calendarId) {
    return withUser(userId, async () => {
      // 1.0.19（A3）：已接受的共享日历不在本人目录下，calendarExists 会返回 false；
      // 用访问解析判定存在性（可见性仍由凭据档位决定）。
      if (typeof store.resolveCalendarAccess === 'function') {
        return Boolean(await store.resolveCalendarAccess(calendarId).catch(() => null));
      }
      return store.calendarExists(calendarId);
    });
  }

  /**
   * 1.0.19（A3 / H2）；1.0.21 C1：共享日历上的访问与成员角色；自己的日历返回 null。
   * 供 share-policy.mjs 的 decideCalendar / decideEvent 判定。
   */
  async function sharedAccessFor(userId, calendarId) {
    if (typeof store.resolveCalendarAccess !== 'function') return null;
    const access = await withUser(userId, () => store.resolveCalendarAccess(calendarId)).catch(() => null);
    if (!access) return null;
    const role = calendarRole(userId, access);
    return role && role !== ROLE.OWNER ? { role, access } : null;
  }

  /** 0.8.47（§三·c）：写工具判「订阅只读」需要看 meta 里的 subscriptionUrl。 */
  async function calendarMetaFor(userId, calendarId) {
    return withUser(userId, () => store.readCalendarMeta(calendarId));
  }

  /** 0.8.47（任务书 §三·c）：订阅日历只读——直写与提案两条路都先拦。 */
  async function assertCalendarNotSubscription(userId, calendarId) {
    const meta = await withUser(userId, () => store.readCalendarMeta(calendarId));
    if (meta && meta.subscriptionUrl) {
      throw Object.assign(new Error('订阅日历只读'), { code: 'calendar_read_only', status: 403 });
    }
  }

  /** 一个日历下的全部 iCalendar 对象（{uid, content, etag, lastModified}）。 */
  async function listObjectsFor(userId, calendarId) {
    return withUser(userId, () => store.listObjects(calendarId));
  }

  async function getObjectFor(userId, calendarId, uid) {
    return withUser(userId, () => store.getObject(calendarId, uid));
  }

  function missingCalendar() {
    return Object.assign(new Error('日历不存在'), { code: 'missing_calendar' });
  }

  /**
   * **唯一写路径**：AI 直写（`writeMode: 'direct'`）与用户受理提案共用这一份。
   *
   * 语义与 DAV 的 If-Match 一致：create 要求对象不存在（否则 `exists`）；
   * update/delete 要求对象存在（否则 `missing`），给了 expectEtag 就必须匹配
   * （否则 `stale`，带当前 etag）。这是「不许出现第二套写规则」的落点。
   *
   * @param {string} userId
   * @param {{ action: 'create'|'update'|'delete', calendarId: string, uid: string,
   *           ics?: string, expectEtag?: string|null, source?: string,
   *           credentialId?: string|null }} input
   * @returns {Promise<{etag: string|null, created: boolean, deleted: boolean}>}
   */
  async function applyChange(userId, input = {}) {
    const action = String(input.action || '');
    if (!PROPOSAL_ACTIONS.includes(action)) throw invalid('action', '写动作不合法');
    const calendarId = normalizeCalendarId(input.calendarId);
    const uid = normalizeUid(input.uid);
    const expected = input.expectEtag ? String(input.expectEtag) : null;
    await assertCalendarNotSubscription(userId, calendarId);

    // 1.0.19（G2 / H2 / A3）：共享日历上的 AI 写入按统一规则判定。
    // 成员不能新建、不能删除；只读成员不能写；读写成员只能修改已有内容。
    const shared = await sharedAccessFor(userId, calendarId);
    const sharedRole = shared ? shared.role : '';
    const sharedAccess = shared ? shared.access : null;
    if (sharedRole) {
      if (action === 'create') {
        const decision = decideCalendar({ viewerId: userId, access: sharedAccess, action: ACTION.CREATE });
        if (!decision.allowed) {
          throw Object.assign(new Error('共享日历的读写成员不能新建日程或任务：请让发起人创建，或由发起人在共享日历里操作。'), {
            code: 'write_reject', reason: 'shared-create-forbidden', status: 403,
          });
        }
      }
      if (action === 'delete') {
        const decision = decideCalendar({ viewerId: userId, access: sharedAccess, action: ACTION.DELETE });
        if (!decision.allowed) {
          throw Object.assign(new Error('只有发起人可以删除共享日历中的日程或任务。'), {
            code: 'write_reject', reason: 'shared-delete-forbidden', status: 403,
          });
        }
      }
      if (action === 'update') {
        const decision = decideCalendar({ viewerId: userId, access: sharedAccess, action: ACTION.EDIT });
        if (!decision.allowed) {
          throw Object.assign(new Error('该日历只有「只读」权限。'), {
            code: 'write_reject', reason: 'not-writable', status: 403,
          });
        }
      }
    }

    const current = await withUser(userId, () => store.getObject(calendarId, uid));
    const currentEtag = current ? current.etag : null;

    if (action === 'create') {
      if (current) throw conflict('exists', { expectedEtag: null, currentEtag });
    } else {
      if (!current) throw conflict('missing', { expectedEtag: expected, currentEtag: null });
      if (expected && currentEtag !== expected) {
        throw conflict('stale', { expectedEtag: expected, currentEtag });
      }
    }

    if (action !== 'delete') {
      const ics = String(input.ics || '');
      if (!ics) throw conflict('empty_after', { expectedEtag: expected, currentEtag });
      // 1.0.19（H1）：读写成员不能经 AI 改重复规则/实例日期（与 CalDAV、REST 同口径）。
      if (sharedRole === ROLE.WRITE && current && current.content) {
        const seriesOf = (text) => String(text || '').split(/\r?\n/)
          .filter((line) => /^(RRULE|RDATE|EXDATE|RECURRENCE-ID)[;:]/i.test(line))
          .map((line) => line.trim().toUpperCase())
          .sort()
          .join('\n');
        if (seriesOf(current.content) !== seriesOf(ics)) {
          const decision = decideEvent({
            viewerId: userId,
            event: null,
            calendarAccess: sharedAccess,
            action: ACTION.EDIT,
            changes: ['recurrence'],
          });
          if (!decision.allowed) {
            throw Object.assign(new Error('重复规则与系列设置只能由发起人修改。'), {
              code: 'write_reject', reason: 'recurrence_owner_only', status: 403,
            });
          }
        }
      }
      const put = await withUser(userId, () => store.putObject(calendarId, uid, ics));
      if (!put || put.missingCalendar) throw missingCalendar();
      logEvent('ai-change-applied', {
        userId, action, calendarId, uid, source: input.source || 'unknown',
        credentialId: input.credentialId || null, etag: put.etag,
      });
      return { etag: put.etag, created: action === 'create', deleted: false };
    }

    const del = await withUser(userId, () => store.deleteObject(calendarId, uid));
    if (!del || del.missingCalendar) throw missingCalendar();
    logEvent('ai-change-applied', {
      userId, action, calendarId, uid, source: input.source || 'unknown',
      credentialId: input.credentialId || null, etag: null,
    });
    return { etag: null, created: false, deleted: true };
  }

  /** 0.8.47（任务书 §三·b）：订阅日历对 AI 只能「只读 / 不可见」。 */
  async function subscriptionIdsFor(userId) {
    const metas = await listCalendarMetasFor(userId);
    return new Set(metas.filter((meta) => meta && meta.subscriptionUrl).map((meta) => meta.id));
  }

  /**
   * 订阅日历的授权归一：显式 hidden 保留用户选择；显式 write 降为 read；
   * 没列出的默认 read（普通日历没列出仍是 hidden）。
   */
  function applySubscriptionGrants(grants, explicit, subscriptionIds) {
    for (const calendarId of subscriptionIds) {
      if (Object.prototype.hasOwnProperty.call(explicit, calendarId)) {
        if (grants[calendarId] === GRANT_WRITE) grants[calendarId] = GRANT_READ;
      } else {
        grants[calendarId] = GRANT_READ;
      }
    }
    return grants;
  }

  /** 新建订阅时：该用户所有未吊销凭据对这只日历默认只读（显式 hidden 保留）。 */
  async function grantSubscriptionRead(userId, calendarId) {
    if (!calendarId) return 0;
    const file = await loadCredentials(userId);
    let changed = 0;
    for (const credential of file.credentials) {
      if (!credential || credential.revokedAt) continue;
      if (!credential.grants || typeof credential.grants !== 'object') credential.grants = {};
      const current = credential.grants[calendarId];
      if (current === undefined || current === GRANT_WRITE) {
        credential.grants[calendarId] = GRANT_READ;
        changed += 1;
      }
    }
    if (changed) await saveCredentials(userId, file);
    logEvent('ai-subscription-grants-read', { userId, calendarId, changed });
    return changed;
  }

  /** 1.0.0 P1：已接受的共享日历 → 既有「日历级三档」的默认映射（read / write）。 */
  async function sharedGrantMapFor(userId) {
    if (typeof store.listSharedCalendars !== 'function') return new Map();
    let items;
    try {
      items = await withUser(userId, () => store.listSharedCalendars());
    } catch {
      return new Map();
    }
    const map = new Map();
    for (const item of items || []) {
      const calendarId = item && item.meta ? item.meta.id : null;
      if (!calendarId) continue;
      map.set(calendarId, item.role === 'write' ? GRANT_WRITE : GRANT_READ);
    }
    return map;
  }

  /**
   * 1.0.0 P1：共享日历的授权归一。显式选择优先（用户可把 write 共享降为 read 或 hidden），
   * 没列出的按发起人给的 role 映射：write → write，read → read。不新开档位。
   */
  function applySharedGrants(grants, explicit, sharedGrants) {
    for (const [calendarId, level] of sharedGrants) {
      if (!Object.prototype.hasOwnProperty.call(explicit, calendarId)) {
        grants[calendarId] = level;
      }
    }
    return grants;
  }

  async function createCredential(userId, input = {}) {
    const label = normalizeLabel(input.label);
    const calendarIds = await calendarIdsFor(userId);
    // 1.0.21 B1：新建凭据的档位非法值返回 400（字段级），不静默回退为默认档位。
    // 读旧数据仍由 normalizeCredentialLimits / *_ModeOf 兜底。
    const modeRules = [
      ['writeMode', WRITE_MODES, '写入模式不合法'],
      ['deleteMode', DELETE_MODES, '删除方式不合法'],
      ['tagWriteMode', WRITE_MODES, '标签权限不合法'],
      ['tagDeleteMode', WRITE_MODES, '标签权限不合法'],
      ['shareInviteMode', SHARE_INVITE_MODES, '共享邀请处理方式不合法'],
    ];
    for (const [field, allowed, message] of modeRules) {
      if (input[field] !== undefined && !allowed.includes(input[field])) {
        throw invalid(field, message);
      }
    }
    const limits = normalizeCredentialLimits(input);
    const explicitGrants = normalizeGrantsInput(input.grants, calendarIds);
    const grants = { ...explicitGrants };
    const token = mintToken();
    const createdAt = new Date(now()).toISOString();
    // 0.4.23（M4 §S13）：代办批准只在至少一项操作方式为「提案」时有意义；否则强制关闭。
    const approvalAllowed = limits.writeMode === 'proposal' || limits.deleteMode === 'proposal';
    const agentApproval = input.agentApproval === true && approvalAllowed;
    // 0.4.22（M4 §S1）：PIN 可选；给了就必须是 4 位数字，存 bcrypt 哈希，明文不落盘。
    // 0.4.23（M4 §S11/S13）：代办批准关闭时忽略 PIN，也不保留任何 PIN 哈希。
    const pinHash = !agentApproval || input.pin === undefined || input.pin === null || input.pin === ''
      ? null
      : await hashPin(input.pin);
    const credential = {
      id: randomUUID(),
      ownerId: userId,
      label,
      tokenHash: hashSecret(token),
      tokenHint: tokenHintOf(token),
      pinHash,
      grants,
      timeWindow: limits.timeWindow,
      fieldMask: limits.fieldMask,
      writeMode: limits.writeMode,
      // 0.4.13（M4 §2 硬规则①）：删除模式跟凭据走，默认 proposal。
      deleteMode: limits.deleteMode,
      // 0.7.12（M6 §2.1）：标签两项权限（新建与编辑 / 删除），默认 proposal。
      tagWriteMode: limits.tagWriteMode,
      tagDeleteMode: limits.tagDeleteMode,
      // 1.0.19 阶段 6：共享邀请权限随凭据持久化，默认提案 + 主动发起关闭。
      shareInviteMode: limits.shareInviteMode,
      shareInviteOutbound: limits.shareInviteOutbound,
      agentApproval,
      // 0.9.1（C.4）：附件权限开关，默认开（老凭据升级后仍可读附件）。
      allowAttachments: input.allowAttachments !== false,
      rateLimit: normalizeRateLimit(input.rateLimit),
      createdAt,
      lastUsedAt: null,
      revokedAt: null,
    };
    // 未列出的日历默认 hidden：显式补齐，用户侧列表/摘要就不用再猜。
    for (const calendarId of calendarIds) {
      if (!Object.prototype.hasOwnProperty.call(credential.grants, calendarId)) {
        credential.grants[calendarId] = GRANT_HIDDEN;
      }
    }
    // 1.0.0 P1：共享日历按 role 映射到三档（显式选择优先）。
    applySharedGrants(credential.grants, explicitGrants, await sharedGrantMapFor(userId));
    // 0.8.47：订阅日历默认只读；显式 write 降为 read。
    applySubscriptionGrants(credential.grants, explicitGrants, await subscriptionIdsFor(userId));
    const file = await loadCredentials(userId);
    file.credentials.push(credential);
    await saveCredentials(userId, file);
    logEvent('ai-credential-created', { userId, id: credential.id, label });
    // 明文只在这里出现一次；之后任何读取都拿不到。
    return { credential, token };
  }

  async function updateCredential(userId, id, patch = {}) {
    if (!isPlainObject(patch)) throw invalid('body', '请求体必须是对象');
    const file = await loadCredentials(userId);
    const target = file.credentials.find((item) => item.id === id);
    if (!target) return null;
    if (target.revokedAt) throw conflict('凭据已吊销');
    if (patch.label !== undefined) target.label = normalizeLabel(patch.label);
    if (patch.grants !== undefined) {
      const calendarIds = await calendarIdsFor(userId);
      const next = normalizeGrantsInput(patch.grants, calendarIds);
      const grants = {};
      for (const calendarId of calendarIds) grants[calendarId] = GRANT_HIDDEN;
      Object.assign(grants, next);
      // 1.0.0 P1：共享日历按 role 补默认档（显式选择优先）。
      applySharedGrants(grants, next, await sharedGrantMapFor(userId));
      // 0.8.47：订阅日历只读——合法保存不报错，直接把 write 归一成 read。
      applySubscriptionGrants(grants, next, await subscriptionIdsFor(userId));
      target.grants = grants;
    }
    if (patch.timeWindow !== undefined) {
      const limits = normalizeCredentialLimits({ timeWindow: patch.timeWindow });
      target.timeWindow = limits.timeWindow;
    }
    if (patch.fieldMask !== undefined) {
      const limits = normalizeCredentialLimits({ fieldMask: patch.fieldMask });
      target.fieldMask = limits.fieldMask;
    }
    if (patch.writeMode !== undefined) {
      if (!WRITE_MODES.includes(patch.writeMode)) throw invalid('writeMode', '写入模式不合法');
      target.writeMode = patch.writeMode;
    }
    // 0.4.13（M4 §2 硬规则①）：删除双模式按凭据保存；非法值 400，不静默降级。
    if (patch.deleteMode !== undefined) {
      if (!DELETE_MODES.includes(patch.deleteMode)) throw invalid('deleteMode', '删除方式不合法');
      target.deleteMode = patch.deleteMode;
    }
    // 0.7.12（M6 §2.1）：标签两项权限（新建与编辑 / 删除）；与事件写入模式/删除模式互不影响。
    // 0.7.11 的 tagCreateMode / tagUpdateMode 不再识别：patch 里带上也不报错、不落盘。
    for (const field of ['tagWriteMode', 'tagDeleteMode']) {
      if (patch[field] === undefined) continue;
      if (!WRITE_MODES.includes(patch[field])) throw invalid(field, '标签权限不合法');
      target[field] = patch[field];
    }
    // 1.0.19 阶段 6：共享邀请权限（A 两档 / B 独立开关）；非法值 400，不静默降级。
    if (patch.shareInviteMode !== undefined) {
      if (!['proposal', 'direct'].includes(patch.shareInviteMode)) {
        throw invalid('shareInviteMode', '共享邀请处理方式不合法');
      }
      target.shareInviteMode = patch.shareInviteMode;
    }
    if (patch.shareInviteOutbound !== undefined) {
      if (typeof patch.shareInviteOutbound !== 'boolean') {
        throw invalid('shareInviteOutbound', '共享邀请主动发起开关不合法');
      }
      target.shareInviteOutbound = patch.shareInviteOutbound;
    }
    if (patch.rateLimit !== undefined) {
      target.rateLimit = normalizeRateLimit(patch.rateLimit);
    }
    // 0.9.1（C.4）：附件开关；只认布尔，默认保持现状（未传不改）。
    if (patch.allowAttachments !== undefined) {
      target.allowAttachments = patch.allowAttachments !== false;
    }
    // 0.4.13（M4 §4）：AI 端批准开关；只认布尔，其它值当 false（不悄悄打开）。
    if (patch.agentApproval !== undefined) {
      target.agentApproval = patch.agentApproval === true;
    }
    // 0.4.23（M4 §S11/S13）：没有提案模式时代办批准无效 → 关闭并清 PIN（改动模式或开关都要归一化）。
    const approvalAllowed = target.writeMode === 'proposal' || target.deleteMode === 'proposal';
    if (patch.writeMode !== undefined || patch.deleteMode !== undefined || patch.agentApproval !== undefined
      || patch.pin !== undefined || patch.clearPin !== undefined) {
      if (!approvalAllowed || target.agentApproval !== true) {
        target.agentApproval = false;
        target.pinHash = null;
      }
    }
    // 0.4.22（M4 §S1）：PIN 可改、可清；空字符串 = 不改，clearPin:true = 清空。
    if (approvalAllowed && target.agentApproval === true) {
      if (patch.clearPin === true) {
        target.pinHash = null;
      } else if (patch.pin !== undefined && patch.pin !== null && patch.pin !== '') {
        target.pinHash = await hashPin(patch.pin);
      }
    }
    await saveCredentials(userId, file);
    logEvent('ai-credential-updated', { userId, id });
    return target;
  }

  /**
   * 删除凭据（0.3.3 用户：「令牌吊销就直接删除」）。
   * 「吊销」不再写 `revokedAt` 留一条废记录，直接把凭据从表里删掉：
   * 令牌下一请求就验不过，用户侧列表也不再出现。
   * 删除即级联：该凭据下还没定论的提案一并 rejected，不留孤儿提案
   * （凭据已不存在，谁也无法再受理它们；留着只会让用户看到一个点不动的待办）。
   * 返回被删掉的凭据对象（路由用来回 deleted:true）；不存在返回 null。
   */
  async function removeCredential(userId, id) {
    const file = await loadCredentials(userId);
    const index = file.credentials.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const [removed] = file.credentials.splice(index, 1);
    await saveCredentials(userId, file);
    logEvent('ai-credential-deleted', { userId, id });
    const proposals = await loadProposals(userId);
    const at = new Date(now()).toISOString();
    let changed = 0;
    for (const proposal of proposals.proposals) {
      if (proposal.credentialId !== id) continue;
      if (proposalEffectiveStatus(proposal, now()) !== 'pending') continue;
      proposal.status = 'rejected';
      proposal.decidedAt = at;
      proposal.decidedReason = '凭据已删除';
      changed += 1;
    }
    if (changed > 0) {
      await saveProposals(userId, proposals);
      logEvent('ai-proposals-cascade-rejected', { userId, credentialId: id, count: changed });
    }
    return removed;
  }

  /** 保留旧名字给路由用；0.3.3 起语义就是删除。 */
  async function revokeCredential(userId, id) {
    return removeCredential(userId, id);
  }

  async function deleteCredential(userId, id) {
    const removed = await removeCredential(userId, id);
    return Boolean(removed);
  }

  async function touchLastUsed(userId, id, { ua = '' } = {}) {
    const file = await loadCredentials(userId);
    const target = file.credentials.find((item) => item.id === id);
    if (!target || target.revokedAt) return null;
    const at = now();
    const previous = target.lastUsedAt ? Date.parse(target.lastUsedAt) : 0;
    const nextUa = String(ua || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
    // 一分钟内重复调用不写盘，省 IO（lastUsedAt 只用于「最近使用」展示）。
    // 0.6.2：顺带记最近一次请求的 UA（界面解析机型/客户端）；UA 变了就写，不受节流限制。
    if (!previous || at - previous > 60 * 1000 || (nextUa && nextUa !== target.lastUa)) {
      target.lastUsedAt = new Date(at).toISOString();
      if (nextUa) target.lastUa = nextUa;
      await saveCredentials(userId, file);
    }
    return target;
  }

  /**
   * 令牌 → 凭据。吊销立即失效（`revokedAt` 非空直接跳过）。
   * 令牌不带用户线索，所以要扫全部账号的凭据表；凭据数量是「每人几条」，可接受。
   * P2：先用库里存的 `tokenHint`（令牌前 4 字符）预筛，前缀不符的不跑密码哈希
   * （bcrypt 每次 ~60ms，请求量大时这一层省下来的就是实打实的 CPU）。
   */
  async function findCredentialByToken(token) {
    if (!isAiToken(token)) return null;
    const hint = tokenHintOf(token);
    const list = typeof accounts.all === 'function' ? await accounts.all() : [];
    for (const account of list) {
      let credentials;
      try {
        credentials = await listCredentials(account.id);
      } catch {
        continue;
      }
      for (const credential of credentials) {
        if (credential.revokedAt) continue;
        if (!credential.tokenHash) continue;
        if (credential.tokenHint && hint && credential.tokenHint !== hint) continue;
        if (!verifySecretHash(token, credential.tokenHash)) continue;
        // 1.0.0 P1：老凭据没记过共享日历 → 按当前 role 在内存里补默认档，
        // 不写盘（下次用户在设置页保存时才落盘）。
        try {
          applySharedGrants(credential.grants, {}, await sharedGrantMapFor(account.id));
        } catch { /* 共享表读不到时保持原样 */ }
        return { userId: account.id, credential };
      }
    }
    return null;
  }

  /* --------------------------------------------------------------- 提案（按用户） */

  function normalizeProposalsFile(raw) {
    if (!isPlainObject(raw) || !Array.isArray(raw.proposals)) return null;
    const proposals = raw.proposals.filter((item) => isPlainObject(item) && item.id);
    return { version: 1, proposals };
  }

  /**
   * 0.4.12：非 pending 提案的「可以删掉」时间点。
   * 计时基准取 decidedAt（已决策）与 expiresAt（已过期）中较新者；两者都没有时
   * 退回 createdAt + PROPOSAL_TTL_MS（等价于「它刚过期的那一刻」）。
   */
  function proposalPruneAtMs(proposal) {
    const candidates = [];
    const decided = Date.parse((proposal && proposal.decidedAt) || '');
    if (Number.isFinite(decided)) candidates.push(decided);
    const expires = Date.parse((proposal && proposal.expiresAt) || '');
    if (Number.isFinite(expires)) candidates.push(expires);
    if (!candidates.length) {
      const created = Date.parse((proposal && proposal.createdAt) || '');
      candidates.push((Number.isFinite(created) ? created : 0) + PROPOSAL_TTL_MS);
    }
    return Math.max(...candidates);
  }

  async function loadProposals(userId) {
    const raw = await withUser(userId, () => store.readUserData(AI_PROPOSALS_NAME));
    const normalized = normalizeProposalsFile(raw);
    if (normalized) return normalized;
    if (raw !== null || (await fileExists(proposalsFile(userId)))) {
      const moved = await quarantine(userId, AI_PROPOSALS_NAME);
      logEvent('ai-proposals-quarantined', { userId, moved });
    }
    const empty = emptyProposals();
    await withUser(userId, () => store.writeUserData(AI_PROPOSALS_NAME, empty));
    return empty;
  }

  async function saveProposals(userId, value) {
    await withUser(userId, () => store.writeUserData(AI_PROPOSALS_NAME, { version: 1, proposals: value.proposals }));
    return value;
  }

  /** 读取时算过期（不依赖定时器），并把 pending 过期的写回 `expired`。 */
  async function listProposals(userId, { status = null } = {}) {
    const file = await loadProposals(userId);
    const at = now();
    let dirty = false;
    let removed = 0;
    const kept = [];
    const out = [];
    for (const proposal of file.proposals) {
      const effective = proposalEffectiveStatus(proposal, at);
      if (effective !== proposal.status) {
        proposal.status = effective;
        dirty = true;
      }
      // 0.4.12：非 pending 提案超过保留期从数据里删掉，避免 ai-proposals.json 只增不减。
      // pending 永远保留：超期先转 expired，再等满 RETENTION 才删。
      if (effective !== 'pending' && at - proposalPruneAtMs(proposal) >= PROPOSAL_RETENTION_MS) {
        removed += 1;
        dirty = true;
        continue;
      }
      kept.push(proposal);
      if (status && effective !== status) continue;
      out.push(proposal);
    }
    if (removed) {
      file.proposals = kept;
      logEvent('ai-proposals-pruned', { userId, removed });
    }
    if (dirty) await saveProposals(userId, file);
    return out;
  }

  async function getProposal(userId, id) {
    const file = await loadProposals(userId);
    const proposal = file.proposals.find((item) => item.id === id) || null;
    if (!proposal) return null;
    const effective = proposalEffectiveStatus(proposal, now());
    if (effective !== proposal.status) {
      proposal.status = effective;
      await saveProposals(userId, file);
    }
    return proposal;
  }

  /**
   * P2 入口：AI 侧生成提案（本阶段只做数据层与用户侧受理，P2 才接 REST）。
   * `before`/`after` 里的 `ics` 是最终写入内容，accept 时原样落库。
   */
  async function createProposal(userId, input = {}) {
    const action = String(input.action || '');
    if (!PROPOSAL_ACTIONS.includes(action)) throw invalid('action', '提案动作不合法');
    const credential = input.credentialId ? await getCredential(userId, input.credentialId) : null;
    if (input.credentialId && !credential) throw invalid('credentialId', '凭据不存在');
    const tagAction = isTagProposalAction(action);
    let calendarId = null;
    let uid = null;
    let tagId = null;
    if (tagAction) {
      // 0.7.11（M6 §4）：标签提案没有日历 / UID；标签全局可见，不做 calendarId 可见性校验。
      tagId = String(input.tagId || '').trim() || null;
      if (action !== 'tag_create' && !tagId) throw invalid('tagId', '标签提案缺少 tagId');
    } else {
      calendarId = normalizeCalendarId(input.calendarId);
      uid = normalizeUid(input.uid);
      // 0.8.47：订阅日历连提案都不收（写工具统一回 calendar_read_only）。
      await assertCalendarNotSubscription(userId, calendarId);
      if (credential && !isVisible(credential, calendarId)) {
        throw invalid('calendarId', '该凭据无权访问此日历');
      }
    }
    const note = String(input.note || '').slice(0, NOTE_MAX);
    const createdAt = now();
    const proposal = {
      id: randomUUID(),
      ownerId: userId,
      credentialId: input.credentialId || null,
      action,
      calendarId,
      uid,
      tagId,
      before: isPlainObject(input.before) ? input.before : null,
      after: isPlainObject(input.after) ? input.after : null,
      note,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + PROPOSAL_TTL_MS).toISOString(),
      status: 'pending',
      decidedAt: null,
      result: null,
    };
    const file = await loadProposals(userId);
    file.proposals.push(proposal);
    await saveProposals(userId, file);
    logEvent('ai-proposal-created', {
      userId, id: proposal.id, action, calendarId, uid, tagId,
    });
    return proposal;
  }

  async function markProposalDecided(userId, proposal, status, { reason = '', result = null, decidedBy = null } = {}) {
    proposal.status = status;
    proposal.decidedAt = new Date(now()).toISOString();
    proposal.decidedReason = reason;
    // 0.4.13（M4 §5）：谁批的——'agent'（MCP 工具）或 'user'（日历界面）。只认这两个值。
    proposal.decidedBy = decidedBy === 'agent' || decidedBy === 'user' ? decidedBy : null;
    proposal.result = result;
    const file = await loadProposals(userId);
    const index = file.proposals.findIndex((item) => item.id === proposal.id);
    if (index >= 0) file.proposals[index] = proposal;
    await saveProposals(userId, file);
    return proposal;
  }

  /**
   * 0.7.11（M6 §4）：标签提案受理。
   *
   * 与事件提案同一条入口（`acceptProposal`），区别只有两处：
   *   ① 不做 ICS / ETag 比对，改按 `before` 的 `{ emoji, name }` 校验标签仍存在且未被改过
   *      （被改过 → 409 `tag_changed`，提示重新发起）；
   *   ② 落库走 `tagStore` 的 `create` / `update` / `remove`，不另写一套注册表逻辑。
   * 过期与 pending 判定仍由调用方 `canAcceptProposal` 先做（与事件提案一致）。
   */
  async function acceptTagProposal(userId, proposal, { decidedBy = 'user' } = {}) {
    if (!tags || typeof tags.create !== 'function') {
      throw Object.assign(new Error('标签功能未启用'), { code: 'tag_unavailable', status: 503 });
    }
    const before = isPlainObject(proposal.before) ? proposal.before : {};
    const after = isPlainObject(proposal.after) ? proposal.after : {};
    const tagId = String(proposal.tagId || after.tagId || '').trim();
    let result;
    try {
      result = await withUser(userId, async () => {
        if (proposal.action === 'tag_create') {
          const draft = isPlainObject(after.tag) ? after.tag : {};
          const tag = await tags.create({ emoji: draft.emoji, name: draft.name, groupId: draft.groupId });
          return { tag: { id: tag.id, name: tag.name, emoji: tag.emoji || '' } };
        }
        const current = tagId ? await tags.resolve(tagId) : null;
        if (!current) throw tagChanged();
        const sameEmoji = String(current.emoji || '') === String(before.emoji || '');
        const sameName = String(current.name || '') === String(before.name || '');
        if (!sameEmoji || !sameName) throw tagChanged();
        if (proposal.action === 'tag_update') {
          const next = await tags.update(current.id, {
            emoji: after.emoji,
            name: after.name,
            groupId: after.groupId,
          });
          return { tag: { id: next.id, name: next.name, emoji: next.emoji || '' } };
        }
        // tag_delete：affected 优先取提案里记的值（发起时算的），取不到再现场数一遍。
        let affected = Number.isFinite(Number(before.affected)) ? Number(before.affected) : null;
        if (affected === null) {
          const data = await tags.list({ withCounts: true });
          const row = (data.tags || []).find((item) => item.id === current.id) || null;
          affected = row ? Number(row.count) || 0 : 0;
        }
        await tags.remove(current.id);
        return { removed: { id: current.id, name: current.name }, affected };
      });
    } catch (err) {
      throw tagErrorOf(err);
    }
    return markProposalDecided(userId, proposal, 'accepted', { result, decidedBy });
  }

  /**
   * 受理提案：先按 effective status 判（过期/已决 → 409），再按 ETag 判版本冲突
   * （冲突 → 409 + 当前 etag 详情），最后才写库。
   * 写入本身走 `applyChange`（与 AI 直写同一份语义，P2 起不再有第二套写规则）。
   */
  async function acceptProposal(userId, id, { decidedBy = 'user' } = {}) {
    const proposal = await getProposal(userId, id);
    if (!proposal) return { missing: true };
    const allowed = canAcceptProposal(proposal, now());
    if (!allowed.ok) throw conflict(allowed.reason, { status: proposal.status });
    if (isTagProposalAction(proposal.action)) return acceptTagProposal(userId, proposal, { decidedBy });

    const before = isPlainObject(proposal.before) ? proposal.before : {};
    const after = isPlainObject(proposal.after) ? proposal.after : {};
    // 0.9.38：循环任务完成提案带一份归档实例 after.archive。先创建新 UID 的
    // 已完成历史，再把原 UID 推进到下一期；后者失败时补偿删除刚建的历史，
    // 避免用户批准后只留下半次写入。
    const archive = isPlainObject(after.archive) ? after.archive : null;
    let archiveCreated = false;
    if (archive && proposal.action === 'update') {
      await applyChange(userId, {
        action: 'create',
        calendarId: proposal.calendarId,
        uid: archive.uid,
        ics: archive.ics,
        expectEtag: null,
        source: 'proposal-accept-archive',
        credentialId: proposal.credentialId || null,
      });
      archiveCreated = true;
    }
    let result;
    try {
      result = await applyChange(userId, {
        action: proposal.action,
        calendarId: proposal.calendarId,
        uid: proposal.uid,
        ics: after.ics,
        expectEtag: before.etag || null,
        source: 'proposal-accept',
        credentialId: proposal.credentialId || null,
      });
    } catch (err) {
      if (archiveCreated) {
        await applyChange(userId, {
          action: 'delete',
          calendarId: proposal.calendarId,
          uid: archive.uid,
          source: 'proposal-accept-rollback',
          credentialId: proposal.credentialId || null,
        }).catch(() => {});
      }
      throw err;
    }
    if (archiveCreated) result.archivedUid = archive.uid;
    return markProposalDecided(userId, proposal, 'accepted', { result, decidedBy });
  }

  async function rejectProposal(userId, id, { reason = '', decidedBy = 'user' } = {}) {
    const proposal = await getProposal(userId, id);
    if (!proposal) return { missing: true };
    const allowed = canAcceptProposal(proposal, now());
    if (!allowed.ok) throw conflict(allowed.reason, { status: proposal.status });
    return markProposalDecided(userId, proposal, 'rejected', { reason, decidedBy });
  }

  /* ------------------------------------------------------------------ 迁移 */

  /**
   * 幂等：为每个账号建空集合 + 实例设置文件。已存在的（含用户改过的）原样保留。
   * 返回计数供迁移标记与 `--migrate` 摘要。
   */
  async function ensureAiCollections() {
    const settings = await ensureSettingsFile();
    const result = { users: 0, created: 0, repaired: 0, settingsCreated: Boolean(settings.created) };
    const list = typeof accounts.all === 'function' ? await accounts.all() : [];
    for (const account of list) {
      result.users += 1;
      const rawCredentials = await readCredentialsRaw(account.id);
      const credentialsValid = Boolean(normalizeCredentialsFile(rawCredentials));
      if (!credentialsValid) {
        // 文件在但读不出来/形状不对 = 损坏（留证后重建）；文件不在 = 新装（直接建空）。
        const existed = await fileExists(credentialFile(account.id));
        if (existed) {
          const moved = await quarantine(account.id, AI_CREDENTIALS_NAME);
          result.repaired += 1;
          logEvent('ai-credentials-quarantined', { userId: account.id, moved });
        } else {
          result.created += 1;
        }
        await writeCredentialsRaw(account.id, emptyCredentials());
      }
      const rawProposals = await withUser(account.id, () => store.readUserData(AI_PROPOSALS_NAME));
      const proposalsValid = Boolean(normalizeProposalsFile(rawProposals));
      if (!proposalsValid) {
        const existed = await fileExists(proposalsFile(account.id));
        if (existed) {
          const moved = await quarantine(account.id, AI_PROPOSALS_NAME);
          result.repaired += 1;
          logEvent('ai-proposals-quarantined', { userId: account.id, moved });
        }
        await withUser(account.id, () => store.writeUserData(AI_PROPOSALS_NAME, emptyProposals()));
      }
    }
    logEvent('ai-collections-ready', result);
    return result;
  }

  return {
    // 请求上下文（0.7.0：标签注册表在用户级 KV 里，服务层要按凭据 userId 读）
    withUser,
    // 设置
    readSettings,
    writeSettings,
    ensureSettingsFile,
    // 凭据
    listCredentials,
    getCredential,
    createCredential,
    updateCredential,
    revokeCredential,
    deleteCredential,
    findCredentialByToken,
    touchLastUsed,
    calendarIdsFor,
    // 事件读写（P2）
    listCalendarMetasFor,
    grantSubscriptionRead,
    calendarExistsFor,
    calendarMetaFor,
    listObjectsFor,
    getObjectFor,
    applyChange,
    // 提案
    listProposals,
    getProposal,
    createProposal,
    acceptProposal,
    rejectProposal,
    // 迁移
    ensureAiCollections,
    // 常量（测试/诊断用）
    settingsPath,
    notFoundBody: () => ({ ...NOT_FOUND_BODY }),
    _defaults: { DEFAULT_PAST_DAYS, DEFAULT_FUTURE_DAYS, DEFAULT_FIELD_MASK, PROPOSAL_TTL_MS },
  };
}
