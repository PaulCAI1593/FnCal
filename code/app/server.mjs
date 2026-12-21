#!/usr/bin/env node
/**
 * fnOS CalDAV — application entry point (M3.2 skeleton).
 *
 * Responsibilities:
 *   - configuration from the environment (TRIM_PKGVAR first, sane fallback)
 *   - process lifecycle: PID file, graceful SIGINT/SIGTERM, optional stdin-EOF
 *     fallback (Windows/service wrappers that cannot deliver a catchable SIGTERM)
 *   - no source-IP guard: 0.1.7 removed the LAN-only network guard at the user's
 *     request; every source is accepted, rate-limit/audit/CSRF/session stay
 *   - routing: `/api/*` -> REST facade, everything else -> DAV handler
 *   - startup wiring: accounts (bcrypt, vendored), session secret, rate limiter,
 *     audit log, JSON Lines app log
 *
 * Zero cloud; the only third-party code is the vendored bcryptjs and the
 * vendored iCal modules under app/vendor/ (see THIRD_PARTY_NOTICES.md).
 *
 * Run:  node server.mjs
 */

import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { readFileSync, appendFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createStore } from './store/file-store.mjs';
import { createDavHandler } from './dav/handler.mjs';
import { createApiHandler } from './api/index.mjs';
import { createKvApi } from './api/kv.mjs';
import { createAdminApi } from './api/admin.mjs';
import { createDataApi } from './api/data.mjs';
import { createCalendarsApi } from './api/calendars.mjs';
import { createSharesApi } from './api/shares.mjs';
import { createSubscriptionScheduler, syncSubscription, testSubscriptionUrl } from './lib/subscriptions.mjs';
import { createAttachmentsApi } from './api/attachments.mjs';
import { createInstanceApi } from './api/instance.mjs';
import { createBackupApi } from './api/backup.mjs';
import { createBackupService } from './lib/backup-service.mjs';
import { createRestoreLock } from './lib/restore-lock.mjs';
import { createAttachmentSettingsStore } from './lib/attachment-settings-store.mjs';
import { createFolderGrantsStore } from './lib/folder-grants.mjs';
import { createFoldersApi } from './api/folders.mjs';
import { createAttachmentStore } from './lib/attachments.mjs';
import { createNasAttachmentStore } from './lib/nas-attachments.mjs';
import { createTagsApi } from './api/tags.mjs';
import { createAnnualApi } from './api/annual.mjs';
import { createTagStore } from './lib/tags.mjs';
import { createAiApi } from './api/ai.mjs';
import { createAiRest } from './api/ai-rest.mjs';
import { createWidgetRest } from './api/widget-rest.mjs';
import { createMcp } from './api/mcp.mjs';
import { createApprovalPage, APPROVAL_PAGE_PREFIX } from './api/approval-page.mjs';
// 0.8.30（任务书 §二）：年度总结图片链接——页面与原始字节都给收不到图片的客户端。
import { createAnnualImagePage, ANNUAL_IMAGE_PREFIX } from './api/annual-image-page.mjs';
// 0.9.1（任务书 §三·五 C）：MCP 附件分享页 `/i/a/<token>`——必须比年度总结的 `/i/` 先注册。
import { createAttachmentSharePage, ATTACHMENT_SHARE_PREFIX } from './api/attachment-share-page.mjs';
// 0.9.1（任务书 §三·五 C.3）：附件上传链接——页面只凭令牌 + PIN，接口只看链接令牌。
import { createUploadLinkPage, UPLOAD_LINK_PREFIX } from './api/upload-link-page.mjs';
import { createUploadLinksApi, UPLOAD_LINKS_API_PREFIX } from './api/upload-links.mjs';
import { createAttachmentLinks } from './lib/attachment-links.mjs';
import { createUploadLinks } from './lib/upload-links.mjs';
import { DEFAULT_ACCENT } from './lib/accent.mjs';
import { createApprovalLinks } from './lib/approval-link.mjs';
import { createAnnualImages } from './lib/annual-image-link.mjs';
import { createApprovalReceipts } from './lib/approval-receipts.mjs';
import { createAiService } from './lib/ai-service.mjs';
import { createAiTrash } from './lib/ai-trash.mjs';
import { createAiRateLimiter } from './lib/ai-rate-limit.mjs';
import { NOT_FOUND_JSON } from './lib/ai-grants.mjs';
import { createLogger } from './lib/log.mjs';
import { createMigration, resolveMigrationOptions } from './lib/migration.mjs';
import { createReconciler } from './lib/reconcile.mjs';
import { createAiStore } from './lib/ai-store.mjs';
import { createWidgetStore } from './lib/widget-store.mjs';
// 0.6.1（M5 §S1）：会话的服务端记录（逐台撤销登录设备）。
import { createSessionStore } from './lib/session-store.mjs';
import { createAccountStore } from './auth/accounts.mjs';
import { loadOrCreateSecret, createSessionCodec } from './auth/session.mjs';
import { createRateLimiter } from './auth/rate-limit.mjs';
import { createAuditLog } from './auth/audit.mjs';
import { createAuthService } from './auth/index.mjs';
import { createSecurityService } from './security/service.mjs';
import { createSecretVault } from './security/vault.mjs';
import { createProxyResolver } from './security/proxy.mjs';
import { createSecurityApi } from './api/security.mjs';
import { createStaticHandler, resolveWebDir } from './lib/static.mjs';
import { runWithContext } from './lib/request-context.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 0.2.9：阻断「CalDAV 老数据读不到」（启动常驻对账自愈 + --diagnose/--repair + 设置页自检行）
//        + 16 条 UI（搜索筛选/头像菜单/账号编辑删除/拖拽手柄/非本月浅灰/周号竖排/页签间距/
//        复选框主题色/未应用提示常驻/年视图今天环留空隙/多日条连续填色/日程天数标注/
//        周视图与年视图连条+长事件置顶/日程加载更多/详情卡所属日历）。
// 0.2.8：真机 9 条 UI 修复（筛选合体/任务栏关闭/二级菜单翻转/自定义色选中/浅灰与滚动条/年视图圆/齿轮设置/账号管理重做/设置页签）+ 周号竖排。
// 0.2.7：覆盖升级残留进程/端口占用修复（只改 fnos 生命周期脚本，应用代码未改）。
// 0.2.6：仅更新 logo 为 v8（用户最终确认版）；功能代码与 0.2.4 完全一致。
// 0.2.4：真机复测 13 项修复（清空装配链、设置开关命中区、搜索筛选入口、选中行底色、
// 复选框语义、任务日历、任务栏勾色、HTTPS 提示收敛、行菜单二级菜单、自定义颜色圆、
// 周数双口径、年视图圆底色、用户管理编辑 + 密码策略）。
// 0.2.16：A 批五条（保存失败不关窗、412 出口、登录三缺一、401 保草稿、i18n 收口）——
// 版本号只用于包标识，功能改动全在前端 www；后端仅 VERSION 变更。
// 0.2.17：B 批 UI 八条（手机月视图文字 chip、触屏 44px、空态两级、周数联动+快捷键清单、
// 开关对比度、迷你月历点线、年视图换行断开、「四日」）——同样是纯前端。
// 0.2.18：C 批七条（年视图圆几何、迷你点线一整条、四视图拼接条与箭头方向、
// 搜索面板加宽、编辑弹窗农历日期选择、搜索胶囊圆头等高）——同样是纯前端。
// 0.6.7：手机月视图日号行的节日名 / 节气名在真机上被裁掉一点（用户：「手机端的
// 节气又被挡掉了一点，节日也是」）——承载盒补 1px 保护边、上下各留 1px、字体就绪后
// 重新量宽。纯前端，无接口与数据变化。
// 0.7.9：月格「今天」胶囊贴右、全天任务 emoji 被前导挤掉、平板周视图名称只显示
// 0.8.28 的 MCP 年度总结；0.8.29 只给桌面卡片摘要接口加四个只读标签字段（tagEmoji / tagGroupId / tagGroupName / tagGroupIndex），
// 不新增正文，busy 时一律 null。
export const VERSION = '1.0.23';

const ADMIN_INITIAL_PASSWORD_FILE = 'admin-initial-password.txt';
const DEFAULT_UID_DOMAIN = 'caldav.local';

function envFlag(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());
}

/**
 * `<varDir>/config.json` (M2 §4.1) is written by the fnOS install wizard.
 * Only the keys the Node backend consumes are read here; unknown keys are
 * ignored so the package scripts can own the rest. A malformed file must not
 * stop the service (the wizard validates it, but a hand-edited file can be
 * broken): treat it as absent.
 */
function readVarConfig(varDir) {
  try {
    const raw = readFileSync(path.join(varDir, 'config.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The UID domain appended to generated UIDs (M3.9). Never contains '@'. */
export function normalizeUidDomain(value) {
  const text = String(value ?? '').trim().replace(/^@+/, '').toLowerCase();
  if (!text || text.length > 255) return DEFAULT_UID_DOMAIN;
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(text)) return DEFAULT_UID_DOMAIN;
  return text;
}

/**
 * 0.1.9 诊断：读安装入口模板 `app/ui/config` 的 port 值（全新安装时应已展开成
 * 数字；覆盖升级可能仍是未展开的 `${wizard_port}` 或为空）。用于在健康接口
 * 与启动日志里区分「入口模板」和「本次实际监听端口」，排查卡片地址无端口。
 * 读不到返回 null，绝不影响启动。
 */
export function readEntryPortTemplate(appDest = process.env.TRIM_APPDEST) {
  if (!appDest) return null;
  try {
    const raw = readFileSync(path.join(appDest, 'ui', 'config'), 'utf8');
    const parsed = JSON.parse(raw);
    const entry = parsed && parsed['.url'] && parsed['.url']['FnCal.main'];
    return entry && typeof entry.port === 'string' ? entry.port : null;
  } catch {
    return null;
  }
}

/** '' (root) or '/dav' — never with a trailing slash. */
function normalizeDavPrefix(value) {
  const text = String(value || '').trim().replace(/^\/+|\/+$/g, '');
  return text ? `/${text}` : '';
}

/** fnOS 统一网关的公开前缀，例如 `/app/FnCal`（0.1.6）。 */
export function normalizeGatewayPrefix(value) {
  const text = String(value || '').trim().replace(/^\/+|\/+$/g, '');
  return text ? `/${text}` : '/app/FnCal';
}

/**
 * 统一网关的 Unix Socket 列表（0.1.6）。官方文档要求放在 `${TRIM_APPDEST}/app.sock`；
 * 社区实测也有应用放在应用根目录，因此允许逗号分隔多个路径，逐个尝试监听。
 */
export function parseGatewaySockets(env = process.env) {
  const raw = env.CALDAV_GATEWAY_SOCKETS !== undefined
    ? env.CALDAV_GATEWAY_SOCKETS
    : env.CALDAV_GATEWAY_SOCKET;
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => path.resolve(item));
}

/**
 * True for paths owned by the CalDAV handler rather than the SPA. With the
 * default empty prefix the collections live at the URL root; with a prefix the
 * whole `<prefix>/…` subtree belongs to DAV.
 */
export function isDavPath(pathname, prefix = '') {
  if (pathname === '/.well-known/caldav') return true;
  const base = prefix || '';
  if (!base) {
    return pathname === '/principals' || pathname.startsWith('/principals/')
      || pathname === '/calendars' || pathname.startsWith('/calendars/');
  }
  return pathname === base || pathname.startsWith(`${base}/`);
}

export function resolveConfig(env = process.env) {
  const varDir = env.TRIM_PKGVAR && env.TRIM_PKGVAR.trim()
    ? path.resolve(env.TRIM_PKGVAR)
    : path.resolve(__dirname, 'var');
  const fileConfig = readVarConfig(varDir);
  // UID domain priority: CALDAV_UID_DOMAIN env -> config.json:uidDomain ->
  // caldav.local. The fnOS install wizard writes uidDomain into config.json,
  // so the env var is only an override for local runs/tests.
  const uidDomain = normalizeUidDomain(
    env.CALDAV_UID_DOMAIN !== undefined ? env.CALDAV_UID_DOMAIN : fileConfig.uidDomain,
  );
  // M3.7: the Vite build served on the same port. CALDAV_WEB_DIR wins, then the
  // packaged `app/www`, then the dev `code/web/dist`; null keeps DAV-only mode.
  const webDir = resolveWebDir({ appDir: __dirname, env });
  // Administrator bootstrap password, in priority order:
  //   CALDAV_ADMIN_PASSWORD -> CALDAV_PASS -> built-in dev default "caldav".
  // An explicitly empty value ("") means "generate one and write it to a 0600
  // file". Real installs must set CALDAV_ADMIN_PASSWORD (README §安全).
  const adminPassword = env.CALDAV_ADMIN_PASSWORD !== undefined
    ? env.CALDAV_ADMIN_PASSWORD
    : (env.CALDAV_PASS !== undefined ? env.CALDAV_PASS : 'caldav');
  return {
    version: VERSION,
    // 监听端口优先级：env（本机测试/覆盖）→ config.json:port（安装向导写入）→ 5280。
    port: Number(env.CALDAV_PORT || fileConfig.port || 5280),
    // 0.2.13：HTTPS 端口由安装/应用设置向导写入 config.json:httpsPort（默认 5243），
    // 之后可在安全设置里覆盖（security.json 优先）。
    httpsPort: Number(env.CALDAV_HTTPS_PORT || fileConfig.httpsPort || 5243),
    // 0.1.9 诊断：install_callback 写入的端口 + 安装入口模板里的 port 值。
    configPort: Number.isFinite(Number(fileConfig.port)) ? Number(fileConfig.port) : null,
    entryPortTemplate: readEntryPortTemplate(env.TRIM_APPDEST),
    host: env.CALDAV_HOST || '0.0.0.0',
    // Legacy single-account knobs kept so existing DAV Basic clients and the
    // conformance baseline keep working; the account itself lives in accounts.json.
    user: env.CALDAV_USER || 'caldav',
    pass: env.CALDAV_PASS || 'caldav',
    auth: String(env.CALDAV_AUTH || 'on').toLowerCase() !== 'off',
    adminUsername: env.CALDAV_USER || 'caldav',
    adminDisplayName: env.CALDAV_ADMIN_DISPLAY_NAME || '管理员',
    adminPassword,
    secureCookies: envFlag(env.CALDAV_SECURE_COOKIES),
    // 0.2.0 数据迁移的人工开关（见 lib/migration.mjs）。
    migrationDisable: envFlag(env.CALDAV_MIGRATION_DISABLE) || envFlag(fileConfig.migrationDisable),
    migrationRollback: envFlag(env.CALDAV_MIGRATION_ROLLBACK) || envFlag(fileConfig.migrationRollback),
    stdinExit: envFlag(env.CALDAV_STDIN_EXIT),
    davPrefix: normalizeDavPrefix(env.CALDAV_DAV_PREFIX),
    // 0.1.6：统一网关入口（Socket listener）与公开前缀。没有 socket 环境变量时
    // 保持「纯 TCP 端口」旧行为，测试与直连不受影响。
    gatewayPrefix: normalizeGatewayPrefix(env.CALDAV_GATEWAY_PREFIX),
    gatewaySockets: parseGatewaySockets(env),
    uidDomain,
    webDir,
    // 0.1.10：入口 type=url（浏览器标签打开），不需要被嵌入 → 默认只允许 'self'。
    frameAncestors: env.CALDAV_FRAME_ANCESTORS || "'self'",
    configFile: path.join(varDir, 'config.json'),
    varDir,
    calendarsDir: env.CALDAV_CALENDARS_DIR
      ? path.resolve(env.CALDAV_CALENDARS_DIR)
      : path.join(varDir, 'calendars'),
    logFile: env.CALDAV_LOG ? path.resolve(env.CALDAV_LOG) : path.join(varDir, 'logs', 'app.log'),
    pidFile: env.CALDAV_PID ? path.resolve(env.CALDAV_PID) : path.join(varDir, 'caldav.pid'),
    accountsFile: env.CALDAV_ACCOUNTS_FILE ? path.resolve(env.CALDAV_ACCOUNTS_FILE) : path.join(varDir, 'accounts.json'),
    secretFile: env.CALDAV_SECRET_FILE ? path.resolve(env.CALDAV_SECRET_FILE) : path.join(varDir, 'secret.key'),
    auditFile: env.CALDAV_AUDIT_LOG ? path.resolve(env.CALDAV_AUDIT_LOG) : path.join(varDir, 'logs', 'audit.log'),
    // 0.2.13：安全设置独立命名空间（HTTPS/证书/TOTP/白名单…），缺省全关等价旧行为。
    securityFile: env.CALDAV_SECURITY_FILE ? path.resolve(env.CALDAV_SECURITY_FILE) : path.join(varDir, 'security.json'),
  };
}

function processIsAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function acquirePid(config, logger) {
  await fs.mkdir(path.dirname(config.pidFile), { recursive: true });
  try {
    const raw = await fs.readFile(config.pidFile, 'utf8');
    const oldPid = Number.parseInt(raw.trim(), 10);
    if (processIsAlive(oldPid) && oldPid !== process.pid) {
      logger.event('pid-conflict', { pidFile: config.pidFile, oldPid });
      throw new Error(`another instance is running (pid=${oldPid}, pidFile=${config.pidFile})`);
    }
    logger.event('pid-stale', { pidFile: config.pidFile, oldPid });
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  await fs.writeFile(config.pidFile, `${process.pid}\n`, 'utf8');
}

async function releasePid(config) {
  try {
    const raw = await fs.readFile(config.pidFile, 'utf8');
    if (Number.parseInt(raw.trim(), 10) === process.pid) await fs.unlink(config.pidFile);
  } catch {
    /* already gone */
  }
}

/** Create the administrator on first start; store a generated password 0600. */
async function bootstrapAdmin({ config, accounts, logger }) {
  const result = await accounts.ensureAdmin({
    username: config.adminUsername,
    displayName: config.adminDisplayName,
    password: config.adminPassword,
  });
  if (!result.created) {
    logger.event('accounts-loaded', { file: config.accountsFile, accounts: (await accounts.all()).length });
    return { created: false };
  }
  let passwordFile = null;
  if (result.generatedPassword) {
    passwordFile = path.join(config.varDir, ADMIN_INITIAL_PASSWORD_FILE);
    await fs.mkdir(path.dirname(passwordFile), { recursive: true });
    await fs.writeFile(passwordFile, `${result.generatedPassword}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      await fs.chmod(passwordFile, 0o600);
    } catch {
      /* Windows: advisory */
    }
  }
  logger.event('admin-initialized', {
    username: result.account.username,
    id: result.account.id,
    passwordSource: result.generatedPassword ? 'generated' : 'env',
    passwordFile,
  });
  return { created: true, username: result.account.username, passwordFile };
}

export async function createApp(
  config = resolveConfig(),
  { logger = createLogger({ file: config.logFile }), skipAutoReconcile = false, readOnly = false } = {},
) {
  await fs.mkdir(path.dirname(config.logFile), { recursive: true });

  // M3.9: the vendored ics.js appends this domain to generated UIDs; set it
  // before anything can export an .ics. Client-supplied UIDs are never touched.
  globalThis.__FNCAL_UID_DOMAIN__ = normalizeUidDomain(config.uidDomain);

  // M3.3: per-user calendar store. The request context (lib/request-context.mjs)
  // carries the authenticated user id to the store on every request.
  const store = createStore({ root: config.calendarsDir, logger });
  await store.ensureRoot();

  // 0.9.0：附件与日历对象同盘（`<calendarDir>/attachments/<seriesUid>/`），
  // 备份数据目录即带附件。启动时清一次孤儿文件：上传只写临时名再 rename，
  // 进程被杀可能留下没有 meta 记录的字节，这里连带空的附件目录一起收掉。
  // 0.9.1（F.4B/E.1）：附件存放位置与限额是实例级设置（`<varDir>/attachment-settings.json`，
  // 仅管理员可改；全机器统一一个位置）。
  const attachmentSettings = createAttachmentSettingsStore({ varDir: config.varDir, logger });
  // 0.9.28 R38：其他用户的文件夹访问权限（`<varDir>/folder-grants.json`，仅管理员可改）。
  const folderGrants = createFolderGrantsStore({ varDir: config.varDir, logger });
  const attachmentStore = createAttachmentStore({ store, logger, limits: attachmentSettings });
  // 0.9.1（E）：附件库可能在 NAS 文件夹（`settings.attachmentStorage === 'nas'`），
  // 与 appdata 附件库共用同一个路由层，按当前设置分派。
  const nasAttachmentStore = createNasAttachmentStore({ store, logger });
  try {
    const pruned = await attachmentStore.pruneOrphans();
    if (pruned.files || pruned.entries || pruned.dirs) {
      logger.event('attachments-pruned', pruned);
    }
  } catch (err) {
    logger.event('attachments-prune-failed', { message: err && err.message });
  }

  // 0.2.37（S4）：先把会话密钥读出来，再建账号库 —— 账号库用它经 HKDF 派生的
  // 落盘密文艺（TOTP 种子），旧明文在首次读取时自动改写为 `enc:v1:` 密文。
  const secret = await loadOrCreateSecret(config.secretFile);
  const session = createSessionCodec({ secret });
  const vault = createSecretVault({ secret, info: 'fncal/totp-v1' });

  const accounts = createAccountStore({ file: config.accountsFile, logger, vault });
  const admin = await bootstrapAdmin({ config, accounts, logger });

  // Every existing account gets its two automatic calendars on startup
  // (idempotent): `default` ("我的日历", VEVENT) and `tasks` ("任务", VTODO).
  // `readOnly`（--diagnose）不写盘：不建日历、不迁移、不修数据。
  if (!readOnly) {
    for (const account of await accounts.all()) {
      await store.ensureUser(account.id);
    }
  }

  // 0.2.0 data migration (v1 -> v2). Runs before the listeners start; a failure
  // restores the pre-migration backup and rejects here, so the process exits
  // non-zero instead of serving a half-migrated data set.
  const migration = createMigration({
    store,
    accounts,
    varDir: config.varDir,
    logger,
    options: resolveMigrationOptions(config),
  });
  await (readOnly ? Promise.resolve() : migration.run());
  // A rollback restores a pre-0.2.0 tree that has no `tasks` calendar; make sure
  // the automatic calendars exist again for the running process.
  if (!readOnly) {
    for (const account of await accounts.all()) {
      await store.ensureUser(account.id);
    }
    await store.purgeTrash();
  }

  // 0.9.6 §一·1：附件内容寻址迁移（旧附件 → `<userDir>/.data/blobs`）。
  // 后台跑，不阻塞监听：状态落 `<userDir>/.data/blobs-migrate.json`，
  // `done` 不再扫；`failed` 下次启动重跑（可重入、先写 blob 再换链接、失败不删旧文件）。
  // `readOnly`（--diagnose / --repair）不写盘。
  const blobMigration = readOnly
    ? Promise.resolve([])
    : (async () => {
      const results = [];
      let list = [];
      try {
        list = await accounts.all();
      } catch (err) {
        logger.event('attachment-blob-migrate-failed', { message: err && err.message });
        return results;
      }
      for (const account of list) {
        try {
          results.push(await attachmentStore.migrateBlobs({ userId: account.id }));
        } catch (err) {
          logger.event('attachment-blob-migrate-failed', {
            userId: account.id, message: err && err.message,
          });
        }
      }
      // 附件库放在 NAS 时同一套规则（任务书 §一·1 要求 app 与 library 都去重）。
      try {
        const settings = attachmentSettings.read();
        if (settings && settings.attachmentStorage === 'library' && settings.attachmentRoot) {
          results.push(await nasAttachmentStore.migrateBlobs({ root: settings.attachmentRoot }));
        }
      } catch (err) {
        logger.event('attachment-blob-migrate-failed', { storage: 'library', message: err && err.message });
      }
      return results;
    })();

  // 0.9.6 §一·3：孤儿正本与空目录清理（宽限期 24h，与 blob 回收站 TTL 一致）。
  // 触发时机：启动一次 + 每日定时；**不在请求路径上**做全盘扫描。
  // 判定保守：无任何 meta 引用且超过宽限期才动；`.trash` 未到期不碰；空目录才删。
  const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
  const ORPHAN_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

  async function runAttachmentOrphanSweep(reason = 'startup') {
    const users = [];
    const library = [];
    let list = [];
    try {
      list = await accounts.all();
    } catch (err) {
      logger.event('attachment-orphan-sweep-failed', { reason, message: err && err.message });
    }
    for (const account of list) {
      try {
        const result = await attachmentStore.cleanupOrphans({ userId: account.id, graceMs: ORPHAN_GRACE_MS });
        if (result.blobsTrashed || result.prefixesRemoved || result.emptyDirs
          || result.thumbsRemoved || result.trashPurged || result.failures) {
          users.push(result);
        }
      } catch (err) {
        logger.event('attachment-orphan-sweep-failed', {
          reason, userId: account.id, message: err && err.message,
        });
      }
    }
    try {
      const settings = attachmentSettings.read();
      if (settings && settings.attachmentStorage === 'library' && settings.attachmentRoot) {
        const result = await nasAttachmentStore.cleanupOrphans({
          root: settings.attachmentRoot, graceMs: ORPHAN_GRACE_MS,
        });
        if (result.blobsTrashed || result.prefixesRemoved || result.thumbsRemoved
          || result.trashPurged || result.failures) {
          library.push(result);
        }
      }
    } catch (err) {
      logger.event('attachment-orphan-sweep-failed', {
        reason, storage: 'library', message: err && err.message,
      });
    }
    const totals = [...users, ...library].reduce((acc, item) => ({
      blobsTrashed: acc.blobsTrashed + (item.blobsTrashed || 0),
      bytesTrashed: acc.bytesTrashed + (item.bytesTrashed || 0),
      emptyDirs: acc.emptyDirs + (item.emptyDirs || 0),
      thumbsRemoved: acc.thumbsRemoved + (item.thumbsRemoved || 0),
      trashPurged: acc.trashPurged + (item.trashPurged || 0),
      failures: acc.failures + (item.failures || 0),
    }), {
      blobsTrashed: 0, bytesTrashed: 0, emptyDirs: 0, thumbsRemoved: 0, trashPurged: 0, failures: 0,
    });
    const summary = { reason, at: new Date().toISOString(), users, library, totals };
    logger.event('attachment-orphans-swept', { reason, users: users.length, library: library.length, ...totals });
    return summary;
  }

  // 启动：等附件去重迁移结束再扫（迁移会把旧文件变成 blob，扫描要看到最终状态）。
  const orphanSweepStartup = readOnly
    ? Promise.resolve(null)
    : blobMigration
      .then(() => runAttachmentOrphanSweep('startup'))
      .catch((err) => {
        logger.event('attachment-orphan-sweep-failed', { reason: 'startup', message: err && err.message });
        return null;
      });
  const orphanSweepTimer = readOnly
    ? null
    : setInterval(() => { void runAttachmentOrphanSweep('daily'); }, ORPHAN_SWEEP_INTERVAL_MS);
  if (orphanSweepTimer && typeof orphanSweepTimer.unref === 'function') orphanSweepTimer.unref();

  // 0.2.9（发布阻断）：启动自愈对账——与迁移标记解耦，每次启动都按用户/日历把
  // 老 KV 里缺失的对象补写成 .ics（幂等、不覆盖已有），并补建缺失的自定义日历。
  // 失败不阻断启动（Web 仍可用），原因写日志；`--diagnose` / `--repair` 可单独跑。
  const reconciler = createReconciler({
    store,
    accounts,
    varDir: config.varDir,
    logger,
    markerPath: path.join(config.varDir, 'migration.json'),
  });
  if (!skipAutoReconcile && !readOnly) {
    try {
      const reconciled = await reconciler.run({ reason: 'startup' });
      const totals = reconciled.totals || {};
      logger.event('reconcile-startup-done', {
        imported: totals.imported || 0,
        skipped: totals.skipped || 0,
        invalid: totals.invalid || 0,
        createdCalendars: totals.createdCalendars || 0,
        failed: totals.failed || 0,
      });
      if (totals.imported || totals.createdCalendars || totals.invalid) {
        console.log(
          `[caldav] CalDAV 启动自检：补写 ${totals.imported || 0} 个对象、`
          + `补建 ${totals.createdCalendars || 0} 个日历、跳过 ${totals.skipped || 0}、无效 ${totals.invalid || 0}。`,
        );
      }
    } catch (err) {
      logger.event('reconcile-startup-failed', { message: String((err && err.message) || err) });
      console.error(`[caldav] CalDAV 启动自检失败（不阻断启动）：${(err && err.message) || err}`);
    }
  }

  const limiter = createRateLimiter();
  const audit = createAuditLog({ file: config.auditFile });
  // 0.2.13 安全设置（独立 security.json；缺省全关 = 与 0.2.12 行为一致）。
  const security = createSecurityService({
    file: config.securityFile,
    config,
    accounts,
    audit,
    logger,
  });
  // 已勾选启用 HTTPS 但证书缺失（例如换机/迁移后）：启动时自动生成自签证书，
  // 否则 HTTPS 端口起不来、用户又进不去设置页改回来。
  if (!readOnly && security.getSettings().https.enabled && !security.getSettings().certificate.source) {
    try {
      await security.generateSelfSigned({ actor: 'system', now: new Date() });
      logger.event('security-self-signed-generated', { reason: 'https-enabled-without-certificate' });
    } catch (err) {
      logger.event('security-self-signed-failed', { message: String((err && err.message) || err) });
    }
  }
  // 0.2.37（S1/S2）：可信反代解析器。默认关闭 = 完全旧行为；关闭时 resolve()
  // 返回的就是 socket 地址与 socket 协议，调用方无需分支。
  const proxy = createProxyResolver({ getSettings: () => security.getSettings() });
  // 0.6.1（M5 §S1）：会话记录跟随安全设置里的绝对有效期裁剪。
  const sessionStore = createSessionStore({
    store,
    logger,
    ttlMs: () => security.sessionLifetimes().absoluteMs,
  });
  // AI 凭据 / 卡片令牌在下面才创建；auth 需要它们汇总「接入」，所以先给同一对象，
  // 创建后补引用（`auth/index.mjs` 每次按引用读，不复制值）。
  const authStores = {};
  const auth = createAuthService({ config, accounts, session, limiter, audit, logger, security, proxy, sessionStore, stores: authStores });
  const securityApi = createSecurityApi({ accounts, auth, security, audit, logger, proxy });

  // 0.9.6 S2-c：恢复期写锁。一份实例同时交给 DAV、REST 与备份服务，
  // 恢复进行中同一用户的写入回 503，读操作照旧。
  const restoreLock = createRestoreLock({ logger });
  const davHandler = createDavHandler({ store, config, logger, auth, restoreLock });
  // 0.7.0：标签注册表（通用 KV 键 cal:default:tags）；REST、MCP 共用同一实现。
  const tagStore = createTagStore({ store, logger });
  // 0.7.1（K）：KV 保存事件/任务时把标签名写进 CATEGORIES、emoji 写进标题，需要注册表。
  const kvApi = createKvApi({ store, tags: tagStore, attachments: attachmentStore, folderGrants });
  const tagsApi = createTagsApi({ tags: tagStore });
  // 0.8.0：年度总结聚合（只读）。网页版与 MCP 共用 lib/annual-review.mjs 一份统计。
  const annualApi = createAnnualApi({ store, tags: tagStore, auth });
  // 0.8.46：在线 ICS 订阅。60s 定时器按日历的 syncIntervalMin 到点同步；
  // 停服时 clearInterval（不阻塞退出）。0.9.5 从热修线合入。
  const subscriptionScheduler = createSubscriptionScheduler({
    store,
    accounts,
    logger,
  });
  const calendarsApi = createCalendarsApi({
    store,
    logger,
    config,
    version: config.version,
    subscriptions: { sync: syncSubscription, test: testSubscriptionUrl },
    // aiStore 定义在下方：回调只在请求时调用，不会碰到 TDZ。
    // 0.8.46：新建订阅后，既有 AI 凭据对该日历默认只读（第⑤批接上）。
    onSubscriptionCreated: (userId, calendarId) => aiStore.grantSubscriptionRead(userId, calendarId),
    // 1.0.0 P1：共享日历列表要带发起人显示名；接受方按 role 只读/读写。
    accounts,
  });
  // 1.0.0 P1：日历共享（邀请 / 接受 / 拒绝 / 权限）。数据仍放发起人目录。
  const sharesApi = createSharesApi({ store, accounts, logger });
  // 0.9.0：附件四接口（会话专用；AI 凭据 403）。限额与类型判定在 lib/attachments.mjs。
  // 0.9.30 R51：库模式限额必须读实例设置（与 mcp 的 attachmentLimits 同一对象），
  // 否则 `limits` 为 null，库上传会退回 20 MB / 40 MB 默认值。
  const attachmentsApi = createAttachmentsApi({ store, logger, attachmentStore, limits: attachmentSettings, attachmentSettings, folderGrants, accounts });
  const instanceApi = createInstanceApi({ settings: attachmentSettings, auth, logger });
  // 0.9.1（B 项）：NAS 文件夹只读浏览（列目录、只读测试、流式预览，支持 Range）。
  // 0.9.30 A：必须传 attachmentSettings，否则 libraryRoot() 恒为空，
  // 库根会重新出现在「选择 NAS 文件夹 / 绑定文件夹 / 添加 NAS 文件」里（m930 4a-6b 全崩即此因）。
  const foldersApi = createFoldersApi({ store, logger, folderGrants, accounts, attachmentSettings });
  const adminApi = createAdminApi({ accounts, store, auth, audit, logger });
  const dataApi = createDataApi({ store, logger });
  // 0.3.0 P1：AI 数据层 + 用户侧 REST。凭据单独一张表（ai-credentials），
  // 与 CalDAV 专用密码表完全分离；令牌只在创建时返回明文。
  // 0.7.11（M6 §2.3）：标签提案受理需要标签注册表；未装配时标签提案报 tag_unavailable。
  const aiStore = createAiStore({ store, accounts, varDir: config.varDir, logger, tags: tagStore });
  const aiTrash = createAiTrash({
    store, logger, attachments: attachmentStore, nasAttachments: nasAttachmentStore,
    nasSettings: attachmentSettings,
  });
  // 0.5.8（M5 §2）：审批回执三层共用一张进程内表——审批页与 App 内决策写（L1 推送源）、
  // MCP 侧推送/等待/搭车读。只在内存，保留 24 小时，不落盘、不含令牌。
  // 0.8.43（任务书 §八）：提前到 aiApi 之前创建，App 内单条 / 批量决策也能发回执；
  // 只建一次，审批页与 MCP 侧共用同一个实例。
  // 0.8.43（用户定·可靠送达）：再镜像到 `var/approval-receipts.json`——重启后未交付的回执
  // 还在，靠任何一次成功返回 JSON 的工具回包带出，不依赖客户端一定开 SSE。
  const approvalReceipts = createApprovalReceipts({
    logger,
    file: path.join(config.varDir, 'approval-receipts.json'),
  });
  const aiApi = createAiApi({ aiStore, auth, logger, audit, trash: aiTrash, approvalReceipts });
  // 0.9.2：按用户的备份与恢复（设置、日程、附件；管理员也没有备份别人的入口）。
  const backupService = createBackupService({
    store,
    attachmentSettings,
    accounts,
    logger,
    version: config.version,
    restoreLock,
  });

  // 0.9.30 A 方案一：NAS 库旧布局 `<根>/<日历id>/<事件目录>/` 在启动时整体搬到首个管理员名下，
  // 目录名用不可改的 userId、显示名只写 meta；失败只记日志、不阻塞启动（下次启动再试）。
  // 迁移目标与 m930 的断言一致：库内 `/attachments/migrate` 也走同一条路径。
  const migrateLegacyNasLayout = async () => {
    try {
      const cfg = attachmentSettings.read();
      if (!cfg || cfg.attachmentStorage !== 'library' || !cfg.attachmentRoot) return;
      const admins = (await accounts.all())
        .filter((account) => account && account.role === 'admin' && !account.disabled)
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      if (!admins.length) return;
      const first = admins[0];
      const moved = await nasAttachmentStore.migrateLegacyLayout({
        root: cfg.attachmentRoot,
        userId: first.id,
        userName: first.displayName || first.username || '',
      });
      if (moved.moved) {
        logger.event('attachment-legacy-layout-migrated', { ...moved, userId: first.id });
      }
    } catch (err) {
      logger.event('attachment-legacy-layout-migrate-failed', { message: err && err.message });
    }
  };
  await migrateLegacyNasLayout();
  const backupApi = createBackupApi({ auth, store, service: backupService, logger });
  // 0.3.0 P2：AI 侧 Bearer REST（/api/ai/v1/*）。`health()` 同步返回迁移状态，
  // 供它判断「AI 集合 failed → 整个前缀 404」。
  const healthState = () => {
    const state = migration.state();
    const ai = state.ai && typeof state.ai === 'object' ? state.ai : null;
    return {
      migration: {
        status: state.status,
        at: state.at || null,
        lastError: state.lastError || null,
      },
      // 0.3.0：AI 数据集合就绪状态（failed 时日历/任务照常，只是 AI 不可用）。
      ai: {
        status: ai && ai.status ? ai.status : 'unknown',
        at: (ai && ai.at) || null,
        error: (ai && ai.error) || null,
      },
      // 0.1.9 诊断：本次实际监听端口 / config.json 端口 / 安装入口模板。
      // 覆盖升级时入口模板可能仍是未展开的 `${wizard_port}` 或为空，
      // 与 listening port 对照即可判断「卡片地址无端口」是否由此引起。
      port: config.port,
      configPort: config.configPort,
      entryPortTemplate: config.entryPortTemplate,
    };
  };
  // 0.4.26（S13–S15）：审批页只读用户的主题色与明暗两个字段，用来给服务端
  // 渲染的 HTML 注入同一套 accent 变量与 data-theme。读失败/无设置一律回落
  // 默认色 + 跟随系统，不阻塞页面（S15）。
  // 0.8.0：年度总结卡片也用它取「重点色」，MCP 与网页共用同一份设置。
  const readAccent = async (userId) => {
    try {
      const settings = await runWithContext({ userId }, () => store.readUserData('settings'));
      const accentColor = settings && typeof settings.accentColor === 'string' ? settings.accentColor : DEFAULT_ACCENT;
      const theme = settings && (settings.theme === 'dark' || settings.theme === 'light') ? settings.theme : 'system';
      // 0.8.28（①）：年度总结还要「一周从哪天开始」与「侧栏关掉了哪些日历」——
      // 与网页 `api/annual.mjs:readSettings` 读**同一份 settings**。不补这两个字段时
      // `ai-service.annualReview` 读到的 `weekStartsOn` 恒 undefined → 卡片恒按周日开头。
      const weekStartsOn = settings && settings.weekStartsOn === 1 ? 1 : 0;
      const visibleCalendarIds = settings && Array.isArray(settings.visibleCalendarIds)
        ? settings.visibleCalendarIds.filter((id) => typeof id === 'string' && id !== '')
        : [];
      return { accentColor, theme, weekStartsOn, visibleCalendarIds };
    } catch (err) {
      logger.warn('审批页读取主题设置失败，回落默认主题', { error: String(err && err.message ? err.message : err) });
      return { accentColor: DEFAULT_ACCENT, theme: 'system', weekStartsOn: 0, visibleCalendarIds: [] };
    }
  };
  // 0.3.0 P3：AI 服务层与限流桶由 REST 与 MCP **共用**——「同一凭据的 REST + MCP
  // 合起来算 60/60s」，且授权/掩码/窗界只有 `lib/ai-service.mjs` 一处实现。
  const aiService = createAiService({ aiStore, health: healthState, trash: aiTrash, tags: tagStore, readAccent });
  const aiRateLimiter = createAiRateLimiter();
  const aiRest = createAiRest({ aiStore, aiService, audit, logger, health: healthState, limiter: aiRateLimiter });
  // 0.6.2（M5 §F）：桌面卡片只读摘要认会话 Cookie（跟着 App 的登录态走），不再单独发令牌；
  // widget-store 只保留按用户读日历数据的能力。
  const widgetStore = createWidgetStore({ store, logger });
  // 0.8.29（M5 §F）：卡片要画分类，摘要里追加四个只读标签字段。标签注册表按用户隔离，
  // 所以把 tagStore 与 aiStore（提供用户上下文）一起交给 widget-rest，由它每请求读一次。
  const widgetRest = createWidgetRest({
    widgetStore,
    auth,
    audit,
    logger,
    version: config.version,
    tagStore,
    aiStore,
  });
  // 0.6.1：把接入来源交给 auth（「我的安全」→ 登录设备与接入）。0.6.2 起只剩 MCP 一类。
  authStores.aiStore = aiStore;
  // 0.4.22（M4 §S2–S3）：无弹窗客户端的一次性审批链接；MCP 生成、审批页消费，同一个内存表。
  // 0.4.25（S4）：审批链接落盘到账号数据目录，重启后未过期链接仍可用（只存哈希）。
  const approvalLinks = createApprovalLinks({
    file: path.join(config.varDir, '.data', 'ai-approval-links.json'),
  });
  // 审批回执实例已在 aiApi 之前创建（0.8.43，任务书 §八），审批页与 MCP 侧共用同一个。
  const approvalPage = createApprovalPage({
    aiStore,
    aiService,
    approvalLinks,
    audit,
    logger,
    // 页面按来源 IP 限速 60 次/分钟（规则 ⑥）；与凭据限流分开，避免互相挤占。
    rateLimiter: createAiRateLimiter(),
    readAccent,
    approvalReceipts,
    // 1.0.19 阶段 6：共享邀请/交接/主动共享审批链接复用共享接口的执行逻辑。
    shares: sharesApi,
  });
  // 0.8.30（任务书 §三）：年度总结图片链接表——只在内存、30 分钟、最多 50 条，
  // 进程重启即失效（图里有日程明细，不落盘）。
  const annualImages = createAnnualImages();
  const annualImagePage = createAnnualImagePage({
    annualImages,
    logger,
    // 页面与字节同桶 60 次/分/IP，与凭据限流分开。
    rateLimiter: createAiRateLimiter(),
  });
  // 0.9.1（任务书 §三·五 C）：MCP 附件分享链接——同样只存内存、30 分钟、同一令牌最多取 50 次。
  const attachmentLinks = createAttachmentLinks();
  const attachmentSharePage = createAttachmentSharePage({
    links: attachmentLinks,
    logger,
    rateLimiter: createAiRateLimiter(),
  });
  // 0.9.1（任务书 §三·五 C.3）：上传链接令牌表（只存哈希、只放内存）+ 页面 + 落盘接口。
  const uploadLinks = createUploadLinks();
  const uploadLinkPage = createUploadLinkPage({
    uploadLinks,
    aiStore,
    store,
    attachmentStore,
    logger,
  });
  const uploadLinksApi = createUploadLinksApi({
    uploadLinks,
    aiStore,
    attachmentStore,
    store,
    logger,
    attachmentSettings,
  });
  const mcpApi = createMcp({
    tags: tagStore,
    aiStore,
    aiService,
    audit,
    logger,
    health: healthState,
    version: VERSION,
    limiter: aiRateLimiter,
    approvalLinks,
    approvalReceipts,
    annualImages,
    attachments: attachmentStore,
    attachmentLinks,
    uploadLinks,
    store,
    attachmentLimits: attachmentSettings,
    restoreLock,
    // 0.9.29 R40：「MCP 与所属账号同权限」——MCP 靠这两张表还原角色与文件夹授予集。
    accounts,
    // 1.0.19 阶段 6：待处理列表与共享邀请/交接工具复用共享接口。
    shares: sharesApi,
    folderGrants,
  });
  const apiHandler = createApiHandler({
    version: config.version,
    auth,
    restoreLock,
    kv: kvApi,
    admin: adminApi,
    data: dataApi,
    calendars: calendarsApi,
  shares: sharesApi,
    attachments: attachmentsApi,
    instance: instanceApi,
    backup: backupApi,
    uploadLinks: uploadLinksApi,
    folders: foldersApi,
    tags: tagsApi,
    annual: annualApi,
    ai: aiApi,
    aiRest,
    widgetRest,
    audit,
    securityApi,
    // 0.2.14（P0-2）：/api/version 带上 HTTPS 运行态（公开、只含布尔/端口/原因代码，
    // 不含证书细节），供前端任何页面显示「HTTPS 未监听，已临时走 HTTP」横幅。
    httpsStatus: () => {
      const failure = security.httpsFailure();
      return {
        enabled: security.httpsActive(),
        serving: security.httpsServing(),
        port: config.httpsPort,
        reason: failure ? String(failure.reason || 'listen-failed') : '',
      };
    },
    // 0.2.9：设置 → CalDAV 账户页的同步自检状态（只读，按用户）。
    reconcileStatus: (userId) => reconciler.status(userId),
    // 0.2.10（阻断）：设置页「导出诊断包」——只含结构信息，供用户回传定位数据层。
    reconcileDiagnostics: () => reconciler.diagnostics({ version: config.version }),
    // 0.2.10（1-17）：自检行「修复为可读写」按钮——只改自己的默认日历 davAccess。
    reconcileFixDavAccess: (userId) => reconciler.normalizeDefaultDavAccess(userId, { source: 'api' }),
    health: healthState,
  });
  const staticHandler = config.webDir
    ? createStaticHandler({
      webDir: config.webDir,
      frameAncestors: config.frameAncestors,
      logger,
      version: config.version,
      // 网关入口下页面位于 /app/FnCal/，theme-prepaint.js 必须带同名前缀。
      basePath: config.gatewaySockets.length ? config.gatewayPrefix : '',
    })
    : null;
  const startedAt = Date.now();

  // One request-scoped context per DAV request; the handler fills in the
  // authenticated account after Basic/session authentication.
  const davContext = (req, res) => runWithContext(
    { userId: config.auth ? null : 'anonymous' },
    () => davHandler(req, res),
  );

  /**
   * 0.4.25（S3）：审批链接的绝对地址。反向代理会加 X-Forwarded-Proto /
   * X-Forwarded-Host；存在且合法时优先，否则回退到本地解析结果。proto 非法
   * （如 ftp）时整组转发头都不可信，直接回退，避免拼出怪链接。
   */
  function requestOrigin(req, source) {
    const first = (name) => {
      const raw = req.headers ? req.headers[name] : undefined;
      const value = Array.isArray(raw) ? raw[0] : raw;
      return typeof value === 'string' ? value.split(',')[0].trim() : '';
    };
    const fallback = `${source.proto || 'http'}://${String(req.headers.host || '').trim() || 'localhost'}`;
    const protoRaw = first('x-forwarded-proto').toLowerCase();
    if (protoRaw && protoRaw !== 'http' && protoRaw !== 'https') return fallback;
    const host = first('x-forwarded-host').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const proto = protoRaw || (host ? (source.proto || 'http') : '');
    if (host) return `${proto}://${host}`;
    if (protoRaw) return `${protoRaw}://${String(req.headers.host || '').trim() || 'localhost'}`;
    return fallback;
  }
  /**
   * 单请求处理。TCP listener 走完整路由（DAV + API + 静态）；统一网关的 Unix
   * socket listener 只处理 API 与静态（DAV 客户端用 Basic，不能走 NAS 会话网关），
   * 并在路由前剥掉 `/app/FnCal` 前缀（兼容网关保留前缀转发的实现）。
   */
  function handleRequest(req, res, { gateway = false } = {}) {
    const rawUrl = req.url || '/';
    const queryIndex = rawUrl.indexOf('?');
    const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    const query = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);
    let pathname = rawPath || '/';

    if (gateway) {
      // 只由 unix-socket listener 设置，仅用于记录来源（网关已做 NAS 登录校验）。\r
      // 绝不从 Header/客户端输入读取该标记。Cookie 仍用 Path=/。
      req.appGateway = true;
      const prefix = config.gatewayPrefix;
      if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
        pathname = pathname.slice(prefix.length) || '/';
        if (!pathname.startsWith('/')) pathname = `/${pathname}`;
        req.url = pathname + query;
      }
    }

    // 0.2.37（S1）：来源地址/协议按请求解析一次并缓存在 req 上，
    // 路由、认证、审计、访问日志看到的是同一个结果。
    const source = proxy.resolve(req);

    // 0.2.32（L3）：客户端中途断开时 req/res 上的流错误必须有人接住。没有监听器的
    // 'error' 事件会升级成 process 级异常——真机上就表现为「服务突然关闭」。
    req.on('error', (err) => {
      logger.event('request-aborted', {
        method: req.method, path: pathname, code: (err && err.code) || null,
      });
    });
    res.on('error', (err) => {
      logger.event('response-aborted', {
        method: req.method, path: pathname, code: (err && err.code) || null,
      });
    });

    /** 同步抛出与 Promise 拒绝都不许落到进程级（0.2.32 L3）。 */
    const failRequest = (err, label) => {
      logger.event('request-error', {
        label,
        method: req.method,
        path: pathname,
        message: (err && err.message) || String(err),
        stack: String((err && err.stack) || '').slice(0, 2000),
      });
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': 16 });
          res.end('internal error\n');
        } else {
          res.end();
        }
      } catch {
        /* socket 已消失：记过日志就够了 */
      }
    };
    const guarded = (fn, label) => {
      try {
        const result = fn();
        if (result && typeof result.then === 'function') result.catch((err) => failRequest(err, label));
        return result;
      } catch (err) {
        failRequest(err, label);
        return undefined;
      }
    };

    if (!gateway && security) {
      const remoteAddress = source.ip || '';
      // 来源白名单（默认关）：不匹配直接 403 中文，并记审计；网关 socket 不走这里。
      if (security.ipAllowed(remoteAddress) === false) {
        audit.ipBlocked({ remoteAddress, path: pathname, method: req.method });
        const body = Buffer.from('当前来源地址不在允许范围内（来源白名单）\n', 'utf8');
        res.writeHead(403, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      const httpsSettings = security.getSettings().https;
      // 0.2.37（S2）：外部协议以可信解析结果为准 —— 反代终止 TLS 时 socket 是
      // 明文 HTTP，但外部访问是 HTTPS；不可信来源伪造 X-Forwarded-Proto 无效。
      const isSecure = source.proto === 'https';
      // 0.2.14（P0-2/P1-2）：以「监听器真的在 listening」为准，而不是只看配置。
      // 监听失败时这里一律为 false，HTTP 端口继续提供完整服务，不会把人 301 到空端口。
      const httpsServing = security.httpsServing();
      // 0.2.37（S2）：TLS 由前面的反代终止时，本进程没有 TLS 监听器，
      // 但「外部是 HTTPS」这一事实仍要驱动 Cookie/HSTS/跳转，所以合并判断。
      const behindProxy = httpsSettings.behindProxy === true;
      const httpsMode = httpsServing || behindProxy;
      if (httpsMode && !isSecure) {
        // 0.3.0 P3：`/mcp` 不是 DAV 请求 —— 绝不能把「请把 CalDAV 客户端地址改为 https://…」
        // 这句 DAV 指引回给 MCP 客户端。对外仍回 404（与「不存在」逐字节一致），
        // 只在日志里说明「实例要求 HTTPS，MCP 请求来自 HTTP」。
        if (pathname === '/mcp' || pathname === '/mcp/') {
          logger.event('mcp-http-blocked', {
            reason: 'https-required',
            path: pathname,
            method: req.method,
            httpsPort: httpsSettings.httpsPort,
            remoteAddress: remoteAddress || null,
          });
          const body = Buffer.from(NOT_FOUND_JSON, 'utf8');
          res.writeHead(404, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': body.length,
            'Cache-Control': 'no-store',
          });
          res.end(body);
          return;
        }
        // CalDAV 客户端（非 /api/ 的非 GET，或 DAV 路径）在 HTTP 端口上返回 403 中文
        // 指引，而不是 301：301 会让客户端重发凭据或直接断流。
        const isDavRequest = !pathname.startsWith('/api/')
          && (req.method !== 'GET' && req.method !== 'HEAD' ? true : isDavPath(pathname, config.davPrefix));
        if (isDavRequest) {
          if (httpsSettings.davAllowHttp !== true) {
            const hostHeader = String(req.headers.host || '').trim();
            const host = hostHeader ? hostHeader.replace(/:\d+$/, '') : 'localhost';
            // 反代模式下外部 HTTPS 端口由反代决定（通常 443），不要把内部 TLS 端口
            // 写进给用户的指引里，否则客户端会去连一个从外部根本不通的端口。
            const portPart = behindProxy ? '' : (Number(httpsSettings.httpsPort) === 443 ? '' : `:${httpsSettings.httpsPort}`);
            const body = Buffer.from(`请把 CalDAV 客户端地址改为 https://${host}${portPart}/（HTTP 端口不再接受 CalDAV 请求）\n`, 'utf8');
            logger.event('dav-http-blocked', {
              path: pathname,
              method: req.method,
              httpsPort: httpsSettings.httpsPort,
              remoteAddress: remoteAddress || null,
            });
            res.writeHead(403, {
              'Content-Type': 'text/plain; charset=utf-8',
              'Content-Length': body.length,
              'Cache-Control': 'no-store',
              'X-FnCal-Https-Port': String(httpsSettings.httpsPort || ''),
            });
            res.end(body);
            return;
          }
          // 允许 HTTP 直连：DAV 请求既不 403 也不 301，直接交给 DAV 处理器。
        } else if (httpsSettings.redirectHttp && !httpsSettings.allowHttp) {
          // 浏览器路径：启用 HTTPS + 自动跳转 → 301，保留路径与查询串。
          const hostHeader = String(req.headers.host || '').trim();
          const host = hostHeader ? hostHeader.replace(/:\d+$/, '') : 'localhost';
          const portPart = behindProxy ? '' : (Number(httpsSettings.httpsPort) === 443 ? '' : `:${httpsSettings.httpsPort}`);
          res.writeHead(301, {
            Location: `https://${host}${portPart}${rawUrl}`,
            'Cache-Control': 'no-store',
            'Content-Length': 0,
          });
          res.end();
          return;
        }
      }
      // HSTS 只在真正的 HTTPS 响应上发送（HTTP 响应上的 HSTS 会被浏览器忽略，纯误导）。
      // 0.2.37：反代终止 TLS 时，外部看到的确就是 HTTPS，所以同样要发。
      if (httpsMode && isSecure && httpsSettings.hsts) {
        res.setHeader('Strict-Transport-Security', `max-age=${Number(httpsSettings.hstsMaxAge) || 0}`);
      }
    }

    // 0.2.37（S5）：低风险安全响应头。CSP 暂不在这里下发（需要浏览器回归整套
    // 前端才能确认不打断内联样式/主题脚本），先由静态处理器按页给 frame-ancestors。
    // 框住策略只走 CSP frame-ancestors（可用 CALDAV_FRAME_ANCESTORS 放开给嵌入方），
    // 因此这里**不加 X-Frame-Options**：加了反而会压掉允许的外部嵌入（m37-static 有断言）。
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');

    // 0.3.0 P3：MCP 端点（`POST /mcp`）**必须**挂在 `/api/` 分支与 DAV 分支之前：
    // 否则 `POST /mcp` 会落进「非 GET → DAV」，先被 Basic 认证拦、再被 httpsMode 判成
    // DAV 请求。放在这里也顺带覆盖 gateway listener（它原本「非 GET 一律 404」）。
    if (pathname === '/mcp' || pathname === '/mcp/') {
      const start = Date.now();
      res.on('finish', () => {
        logger.access({
          method: req.method,
          path: pathname,
          status: res.statusCode,
          ms: Date.now() - start,
          ua: req.headers['user-agent'] ?? null,
          remoteAddress: source.ip || null,
          gateway: gateway || undefined,
        });
      });
      return guarded(
        () => runWithContext({ userId: null }, () => mcpApi.handle(req, res, {
          remoteAddress: source.ip || null,
          // 0.4.22（M4 §S2）：审批链接要绝对地址；协议取可信解析结果，Host 取请求头。
          origin: requestOrigin(req, source),
        })),
        'mcp',
      );
    }

    // 0.4.22（M4 §S3）：一次性审批网页 `/a/<token>`。必须早于 `/api/` 与 DAV 分支，
    // 否则 POST 会被判成 CalDAV 请求走 Basic 认证；页面本身不登录、不带 API。
    if (pathname.startsWith(APPROVAL_PAGE_PREFIX)) {
      const start = Date.now();
      res.on('finish', () => {
        logger.access({
          method: req.method,
          path: '/a/[token]',
          status: res.statusCode,
          ms: Date.now() - start,
          ua: req.headers['user-agent'] ?? null,
          remoteAddress: source.ip || null,
          gateway: gateway || undefined,
        });
      });
      return guarded(
        () => runWithContext({ userId: null }, () => approvalPage.handle(req, res, {
          pathname,
          remoteAddress: source.ip || null,
        })),
        'approval-page',
      );
    }

    // 0.9.1（任务书 §三·五 C.3）：附件上传链接页 `/u/a/<token>`（只凭令牌 + PIN，不登录）。
    if (pathname.startsWith(UPLOAD_LINK_PREFIX)) {
      const start = Date.now();
      res.on('finish', () => {
        logger.access({
          method: req.method,
          path: '/u/a/[token]',
          status: res.statusCode,
          ms: Date.now() - start,
          ua: req.headers['user-agent'] ?? null,
          remoteAddress: source.ip || null,
          gateway: gateway || undefined,
        });
      });
      return guarded(
        () => runWithContext({ userId: null }, () => uploadLinkPage.handle(req, res, { pathname })),
        'upload-link-page',
      );
    }

    // 0.9.1（任务书 §三·五 C）：MCP 附件分享 `/i/a/<token>`、`/raw`、`.png`。
    // 必须早于下面的年度总结 `/i/`，否则令牌会被 `/i/` 抢走。
    if (pathname.startsWith(ATTACHMENT_SHARE_PREFIX)) {
      const start = Date.now();
      res.on('finish', () => {
        logger.access({
          method: req.method,
          path: '/i/a/[token]',
          status: res.statusCode,
          ms: Date.now() - start,
          ua: req.headers['user-agent'] ?? null,
          remoteAddress: source.ip || null,
          gateway: gateway || undefined,
        });
      });
      return guarded(
        () => runWithContext({ userId: null }, () => attachmentSharePage.handle(req, res, {
          pathname,
          remoteAddress: source.ip || null,
        })),
        'attachment-share-page',
      );
    }

    // 0.8.30（任务书 §二）：年度总结图片链接 `/i/<token>`（展示页）与 `.png` / `.svg`（原始字节）。
    // 与审批页同级，必须早于 `/api/` 与 DAV 的 403 判定：页面不登录、不带 API。
    if (pathname.startsWith(ANNUAL_IMAGE_PREFIX)) {
      const start = Date.now();
      res.on('finish', () => {
        logger.access({
          method: req.method,
          path: '/i/[token]',
          status: res.statusCode,
          ms: Date.now() - start,
          ua: req.headers['user-agent'] ?? null,
          remoteAddress: source.ip || null,
          gateway: gateway || undefined,
        });
      });
      return guarded(
        () => runWithContext({ userId: null }, () => annualImagePage.handle(req, res, {
          pathname,
          remoteAddress: source.ip || null,
        })),
        'annual-image-page',
      );
    }

    if (pathname.startsWith('/api/')) {
      const start = Date.now();
      res.on('finish', () => {
        logger.access({
          method: req.method,
          path: pathname,
          status: res.statusCode,
          ms: Date.now() - start,
          ua: req.headers['user-agent'] ?? null,
          remoteAddress: source.ip || null,
          gateway: gateway || undefined,
        });
      });
      return guarded(() => runWithContext({ userId: null }, () => apiHandler(req, res)), 'api');
    }

    if (gateway) {
      // 网关 listener 不接 DAV：非只读请求直接 404。
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const body = Buffer.from('not found\n', 'utf8');
        res.writeHead(404, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
    } else {
      const isRead = req.method === 'GET' || req.method === 'HEAD';
      // Everything that is not a plain page read stays with the DAV handler
      // (OPTIONS/PROPFIND/REPORT/PUT…), so protocol clients keep working even
      // when the SPA is mounted at `/`.
      if (!isRead || isDavPath(pathname, config.davPrefix)) {
        return guarded(() => davContext(req, res), 'dav');
      }
    }

    if (staticHandler) {
      const start = Date.now();
      res.on('finish', () => {
        logger.access({
          method: req.method,
          path: pathname,
          status: res.statusCode,
          ms: Date.now() - start,
          ua: req.headers['user-agent'] ?? null,
          remoteAddress: source.ip || null,
          static: true,
          gateway: gateway || undefined,
        });
      });
      return staticHandler.handle(req, res, pathname).catch((err) => {
        logger.event('static-error', { path: pathname, message: err?.message });
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('internal error\n');
        }
      });
    }

    if (gateway) {
      const body = Buffer.from('not found\n', 'utf8');
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }
    return guarded(() => davContext(req, res), 'dav');
  }

  // 0.2.32（L3）：路由层自己抛错也不许打死进程（静态处理之前的路径解析、鉴权等）。
  const safeHandle = (req, res, options) => {
    try {
      handleRequest(req, res, options);
    } catch (err) {
      logger.event('request-error', {
        label: 'router',
        method: req.method,
        path: req.url,
        message: (err && err.message) || String(err),
        stack: String((err && err.stack) || '').slice(0, 2000),
      });
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': 16 });
          res.end('internal error\n');
        } else {
          res.end();
        }
      } catch {
        /* socket 已消失 */
      }
    }
  };

  const server = attachSocketGuards(http.createServer((req, res) => safeHandle(req, res, { gateway: false })), logger, 'http');
  // 每个 socket 路径一个 listener；网关请求共享同一个 app/store。
  const gatewayServers = config.gatewaySockets.map((socketPath) => ({
    socketPath,
    server: attachSocketGuards(http.createServer((req, res) => safeHandle(req, res, { gateway: true })), logger, 'gateway'),
  }));

  return {
    config,
    store,
    accounts,
    auth,
    security,
    logger,
    server,
    handleRequest,
    gatewayServers,
    startedAt,
    admin,
    migration,
    reconciler,
    // 0.9.5（S1 基线红）：`main()` 的 listen 回调要调 `backupService.startScheduler()`，
    // 0.9.2 加备份服务时漏了这一步导出，启动即在 listen 回调抛 ReferenceError。
    backupService,
    // 0.9.5（合并 0.8.57）：订阅调度器与 backupService 同型——必须由 createApp 导出，
    // main() 才能在 listen / shutdown 上挂 start / stop。
    subscriptionScheduler,
    // 0.9.6 §一：附件内容寻址去重（blob 正本 + 每个附件一条链接）。
    // 测试与后续批次（配额 m82 / 孤儿 m83）要直接调 migrateBlobs / blobUsage。
    attachmentStore,
    nasAttachmentStore,
    blobMigration,
    // 0.9.6 §一·3：孤儿清理（启动一次 + 每日定时）。测试与 --diagnose 可手动 run。
    attachmentOrphans: {
      run: runAttachmentOrphanSweep,
      startup: orphanSweepStartup,
      timer: orphanSweepTimer,
    },
    // 0.9.6 S2-c：恢复期写锁（只读状态供测试与诊断）。
    restoreLock,
  };
}

/**
 * 0.2.13：按当前安全设置创建 HTTPS 监听器（证书缺失/无效时返回 null）。
 * 证书或端口变更后需要重启应用生效（设置页会提示）。
 */
export function createHttpsServer({ security, handleRequest, logger = null }) {
  let credentials = null;
  try {
    credentials = security.tlsCredentials();
  } catch (err) {
    if (logger && logger.event) logger.event('https-credentials-failed', { message: String(err && err.message) });
    return null;
  }
  if (!credentials) return null;
  // 0.2.32（L3）：HTTPS 监听器与 HTTP 同口径——路由层抛错只记日志 + 500，不带走进程。
  const httpsHandler = (req, res) => {
    try {
      handleRequest(req, res, { gateway: false });
    } catch (err) {
      if (logger && logger.event) {
        logger.event('request-error', {
          label: 'https-router',
          method: req.method,
          path: req.url,
          message: (err && err.message) || String(err),
          stack: String((err && err.stack) || '').slice(0, 2000),
        });
      }
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': 16 });
          res.end('internal error\n');
        } else {
          res.end();
        }
      } catch {
        /* socket 已消失 */
      }
    }
  };
  return attachSocketGuards(https.createServer(credentials, httpsHandler), logger, 'https');
}

/**
 * 0.2.14（P0-2）：启动 HTTPS 监听并把结果写进安全服务的运行态。
 *
 * 只有 `listening` 事件到达后才把 `httpsServing` 置真；证书缺失、端口被占用等
 * 任何失败都把运行态置假（HTTP 端口继续服务、301 自动关闭）并记审计
 * `https-listen-failed`。返回值 `{ server, port, ok }`，失败时 server 可能为 null。
 */
export function startHttpsListener({ security, handleRequest, logger = null, port, host = '0.0.0.0', onFailure = null }) {
  const settings = security.getSettings().https;
  const targetPort = Number(port || settings.httpsPort);
  const fail = (reason, message, err = null) => {
    security.setHttpsListening({ listening: false, port: targetPort, reason, message });
    if (logger && logger.event) logger.event('https-listen-failed', { port: targetPort, reason, message, code: err && err.code });
    if (typeof onFailure === 'function') onFailure({ port: targetPort, reason, message, error: err });
  };

  let server = null;
  try {
    server = createHttpsServer({ security, handleRequest, logger });
  } catch (err) {
    fail('credentials', String(err && err.message), err);
    return { server: null, port: targetPort, ok: false };
  }
  if (!server) {
    fail('no-certificate', '已启用 HTTPS 但没有可用证书');
    return { server: null, port: targetPort, ok: false };
  }

  server.on('error', (err) => {
    // 运行中再次出错（例如 listener 被关掉）也退回「HTTP 继续服务」的安全状态。
    if (!server.listening) fail(err.code || 'listen-error', err.message, err);
    else if (logger && logger.event) logger.event('https-server-error', { message: err.message, code: err.code, port: targetPort });
  });
  server.once('listening', () => {
    security.setHttpsListening({ listening: true, port: targetPort });
    const certificate = security.getSettings().certificate;
    if (logger && logger.event) {
      logger.event('https-listening', {
        host,
        port: targetPort,
        certificateSource: certificate.source,
        cn: certificate.cn,
        notAfter: certificate.notAfter,
        hsts: settings.hsts,
      });
    }
  });

  try {
    server.listen(targetPort, host);
  } catch (err) {
    fail(err.code || 'listen-error', err.message, err);
    return { server: null, port: targetPort, ok: false };
  }
  return { server, port: targetPort, ok: true };
}

/**
 * Purely functional part of the shutdown fallback: arm "stdin ended/closed" and
 * call `shutdown(reason)`. Exported so it can be tested without OS pipes (the
 * confined sandbox cannot spawn a child with piped stdio).
 * @returns {() => void} cleanup
 */
export function armStdinShutdown({ stdin, shutdown, logger = null }) {
  if (!stdin || typeof stdin.on !== 'function') return () => {};
  const onEnd = () => shutdown('stdin-end');
  const onClose = () => shutdown('stdin-close');
  stdin.on('end', onEnd);
  stdin.on('close', onClose);
  if (typeof stdin.resume === 'function') stdin.resume();
  if (logger && typeof logger.event === 'function') logger.event('stdin-shutdown-armed', {});
  return () => {
    if (typeof stdin.off === 'function') {
      stdin.off('end', onEnd);
      stdin.off('close', onClose);
    }
  };
}

/** 等待 unix socket server 开始监听（0.1.6 统一网关）。 */
function listenUnixSocket(server, socketPath) {
  return new Promise((resolve, reject) => {
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    server.once('listening', onListening);
    server.once('error', onError);
    server.listen(socketPath);
  });
}

/**
 * 0.2.32（L3）：裸 TCP 层的协议错误（半截请求、客户端硬断）也要有人接。
 * `clientError` 没有监听器时 Node 会按默认行为处理，但真机上的「服务突然消失」我们
 * 需要在日志里留下痕迹，所以统一记一条 `client-error` 再安全收尾。
 */
function attachSocketGuards(server, logger, label) {
  if (!server || typeof server.on !== 'function') return server;
  server.on('clientError', (err, socket) => {
    if (logger && logger.event) {
      logger.event('client-error', {
        label,
        code: (err && err.code) || null,
        message: (err && err.message) || null,
      });
    }
    try {
      if (socket && socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else if (socket) socket.destroy();
    } catch {
      /* 连接已消失 */
    }
  });
  return server;
}

/**
 * 0.2.32（L3）：进程级兜底。**崩溃必须留下原因**，不允许像 0.2.31 那样静默消失
 * （用户 「为什么有时候就突然关闭了」，诊断包里 7 次 startup 却没有任何退出记录）。
 *
 * - `uncaughtException` / `unhandledRejection` → 写 `<var>/logs/crash.log`（一行 JSON，
 *   含堆栈、pid、运行秒数）+ app.log 的 `crash` 事件 + stderr，然后退出码 1；
 * - stdout/stderr 的 EPIPE 兜底：daemon 化后管道被关，写日志不许把进程带走。
 */
export function installCrashHandlers({ logger, crashFile, onExit = null }) {
  let handled = false;
  const onCrash = (kind) => (err) => {
    if (handled) return;
    handled = true;
    writeCrashRecord({ logger, crashFile, kind, err });
    try {
      if (typeof onExit === 'function') onExit();
    } catch {
      /* ignore */
    }
    // 给日志落盘一点时间，然后按异常退出，让 fnOS 明确看到「非 0 退出」。
    setTimeout(() => process.exit(1), 200).unref();
  };
  process.on('uncaughtException', onCrash('uncaughtException'));
  process.on('unhandledRejection', onCrash('unhandledRejection'));
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
}

/**
 * 0.2.32（L3）：崩溃记录单独导出，测试可以不触发 `process.exit`。
 * 返回写进 crash.log 的 payload（写盘失败也返回，便于断言）。
 */
export function writeCrashRecord({ logger, crashFile, kind, err }) {
  const payload = {
    ts: new Date().toISOString(),
    kind,
    message: (err && err.message) || String(err),
    stack: String((err && err.stack) || '').slice(0, 8000),
    pid: process.pid,
    uptimeSec: Math.round(process.uptime()),
  };
  try {
    if (crashFile) appendFileSync(String(crashFile), `${JSON.stringify(payload)}\n`, 'utf8');
  } catch {
    /* 崩溃路径上不能再抛 */
  }
  try {
    if (logger && logger.event) {
      logger.event('crash', { kind, message: payload.message, stack: payload.stack.slice(0, 2000) });
    }
  } catch {
    /* 日志设施本身坏了也不能二次崩 */
  }
  try {
    process.stderr.write(`[caldav] crash(${kind}): ${payload.message}\n${payload.stack}\n`);
  } catch {
    /* stderr 已关 */
  }
  return payload;
}

async function main() {
  const config = resolveConfig();
  const logger = createLogger({ file: config.logFile });
  // 0.2.32（L3）：先装崩溃兜底，再碰任何业务——之后任何未捕获异常都会留下
  // `logs/crash.log` + app.log 的 crash 事件，而不是静默退出。
  installCrashHandlers({
    logger,
    crashFile: path.join(config.varDir, 'logs', 'crash.log'),
    onExit: () => {
      releasePid(config).catch(() => {});
    },
  });
  // 0.2.9：不依赖升级脚本的强制修复/诊断入口。
  const cliDiagnose = process.argv.includes('--diagnose');
  const cliRepair = process.argv.includes('--repair');
  const { server, gatewayServers, admin, migration, reconciler, security, handleRequest, backupService, subscriptionScheduler } = await createApp(config, {
    logger,
    readOnly: cliDiagnose,
    skipAutoReconcile: cliDiagnose || cliRepair,
  });

  // `--diagnose`：只读中文报告（每账号 KV / objects / 缺失 + 孤儿键 + 遗留 .ics），不写盘。
  if (cliDiagnose) {
    const report = await reconciler.diagnose();
    for (const line of report.report) console.log(`[caldav] ${line}`);
    process.exit(report.totals.failed ? 1 : 0);
  }

  // `--repair`：强制跑一次写修复（补建日历 + 补写对象 + 默认日历 davAccess 归一 rw），
  // 不依赖迁移标记/升级回调。
  if (cliRepair) {
    const segment = await reconciler.run({ reason: 'cli-repair', normalizeDavAccess: true });
    const totals = segment.totals || {};
    console.log(`[caldav] CalDAV 对账修复：用户 ${Object.keys(segment.users).length} 个`);
    for (const [userId, item] of Object.entries(segment.users)) {
      if (item.error) {
        console.log(`[caldav]   user=${item.username || userId} 失败：${item.error}`);
        continue;
      }
      console.log(
        `[caldav]   user=${item.username || userId} kv=事件 ${item.kvEvents} 任务 ${item.kvTasks} `
        + `objects=${item.objectsBefore}->${item.objectsAfter} 补写=事件 ${item.importedEvents} 任务 ${item.importedTasks} `
        + `跳过=${item.skipped} 无效=${item.invalid} 新建日历=${(item.createdCalendars || []).join(',') || 0}`,
      );
      for (const fix of item.davAccessFixed || []) {
        console.log(`[caldav]     davAccess 归一：${fix.calendarId} ${fix.from} -> ${fix.to}`);
      }
    }
    console.log(
      `[caldav] 合计：补写=${totals.imported || 0} 跳过=${totals.skipped || 0} `
      + `无效=${totals.invalid || 0} 新建日历=${totals.createdCalendars || 0} 失败=${totals.failed || 0} `
      + `davAccess 归一=${(segment.davAccessFixed || []).length}`,
    );
    process.exit(totals.failed ? 1 : 0);
  }

  // 0.2.8：`--migrate` = 只做升级数据迁移/对账然后退出（供 cmd/upgrade_callback 调用）。
  // 不监听端口、不写 pid；成功（done/disabled）退出 0，失败（failed/rolled_back）退出 1。
  if (process.argv.includes('--migrate')) {
    const st = migration.state();
    const ai = st.ai && typeof st.ai === 'object' ? st.ai : null;
    const aiFailed = Boolean(ai && ai.status === 'failed');
    // 0.3.0：AI 集合初始化失败不阻塞启动，但升级回调要能看见「没完全就绪」→ 非 0。
    const ok = (st.status === 'done' || st.status === 'disabled') && !aiFailed;
    let counts = {};
    try {
      counts = st.counts && typeof st.counts === 'object' ? st.counts : {};
    } catch {
      counts = {};
    }
    const summary = Object.entries(counts).map(([userId, item]) => {
      const legacy = item && item.legacy ? item.legacy : null;
      if (!legacy) return `${userId}: ok`;
      return `${userId}: 老事件 ${legacy.legacyEvents} 老任务 ${legacy.legacyTasks}`
        + ` 补写 ${legacy.importedEvents + legacy.importedTasks} 跳过 ${legacy.skipped} 无效 ${legacy.invalid}`
        + ` objects ${legacy.objectsBefore}->${legacy.objectsAfter}`;
    });
    console.log(`[caldav] 升级迁移/对账：status=${st.status}${st.lastError ? ` error=${st.lastError}` : ''}`);
    if (ai) {
      console.log(
        `[caldav] AI 数据集合：${ai.status}`
        + (ai.users ? ` 用户 ${ai.users} 个` : '')
        + (ai.created ? ` 新建 ${ai.created}` : '')
        + (ai.repaired ? ` 修复 ${ai.repaired}` : '')
        + (ai.error ? ` error=${ai.error}` : ''),
      );
    }
    for (const line of summary) console.log(`[caldav]   ${line}`);
    // 0.2.9：启动自愈对账也在 createApp 里跑过，一并打印（这是真正修老数据的那一步）。
    const rec = reconciler.state();
    if (rec && rec.totals) {
      console.log(
        `[caldav] CalDAV 启动自愈：补写 ${rec.totals.imported || 0} 跳过 ${rec.totals.skipped || 0} `
        + `无效 ${rec.totals.invalid || 0} 新建日历 ${rec.totals.createdCalendars || 0} 失败 ${rec.totals.failed || 0}`,
      );
    }
    process.exit(ok ? 0 : 1);
  }

  await acquirePid(config, logger);

  // 0.1.6：先启动统一网关的 unix socket（桌面卡片不依赖 TCP 端口）。任一
  // socket 失败只告警，不阻止 TCP/直连；全部失败时卡片不可用，但服务仍可用。
  const gatewayReady = [];
  for (const gateway of gatewayServers) {
    try {
      await fs.rm(gateway.socketPath, { force: true }).catch(() => {});
      await listenUnixSocket(gateway.server, gateway.socketPath);
      try {
        await fs.chmod(gateway.socketPath, 0o666);
      } catch {
        /* 权限位尽力而为；网关若连不上需人工检查 */
      }
      gatewayReady.push(gateway);
      logger.event('gateway-listening', {
        socket: gateway.socketPath,
        prefix: config.gatewayPrefix,
      });
    } catch (err) {
      logger.event('gateway-listen-failed', {
        socket: gateway.socketPath,
        message: err.message,
        code: err.code,
      });
      console.error(
        `[caldav] 统一网关 Socket 监听失败（${gateway.socketPath}）：${err.message}；`
        + '桌面图标可能不可用，直连端口仍可访问。',
      );
    }
  }
  const gatewayActive = gatewayReady.length > 0;

  // 0.2.13：HTTPS 监听（默认关；证书/开关都在 security.json）。
  // 0.2.14（P0-2）：只有真正 listen 成功才把 HTTP→HTTPS 跳转打开；失败时 HTTP 端口
  // 继续提供完整服务、跳转自动关闭，并记审计 https-listen-failed——绝不把用户锁在门外。
  let httpsServer = null;
  if (security && security.httpsActive()) {
    const httpsSettings = security.getSettings().https;
    const started = startHttpsListener({
      security,
      handleRequest,
      logger,
      port: httpsSettings.httpsPort,
      host: config.host,
      onFailure: ({ port: failedPort, reason, message }) => {
        console.error(
          `[caldav] HTTPS 端口 ${failedPort} 无法监听（${reason || message || '未知原因'}）；`
          + `HTTP 端口 ${config.port} 继续提供服务，自动跳转已关闭。请在安全设置里检查证书或换端口。`,
        );
      },
    });
    httpsServer = started.server;
    if (!started.ok && !httpsServer) {
      // 审计与运行态已由 startHttpsListener 写入（https-listen-failed）。
      logger.event('https-skipped', { reason: 'no-certificate-or-listen-failed', port: httpsSettings.httpsPort });
    }
  }

  server.listen(config.port, config.host, () => {
    subscriptionScheduler.start();
    backupService.startScheduler();
    logger.event('listening', {
      version: VERSION,
      host: config.host,
      port: config.port,
      auth: config.auth ? 'password+basic' : 'off',
      davPrefix: config.davPrefix || '/',
      uidDomain: config.uidDomain,
      gatewayPrefix: config.gatewayPrefix,
      gatewaySockets: gatewayReady.map((gateway) => gateway.socketPath),
      migration: migration.state(),
      // 0.1.9 诊断：入口模板 vs 实际监听端口（排查卡片地址无端口）。
      configPort: config.configPort,
      entryPortTemplate: config.entryPortTemplate,
      configFile: config.configFile,
      varDir: config.varDir,
      calendarsDir: config.calendarsDir,
      logFile: config.logFile,
      auditFile: config.auditFile,
      accountsFile: config.accountsFile,
      pidFile: config.pidFile,
      pid: process.pid,
    });
    if (admin && admin.passwordFile) {
      logger.event('admin-password-written', { file: admin.passwordFile });
    }
  });

  server.on('error', (err) => {
    logger.event('server-error', { message: err.message, code: err.code, port: config.port });
    if (err.code === 'EADDRINUSE' && gatewayActive) {
      // 端口被占用但网关已就绪：卡片仍可用；CalDAV 客户端需换端口。
      logger.event('port-busy-keep-gateway', { port: config.port });
      console.error(
        `[caldav] 端口 ${config.port} 已被占用：本次只启用统一网关入口（桌面图标可用），`
        + 'CalDAV 客户端需改用其他端口（或在 SSH 下修改 config.json 的 port 后重启）。',
      );
      return;
    }
    if (err.code === 'EADDRINUSE') {
      // 与 cmd/main 的提示保持一致，直接运行时也能给出可执行指引。
      console.error(
        `[caldav] 端口 ${config.port} 已被占用：请卸载时保留数据后重装并选择其他端口，`
        + `或在 SSH 下修改 ${config.configFile} 的 port 后重启应用。`,
      );
    } else {
      console.error(`[caldav] ${err.code || 'error'}: ${err.message}`);
    }
    releasePid(config).finally(() => process.exit(1));
  });

  let closing = false;
  const closeGatewayServers = () => Promise.all(gatewayReady.map((gateway) => new Promise((resolve) => {
    gateway.server.close(() => {
      fs.rm(gateway.socketPath, { force: true }).catch(() => {}).finally(resolve);
    });
  })));
  const shutdown = async (reason) => {
    if (closing) return;
    closing = true;
    logger.event('shutdown', { reason });
    subscriptionScheduler.stop();
    if (backupService && typeof backupService.stopScheduler === 'function') backupService.stopScheduler();
    const finish = async () => {
      await closeGatewayServers();
      await releasePid(config);
      logger.event('stopped', { pid: process.pid });
      process.exit(0);
    };
    if (httpsServer && httpsServer.listening) {
      await new Promise((resolve) => httpsServer.close(() => resolve()));
    }
    if (server.listening) server.close(() => { void finish(); });
    else void finish();
    setTimeout(() => {
      void closeGatewayServers().finally(() => releasePid(config).finally(() => process.exit(0)));
    }, 3000).unref();
  };

  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(`signal:${signal}`));

  // Windows/service-wrapper fallback: when the parent closes stdin (or a TTY
  // ends), Node cannot deliver a catchable SIGTERM, so treat end-of-stdin as a
  // shutdown request. Opt-in because a service started with no stdin would
  // otherwise exit immediately (CALDAV_STDIN_EXIT=1).
  if (config.stdinExit) {
    armStdinShutdown({ stdin: process.stdin, shutdown, logger });
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch((err) => {
    console.error(`[caldav] fatal: ${err.message}`);
    process.exit(1);
  });
}
