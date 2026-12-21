/**
 * 设置对话框（0.2.1）。
 *
 * 三页签（0.6.15 起）：
 *   一般：主题 / 24 小时制 / 农历 / 法定节日 / 每周开始日 / 显示周数 /
 *         默认日历 / 事件颜色口径。（原头像菜单里的外观项按 #8 并入本页；
 *         时区切换与提醒功能已从 0.2.1 移除；0.2.12 删除了「第二时区」项）
 *   CalDAV：日历表格（0.6.4 起「日历」页签并入本页）——顶部 编辑 / 删除 / 导出；
 *         列 名称 / 显示 / CalDAV 权限（可读写 / 只读 / 不可见）；底部「N 个项目」+
 *         刷新；右下 取消 / 应用；勾选先暂存、应用才批量保存；离开未应用给二次确认。
 *   AI：服务开关 / 凭据 / 提案队列（0.3.0 P4）。
 * 快捷键清单 0.6.15 起在头像菜单（`shortcuts-dialog.js`），不再是设置页签。
 */
import { el } from './dom.js';
import { numberInput, guardNumberInput } from './number-field.js';
import { switchField, switchToggle } from './switch-field.js';
import { enhanceSelect } from './select-listbox.js';
import { icon } from './icons.js';
import { createProbeButton } from './probe-button.js';
import { toast } from './toast.js';
// 0.8.53（F.9）：后端错误统一走 friendlyError——中文原因透传，英文一律不外露。
import { friendlyError } from './error-text.js';
import { mountDialog } from './recurrence-dialog.js';
import { changePassword, logoutAll, updateProfile, ApiError, getCalDavSyncStatus, fixCalDavDavAccess } from './api-client.js';
import { t } from '../i18n/index.js';
import { colorHex, customColorSwatch } from './colors.js';
import { openCalendarSettings } from './calendar-dialog.js';
// 1.0.8（用户 2026-12-06）：CalDAV 表里共享日历的色点画菱形。
import { isSharedCalendar } from './store.js';
// 0.7.0：设置第 2 页签「标签」（一般 → 标签 → CalDAV → AI）。
import { createTagsPage } from './tags-settings.js';
import { openDataCheckDialog } from './data-check.js';
// 0.9.1（E）：附件存放位置（应用文件夹 / NAS 附件库）与文件夹选择。
import { openFolderBrowser } from './folder-browser.js';
import { getAttachmentMigrationStatus, getAttachmentUsage, getInstanceAttachmentSettings, listFolderRoots, migrateAttachments, putInstanceAttachmentSettings, testAttachmentStorage } from './api-client.js';
// 0.9.2（任务书 §三）：设置 → 高级 → 备份（按用户，所有登录用户可用）。
import { createBackupSection } from './backup-settings.js';
// 0.3.0（P4）：设置 → 「AI」页签（设计侧真源 design/M8-AI接入设置页-规范.md）。
// 0.6.13（首包拆分）：AI 页约 67 KB 源码，改为切到该页签时才 `import()`，
// 主包不再包含它；加载期间用静态骨架占位，失败给提示 + 重试（不白屏）。
// 0.4.8（规范 M18 §5）：AI 页签的红点已删，入口收成顶栏铃铛。这里只保留计数刷新——
// 切进 AI 页会重拉服务/凭据，顺手把铃铛状态也刷一次。
import { refreshAiBadge } from './ai-badge.js';
import { getAppVersion } from './app-version.js';
import { getFrontendVersion } from './build-info.js';
import { ACCENT_PRESETS, normalizeAccent } from './accent-theme.js';
// 0.2.15（D2）：安全设置/我的安全入口已从设置页移除，不再引入 security-settings.js
// （该模块仍随仓库保留、后端接口不变，但不再进入主 bundle）。
// 0.2.19（D4）：设置页的「账号管理」按钮删除（唯一入口是头像菜单，见 app.js），
// 因此这里也不再引入 admin-users.js。

const MIN_PASSWORD_LENGTH = 8;

// 0.6.15（用户）：快捷键清单搬到头像菜单（`shortcuts-dialog.js`），设置里退回三页签。
// 键位数据、`shortcuts.*` 文案与 `.shortcuts` 样式原样复用，只在入口与容器上换了位置。

function field(labelText, input, hintText = '') {
  return el('div', { class: 'field' }, [
    el('label', { class: 'field__label', text: labelText }),
    input,
    hintText ? el('p', { class: 'settings__hint', text: hintText }) : null,
  ]);
}

function settingRow(labelText, control, hintText = '') {
  return el('div', { class: 'settings__row' }, [
    el('span', { class: 'settings__label', text: labelText }),
    el('div', { class: 'settings__control' }, [
      control,
      hintText ? el('p', { class: 'settings__hint', text: hintText }) : null,
    ]),
  ]);
}

function segmented(options, current, onPick, ariaLabel) {
  const group = el('div', { class: 'segmented settings__segmented', role: 'radiogroup', 'aria-label': ariaLabel });
  const buttons = options.map((opt) => {
    const btn = el('button', {
      type: 'button',
      role: 'radio',
      'aria-checked': String(opt.value === current),
      text: opt.label,
      on: {
        click: () => {
          for (const node of buttons) node.setAttribute('aria-checked', String(node === btn));
          onPick(opt.value);
        },
      },
    });
    group.append(btn);
    return btn;
  });
  group.addEventListener('keydown', (e) => {
    const i = buttons.indexOf(document.activeElement);
    if (i < 0) return;
    let next = i;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (i + 1) % buttons.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (i - 1 + buttons.length) % buttons.length;
    else return;
    e.preventDefault();
    buttons[next].focus();
    buttons[next].click();
  });
  return group;
}

export function openAccountDialog({
  user,
  store,
  tab = 'general',
  version = '',
  onSignOut,
  onSignOutAll,
  onDeleteCalendar,
  onClearCalendar,
  onExportCalendar,
  onEditCalendar,
} = {}) {
  const username = (user && user.username) || '';
  const settings = store && store.getSettings ? store.getSettings() : {};
  const hasStore = Boolean(store && store.saveSettings);

  let dialog = null;
  let closeDialog = () => {};
  const pending = new Map();
  let selectedCalendarId = '';
  let confirmOpen = false;

  /**
   * 0.2.2（⑤）：所有设置页统一「暂存 → 应用 → 取消」。
   *  一般页的开关/下拉只改本地暂存，点「应用」才落库；未应用离开要二次确认。
   * 0.3.2：AI 页的服务总开关也归这条流程（用户：「应该要点底下的应用按钮才应用」），
   *  它的暂存数由 `aiPage.pendingCount()` 提供；`aiPendingCount` 在 aiPage 建好后接上。
   */
  const pendingSettings = {};
  /**
   * 0.9.9（P1）：高级页的实例级附件设置也走「暂存 → 应用 → 取消」。
   * 只暂存值型字段；选目录、测试连接、立即备份、恢复等动作按钮保持即时。
   * 基线由 `applyInstance()` 在读到服务端值后刷新。
   */
  const pendingInstance = {};
  let instanceBaseline = {};
  let aiPendingCount = () => 0;
  /** 0.9.12（P9）：备份节的暂存数由 `backupSection.pendingCount()` 提供，建好后接上。 */
  let backupPendingCount = () => 0;
  // 0.6.13：AI 页懒加载句柄。`null` 表示还没载入；`aiLoadPromise` 保证只 import 一次。
  let aiPage = null;
  let aiLoadPromise = null;
  const settingsBaseline = { ...settings };

  /** 0.8.48（任务书 5.2）：对象/数组按内容比较——`tasksMerge` 每次都是新引用，`===` 永假。 */
  function sameValue(a, b) {
    if (a === b) return true;
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      return a.every((item, i) => sameValue(item, b[i]));
    }
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      const keysA = Object.keys(a).sort();
      const keysB = Object.keys(b).sort();
      if (keysA.length !== keysB.length) return false;
      return keysA.every((key, i) => key === keysB[i] && sameValue(a[key], b[key]));
    }
    return false;
  }

  /**
   * 比较前的归一：合并开关关闭时只关心 `enabled:false`，
   * 「上次选的目标」不参与比较，否则关掉后计数仍停在 1。
   */
  function comparableValue(key, value) {
    if (key === 'tasksMerge' && value && typeof value === 'object') {
      if (!value.enabled) return { enabled: false };
      return {
        enabled: true,
        taskCalendarId: value.taskCalendarId || 'tasks',
        calendarId: value.calendarId || '',
      };
    }
    return value;
  }

  function stageSettings(patch) {
    for (const [key, value] of Object.entries(patch)) {
      if (sameValue(comparableValue(key, value), comparableValue(key, settingsBaseline[key]))) {
        delete pendingSettings[key];
      } else {
        pendingSettings[key] = value;
      }
    }
    refreshApplyState();
  }

  function pendingCount() {
    return pending.size + Object.keys(pendingSettings).length + Object.keys(pendingInstance).length + aiPendingCount() + backupPendingCount();
  }

  function refreshApplyState() {
    const n = pendingCount();
    applyBtn.disabled = n === 0;
    updateCount();
  }

  function saveSetting(patch) {
    // 兼容旧调用点：一律走暂存，不再即时落库。
    stageSettings(patch);
  }

  /* ---- 一般页 ---- */

  function buildDefaultCalendarSelect() {
    const select = el('select', { class: 'select', 'aria-label': t('settings.defaultCalendar') });
    select.append(el('option', { value: '', text: t('settings.useLast'), selected: !settings.defaultCalendarId }));
    const calendars = hasStore && store.getCalendars ? store.getCalendars() : [];
    calendars.filter((cal) => cal.type !== 'vtodo').forEach((cal) => {
      select.append(el('option', {
        value: cal.id,
        text: cal.displayName,
        selected: cal.id === settings.defaultCalendarId,
        // 0.9.38 R67：给自绘 listbox 的色点用；「上次使用」项不带，故无留白。
        dataset: { color: cal.colorHex || colorHex(cal.color) },
      }));
    });
    select.addEventListener('change', () => saveSetting({ defaultCalendarId: select.value }));
    // 0.7.5：原生 select 换成全站自绘 listbox（取值与 change 仍走原生控件）。
    const listbox = enhanceSelect(select);
    return listbox ? listbox.wrapper : select;
  }

  /** 0.2.4 ⑭：主题色一排色块（6 个预设，当前选中描边）+ 末尾「自定义」圆。
   *  只暂存 settings.accentColor，点「应用」才落库；影响 accent 语义族，
   *  不改日历/事件颜色，品牌图标也不随主题色变化。 */
  function buildAccentPicker() {
    const initial = normalizeAccent(settings.accentColor);
    const grid = el('div', {
      class: 'swatches settings__accents',
      role: 'radiogroup',
      'aria-label': t('settings.accentColor'),
    });
    const presetButtons = ACCENT_PRESETS.map((preset) => {
      const swatch = el('button', {
        class: 'swatch',
        type: 'button',
        role: 'radio',
        'aria-checked': String(preset.hex === initial),
        'aria-label': t(`settings.accent.${preset.key}`),
        title: t(`settings.accent.${preset.key}`),
        style: { background: preset.hex, '--swatch-color': preset.hex },
        dataset: { accent: preset.hex },
        on: { click: () => chooseAccent(preset.hex) },
      });
      grid.append(swatch);
      return swatch;
    });
    const custom = customColorSwatch(initial, (hex) => chooseAccent(normalizeAccent(hex)));
    grid.append(custom.button, custom.input);
    // 0.2.8（用户 4）：打开设置时就把「自定义」条目的选中态/实际色同步好
    // （预设色不在事件调色板里，显式传 custom=false）。
    const isPresetAccent = (value) => ACCENT_PRESETS.some((preset) => preset.hex === value);
    custom.sync(initial, { custom: !isPresetAccent(initial) });

    function chooseAccent(raw) {
      const next = normalizeAccent(raw);
      saveSetting({ accentColor: next });
      const isPreset = isPresetAccent(next);
      for (const button of presetButtons) {
        button.setAttribute('aria-checked', String(button.dataset.accent === next));
      }
      custom.sync(next, { custom: !isPreset });
    }

    return grid;
  }

  // 0.2.17（B4）：周数开关与「周数算法」联动——关掉周数时算法没有意义，整行隐藏
  // （只隐藏、不置灰：置灰的分段控件仍会被读屏念出来，用户反而要去找那个开关）。
  // 先声明再接线：开关的回调里要改「算法」那一行，避免 TDZ 依赖。
  let weekModeRow = null;
  const weekNumberRow = settingRow(
    t('settings.weekNumbers'),
    switchToggle(Boolean(settings.showWeekNumbers), t('settings.weekNumbers'), (on) => {
      if (weekModeRow) weekModeRow.hidden = !on;
      saveSetting({ showWeekNumbers: on });
    }),
  );
  // 0.2.4（真机 P1-11）：两种周数口径二选一，默认 ISO。
  // 0.2.20（E16）：改成**一行左右排**——左边分段控件、右边说明文字跟着选中项切换
  // （原来说明是两行恒显的大段文字，占了三行高，还和控件各说各的）。
  let weekModeHint = null;
  const weekModeSeg = segmented(
    [
      { value: 'iso', label: t('settings.weekNumberMode.iso') },
      { value: 'firstDay', label: t('settings.weekNumberMode.firstDay') },
    ],
    settings.weekNumberMode === 'firstDay' ? 'firstDay' : 'iso',
    (value) => {
      saveSetting({ weekNumberMode: value });
      syncWeekModeHint(value);
    },
    t('settings.weekNumberMode'),
  );
  weekModeHint = el('span', { class: 'settings__hint settings__week-mode-hint' });
  function syncWeekModeHint(value) {
    if (!weekModeHint) return;
    weekModeHint.textContent =
      value === 'firstDay' ? t('settings.weekNumberModeHint.firstDay') : t('settings.weekNumberModeHint.iso');
  }
  syncWeekModeHint(settings.weekNumberMode === 'firstDay' ? 'firstDay' : 'iso');
  weekModeRow = el('div', { class: 'settings__row settings__row--split' }, [
    el('span', { class: 'settings__label', text: t('settings.weekNumberMode') }),
    el('div', { class: 'settings__control settings__control--inline' }, [weekModeSeg, weekModeHint]),
  ]);
  weekModeRow.hidden = !settings.showWeekNumbers;

  // 0.9.1（F.4C，用户 2026-11-20）：附件设置搬到「高级」页签，而且是**实例级**设置——
  // 全机器一个存放位置 + 一套应用内限额，只有管理员能改，普通用户只读。
  // 数据一律走 GET|PUT /api/v1/instance/attachment-settings，不再进 saveSetting 暂存。
  const attachmentStorageHint = t('settings.attachmentStorage.hint');
  // 0.9.16 B8（口径 §B8 目标 2）：授权自诊断。只读 `/folders/roots` 的现有字段，
  // 不新增请求参数；读不到就显示「权限检测不可用」，不假装已授权。
  const folderAuthState = el('p', { class: 'settings__hint' });
  // 0.9.19 O2（口径 §O2）：授权行最后一次判定（ok / unknown / disabled / legacy-*）。
  // 「测试可写」按它决定要不要再写一条，避免同一页出现两条权限提示。
  let fnosPermissionState = 'unknown';
  const instanceAttachment = {
    storage: 'app',
    root: '',
    eventLimitMB: 40,
    // 0.9.30 R56（用户 2026-11-26）：日程总量上限可以关掉，关掉即该维度不限；默认开。
    eventLimitEnabled: true,
    fileLimitMB: 20,
    fileLimitEnabled: true,
    minMB: 1,
    maxMB: 10240,
    // 0.9.6 §一·2：每用户软配额（实例级，默认关闭、默认 5 GB）。
    userQuotaEnabled: false,
    userQuotaGB: 5,
    userQuotaMinGB: 0.001,
    userQuotaMaxGB: 10240,
    canEdit: false,
    loaded: false,
  };
  const adminOnlyHint = el('p', { class: 'settings__hint', text: t('settings.advanced.adminOnly'), hidden: true });
  const instanceState = el('p', { class: 'settings__hint' });

  /* 0.9.6 §一·2：附件页签顶部的只读用量行。字节一律按「正本」算——硬链接不重复计，
     关联文件夹（linked）不在 FnCal 里，不进任何一项。 */
  const attachmentUsage = { totalBytes: 0, attachmentBytes: 0, thumbnailBytes: 0, quota: null, loaded: false };
  const attachmentUsageText = el('p', { class: 'settings__hint attachment-usage__text', role: 'status' });
  const attachmentUsageWarn = el('p', { class: 'settings__quota-warn', role: 'status', hidden: true });
  const attachmentUsageState = el('p', { class: 'settings__hint', hidden: true });

  /** 字节按人话显示：≥1 GB 用 GB（1 位小数），否则用 MB（1 位小数）。 */
  function sizeText(bytes) {
    const value = Math.max(0, Number(bytes) || 0);
    if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  }

  function renderAttachmentUsage() {
    attachmentUsageText.textContent = t('settings.attachment.usage.summary', {
      total: sizeText(attachmentUsage.totalBytes),
      attachments: sizeText(attachmentUsage.attachmentBytes),
      thumbnails: sizeText(attachmentUsage.thumbnailBytes),
    });
    const quota = attachmentUsage.quota;
    if (quota && quota.enabled) {
      attachmentUsageWarn.textContent = quota.warn && quota.warning
        ? quota.warning
        : t('settings.attachment.userQuota.usageHint', { quota: `${quota.gb} GB`, percent: quota.percent });
      attachmentUsageWarn.hidden = false;
      attachmentUsageWarn.dataset.state = quota.warn ? 'danger' : 'ok';
    } else {
      attachmentUsageWarn.hidden = true;
      attachmentUsageWarn.textContent = '';
      delete attachmentUsageWarn.dataset.state;
    }
  }

  async function loadAttachmentUsage() {
    try {
      const result = await getAttachmentUsage();
      const usage = result && result.usage ? result.usage : null;
      if (!usage) throw new Error('empty');
      attachmentUsage.totalBytes = Number(usage.totalBytes) || 0;
      attachmentUsage.attachmentBytes = Number(usage.attachmentBytes) || 0;
      attachmentUsage.thumbnailBytes = Number(usage.thumbnailBytes) || 0;
      attachmentUsage.quota = usage.quota || null;
      attachmentUsage.loaded = true;
      attachmentUsageState.hidden = true;
      renderAttachmentUsage();
    } catch (err) {
      attachmentUsageState.hidden = false;
      attachmentUsageState.dataset.state = 'danger';
      attachmentUsageState.textContent = friendlyError(err, 'settings.attachment.usage.loadFailed');
    }
  }

  const attachmentUsageRow = el('div', { class: 'settings__row settings__row--split attachment-usage' }, [
    // B6（0.9.16）：这行显示本机用量，标题走「附件用量」；配额行在末尾自己用 userQuota。
    el('span', { class: 'settings__label', text: t('settings.attachment.usage.title') }),
    el('div', { class: 'settings__control settings__control--inline' }, [
      attachmentUsageText,
      attachmentUsageWarn,
      attachmentUsageState,
      el('p', { class: 'settings__hint', text: t('settings.attachment.usage.linkedHint') }),
    ]),
  ]);

  const attachmentRootValue = el('input', {
    class: 'input',
    type: 'text',
    readonly: true,
    'aria-label': t('settings.attachmentStorage'),
  });
  const attachmentRootPick = el('button', {
    class: 'btn',
    type: 'button',
    text: t('settings.attachmentStorage.pick'),
    on: {
      click: () =>
        openFolderBrowser({
          mode: 'pick',
          title: t('settings.attachmentStorage.pick'),
          onPick: (picked) => {
            instanceAttachment.root = picked;
            instanceAttachment.storage = 'library';
            syncInstanceControls();
            renderAttachmentStorage();
            stageInstance({ attachmentStorage: 'library', attachmentRoot: picked });
          },
        }),
    },
  });
  // 0.9.26 R26：三态「测试写入」按钮抽成共用件（probe-button.js），备份位置也用同一份。
  const attachmentRootTest = createProbeButton({
    label: t('settings.attachmentStorage.test'),
    busyLabel: t('settings.attachmentStorage.testBusy'),
    okLabel: t('settings.attachmentStorage.testWritable'),
    failLabel: t('settings.attachmentStorage.testUnusable'),
    disabled: !instanceAttachment.canEdit,
    run: async () => {
      const target = instanceAttachment.root;
      // 没选路径时不动按钮状态，直接退回默认文字。
      if (!target) return { skip: true };
      const result = await testAttachmentStorage(target);
      // 只按写入探测判：ACL 读不到（degraded）也照常给结论，不再清空并 return。
      return { ok: Boolean(result && result.writable) };
    },
    onFail: (message) => {
      if (message) toast(message);
    },
  });
  // 0.9.16 B9（口径 §B9，用户 m00175/m00176「这边不留空」）：原先是
  // `.settings__row settings__row--split` + 空 `settings__label` 占位，空标签
  // 占住标签列，值列被推到右边，NAS 行左侧留一大片空白。这里改成纯值列容器，
  // 直接在 `settings__stack` 里铺满；分段控件、输入框、提示同一左缘。
  const attachmentRootRow = el('div', { class: 'attachment-root' }, [
    el('div', { class: 'folder-field__row' }, [attachmentRootValue, attachmentRootPick]),
    el('p', { class: 'settings__hint', text: t('settings.attachmentStorage.restartHint') }),
    el('p', { class: 'settings__hint', text: t('settings.attachmentStorage.aiHint') }),
  ]);
  // 0.9.18 N6（口径 §2 N6）：把已存在的附件整体搬到当前存放位置。
  // 按钮常显（普通用户也能搬自己的附件），不放 attachmentRootRow 里面——
  // 那一行在「应用文件夹」态是隐藏的，而应用→NAS 也要能点。
  const attachmentMigrateBtn = el('button', {
    class: 'btn',
    type: 'button',
    text: t('settings.attachmentMigrate'),
    // 迁移按会话身份搬的是「自己的附件」，普通用户也能用；见下方 syncInstanceControls。
    'data-per-user': '1',
  });
  const attachmentMigrateState = el('p', { class: 'settings__hint' });
  // 0.9.19 O3：旧日期布局已不再读取；有残留时只给统计，不提供迁移或删除入口。
  const attachmentLegacyHint = el('p', { class: 'settings__hint' });
  attachmentLegacyHint.hidden = true;
  // 0.9.26 R30（用户 2026-11-26 截图：「测试写入的按钮放在和迁移附件一行的位置，均分一行」）：
  // 「测试写入」原在路径行做第三个控件，把输入框挤到只剩一小截。这里挪到「迁移附件」
  // 同一行、两钮等宽均分；路径行只留只读路径框 + 「选择 NAS 文件夹」。
  const attachmentActionsRow = el('div', { class: 'folder-field__row attachment-actions' }, [
    attachmentMigrateBtn,
    attachmentRootTest,
  ]);
  const attachmentMigrateRow = el('div', { class: 'attachment-migrate' }, [
    attachmentActionsRow,
    attachmentMigrateState,
    attachmentLegacyHint,
  ]);
  let migrationPoll = null;
  /** 目标位置的中文标签：库模式带 NAS 路径，应用模式就四个字。 */
  function migrationTargetLabel() {
    if (instanceAttachment.storage !== 'library') return t('settings.attachmentStorage.app');
    const root = instanceAttachment.root ? ` ${instanceAttachment.root}` : '';
    return `${t('settings.attachmentStorage.nas')}${root}`;
  }
  function setMigrationState(text, state) {
    attachmentMigrateState.textContent = text || '';
    if (state) attachmentMigrateState.dataset.state = state;
    else delete attachmentMigrateState.dataset.state;
  }
  function setMigrating(running) {
    attachmentMigrateBtn.disabled = Boolean(running);
    if (running) attachmentMigrateBtn.setAttribute('aria-busy', 'true');
    else attachmentMigrateBtn.removeAttribute('aria-busy');
  }
  /** 只处理「迁移中」：别的状态交给按钮点击后的回执，避免把结果冲掉。 */
  async function refreshMigrationStatus() {
    if (migrationPoll) {
      clearTimeout(migrationPoll);
      migrationPoll = null;
    }
    let status = null;
    try {
      status = await getAttachmentMigrationStatus();
    } catch {
      return; // 状态读不到不影响设置页其它项。
    }
    const legacy = status && status.legacy ? status.legacy : null;
    const legacyDirs = legacy && Number(legacy.dirs) > 0 ? Number(legacy.dirs) : 0;
    const legacyFiles = legacy && Number(legacy.files) > 0 ? Number(legacy.files) : 0;
    if (legacyDirs || legacyFiles) {
      attachmentLegacyHint.textContent = t('settings.attachmentMigrate.legacyHint', {
        dirs: legacyDirs,
        files: legacyFiles,
      });
      attachmentLegacyHint.hidden = false;
    } else {
      attachmentLegacyHint.hidden = true;
    }
    if (status && status.running) {
      setMigrating(true);
      setMigrationState(t('settings.attachmentMigrate.running'), 'running');
      migrationPoll = setTimeout(() => void refreshMigrationStatus(), 3000);
      return;
    }
    setMigrating(false);
  }
  async function runMigration() {
    setMigrating(true);
    setMigrationState(t('settings.attachmentMigrate.running'), 'running');
    try {
      const result = await migrateAttachments();
      const message = result && typeof result.message === 'string' && result.message
        ? result.message
        : t('settings.attachmentMigrate.running');
      setMigrationState(message, 'done');
    } catch (err) {
      // 服务端迁移失败的 message 已是中文（含「已回滚到原位置」），直接显示。
      const reason = err && err.message ? err.message : t('error.network');
      setMigrationState(t('settings.attachmentMigrate.failed', { reason }), 'fail');
    } finally {
      setMigrating(false);
      void refreshMigrationStatus();
    }
  }
  attachmentMigrateBtn.addEventListener('click', async () => {
    if (attachmentMigrateBtn.disabled) return;
    const { confirmAction } = await import('./proposals-panel.js');
    confirmAction({
      title: t('settings.attachmentMigrate.confirmTitle'),
      text: t('settings.attachmentMigrate.confirmText', { target: migrationTargetLabel() }),
      confirmLabel: t('settings.attachmentMigrate.confirm'),
      cancelLabel: t('settings.ai.cancel'),
      onConfirm: () => {
        void runMigration();
      },
    });
  });
  const attachmentStorageSeg = segmented(
    [
      { value: 'app', label: t('settings.attachmentStorage.app') },
      { value: 'library', label: t('settings.attachmentStorage.nas') },
    ],
    instanceAttachment.storage,
    (value) => {
      instanceAttachment.storage = value;
      // 0.9.28 R36（用户 2026-11-26「改动之后改回去还是显示未应用」）：原本就是应用文件夹、
      // 只是这次挑过 NAS 路径又切回来——路径没有落地，退回基线，否则会留下 1 项永远清不掉的
      // 未应用计数。已保存过 NAS 路径（基线是 library）时仍按 N6 保留，迁移要用。
      if (value === 'app' && instanceBaseline.attachmentStorage !== 'library') {
        instanceAttachment.root = typeof instanceBaseline.attachmentRoot === 'string'
          ? instanceBaseline.attachmentRoot
          : '';
      }
      renderAttachmentStorage();
      stageInstance({
        attachmentStorage: value,
        // 0.9.18 N6：切到「应用文件夹」时保留 NAS 路径。迁移要从这个路径找回
        // 已存在 NAS 库里的附件；清空后切回来就不知道原位置，库→应用搬不动。
        attachmentRoot: instanceAttachment.root,
      });
    },
    t('settings.attachmentStorage'),
  );
  const attachmentStorageRow = settingRow(
    t('settings.attachmentStorage'),
    el('div', { class: 'settings__stack' }, [
      attachmentStorageSeg,
      attachmentRootRow,
      // 0.9.22 R8：说明区只留这一段；.ics 导出并进 hint，rootHint 已并入 restartHint，
      // 原来那两条 <p> 删除（6 条压到 3 条；第 3 条是 attachmentRootRow 里的 aiHint）。
      el('p', { class: 'settings__hint', text: attachmentStorageHint }),
      folderAuthState,
      attachmentMigrateRow,
    ]),
  );
  function renderAttachmentStorage() {
    const library = instanceAttachment.storage === 'library';
    attachmentRootRow.hidden = !library;
    // 0.9.26 R30：测试写入测的是 NAS 路径，应用文件夹态没有可测目标，跟着一起隐藏。
    attachmentRootTest.hidden = !library;
    attachmentRootValue.value = instanceAttachment.root || t('settings.attachmentStorage.none');
    const buttons = Array.from(attachmentStorageSeg.querySelectorAll('[role="radio"]'));
    buttons.forEach((node, i) => node.setAttribute('aria-checked', String(i === (library ? 1 : 0))));
  }

  // 0.9.1（F.4，用户 2026-11-20）：应用内附件限额（实例级，只有管理员能改）。
  // 0.9.20 A2：NAS 附件库与应用内共用同一套实例限额；关联文件夹只读预览，不受限。
  const eventLimitInput = numberInput({
    class: 'input input--number',
    min: 1,
    max: 10240,
    step: 1,
    value: instanceAttachment.eventLimitMB,
    'aria-label': t('settings.attachment.eventLimit'),
    // 越界提示与夹取在 commitLimits 里做（H4 口径），这里不重复守卫。
    guard: false,
  });
  const fileLimitInput = numberInput({
    class: 'input input--number',
    min: 1,
    max: 10240,
    step: 1,
    value: instanceAttachment.fileLimitMB,
    'aria-label': t('settings.attachment.fileLimit'),
    guard: false,
  });
  const fileLimitToggle = switchToggle(instanceAttachment.fileLimitEnabled, t('settings.attachment.fileLimitEnabled'), (on) => {
    instanceAttachment.fileLimitEnabled = on;
    syncInstanceControls();
    stageInstance({ attachmentFileLimitEnabled: on });
  });
  // 0.9.30 R56（用户 2026-11-26）：「每个日程的附件总大小上限」补一枚开关，关掉 = 该维度不限。
  const eventLimitToggle = switchToggle(instanceAttachment.eventLimitEnabled, t('settings.attachment.eventLimitToggle'), (on) => {
    instanceAttachment.eventLimitEnabled = on;
    syncInstanceControls();
    stageInstance({ attachmentEventLimitEnabled: on });
  });
  const appLimitsState = el('p', { class: 'settings__hint' });
  function showLimitState(message) {
    appLimitsState.textContent = message || '';
    if (message) appLimitsState.dataset.state = 'danger';
    else delete appLimitsState.dataset.state;
  }

  /* 0.9.30 R56（用户 2026-11-26）：三行限额统一成「小标题｜开关｜数字框｜单位切换」四列。
     单位切换只做显示与录入换算：底层一律按规范单位（日程总量与单文件 = MB，每用户配额 = GB）
     暂存与判定，切换本身不产生改动，也不会改写已存的值。
     用户定的验收：同一配置反复切换后保存值与服务端阈值不变，只有手动改数字才变。 */
  const MB_PER_GB = 1024;
  function roundLimit(value, digits) {
    const factor = 10 ** digits;
    const rounded = Math.round(Number(value) * factor) / factor;
    return Number.isFinite(rounded) ? rounded : NaN;
  }
  /** 规范值 → 框里显示的值（MB 取整；GB 显示保留 2 位小数，用户 2026-11-26 定：40 MB 显示 0.04）。 */
  function limitToDisplay(canonical, unit, baseUnit) {
    const value = Number(canonical);
    if (!Number.isFinite(value)) return '';
    if (unit === baseUnit) return baseUnit === 'MB' ? Math.round(value) : roundLimit(value, 2);
    return baseUnit === 'MB' ? roundLimit(value / MB_PER_GB, 2) : Math.round(value * MB_PER_GB);
  }
  /** 框里录入的值 → 规范值（MB 取整；GB 保留 3 位小数）。 */
  function limitFromDisplay(raw, unit, baseUnit) {
    if (raw === '' || raw === null || raw === undefined) return NaN;
    const value = Number(raw);
    if (!Number.isFinite(value)) return NaN;
    if (unit === baseUnit) return baseUnit === 'MB' ? Math.round(value) : roundLimit(value, 3);
    return baseUnit === 'MB' ? roundLimit(value * MB_PER_GB, 0) : roundLimit(value / MB_PER_GB, 3);
  }
  const LIMIT_UNITS = [
    { value: 'MB', label: 'MB' },
    { value: 'GB', label: 'GB' },
  ];
  /** 三行各自的显示单位（纯显示态，不进暂存 patch）。 */
  const limitUnits = { event: 'MB', file: 'MB', quota: 'GB' };
  const eventUnitSeg = unitSwitchOf('event', t('settings.attachment.unit.ariaLabel'));
  const fileUnitSeg = unitSwitchOf('file', t('settings.attachment.unit.ariaLabel'));
  const quotaUnitSeg = unitSwitchOf('quota', t('settings.attachment.unit.ariaLabel'));
  const eventUnitText = el('span', { class: 'input-with-unit__unit' });
  const fileUnitText = el('span', { class: 'input-with-unit__unit' });
  const quotaUnitText = el('span', { class: 'input-with-unit__unit' });
  function unitSwitchOf(row, ariaLabel) {
    const group = segmented(LIMIT_UNITS, limitUnits[row], (unit) => {
      limitUnits[row] = unit;
      renderLimitValues();
    }, ariaLabel);
    Array.from(group.children).forEach((node, i) => {
      node.dataset.unit = LIMIT_UNITS[i].value;
    });
    return group;
  }
  function syncUnitSwitch(group, unit) {
    for (const node of Array.from(group.querySelectorAll('[role="radio"]'))) {
      node.setAttribute('aria-checked', String(node.dataset.unit === unit));
    }
  }
  /** 「小标题｜开关｜数字框｜单位切换」里小标题之后的三个槽位，三行共用同一套结构。 */
  function limitLine(toggle, inputWrap, unitSwitch) {
    return el('div', { class: 'settings__limit' }, [
      el('div', { class: 'settings__limit-slot settings__limit-slot--toggle' }, [toggle]),
      el('div', { class: 'settings__limit-slot settings__limit-slot--value' }, [inputWrap]),
      el('div', { class: 'settings__limit-slot settings__limit-slot--unit' }, [unitSwitch]),
    ]);
  }
  function limitValueField(input, unitText) {
    return el('div', { class: 'input-with-unit' }, [input, unitText]);
  }
  /** 按当前单位把三个数字框、单位后缀、单位切换与浏览器 min/max 一起同步。 */
  function renderLimitValues() {
    const eventUnit = limitUnits.event;
    const fileUnit = limitUnits.file;
    const quotaUnit = limitUnits.quota;
    const rangeOf = (baseUnit, unit) => {
      const lo = baseUnit === 'MB' ? instanceAttachment.minMB : instanceAttachment.userQuotaMinGB;
      const hi = baseUnit === 'MB' ? instanceAttachment.maxMB : instanceAttachment.userQuotaMaxGB;
      if (unit === baseUnit) return [lo, hi];
      return baseUnit === 'MB'
        ? [roundLimit(lo / MB_PER_GB, 3), roundLimit(hi / MB_PER_GB, 3)]
        : [Math.round(lo * MB_PER_GB), Math.round(hi * MB_PER_GB)];
    };
    const applyRange = (input, baseUnit, unit) => {
      const [lo, hi] = rangeOf(baseUnit, unit);
      input.setAttribute('min', String(lo));
      input.setAttribute('max', String(hi));
      input.setAttribute('step', baseUnit === unit && baseUnit === 'GB' ? '0.001' : '1');
    };
    eventLimitInput.value = limitToDisplay(instanceAttachment.eventLimitMB, eventUnit, 'MB');
    fileLimitInput.value = limitToDisplay(instanceAttachment.fileLimitMB, fileUnit, 'MB');
    userQuotaGBInput.value = limitToDisplay(instanceAttachment.userQuotaGB, quotaUnit, 'GB');
    eventLimitInput.setAttribute('aria-label', `${t('settings.attachment.eventLimit')}（${eventUnit}）`);
    fileLimitInput.setAttribute('aria-label', `${t('settings.attachment.fileLimit')}（${fileUnit}）`);
    userQuotaGBInput.setAttribute('aria-label', `${t('settings.attachment.userQuota')}（${quotaUnit}）`);
    applyRange(eventLimitInput, 'MB', eventUnit);
    applyRange(fileLimitInput, 'MB', fileUnit);
    applyRange(userQuotaGBInput, 'GB', quotaUnit);
    eventUnitText.textContent = eventUnit;
    fileUnitText.textContent = fileUnit;
    quotaUnitText.textContent = quotaUnit;
    syncUnitSwitch(eventUnitSeg, eventUnit);
    syncUnitSwitch(fileUnitSeg, fileUnit);
    syncUnitSwitch(quotaUnitSeg, quotaUnit);
  }
  /** 实例级设置里属于「值」的字段：与 `putInstanceAttachmentSettings` 的 patch 一一对应。 */
  const INSTANCE_VALUE_KEYS = [
    'attachmentStorage',
    'attachmentRoot',
    'attachmentEventLimitMB',
    'attachmentEventLimitEnabled',
    'attachmentFileLimitMB',
    'attachmentFileLimitEnabled',
    'attachmentUserQuotaEnabled',
    'attachmentUserQuotaGB',
  ];

  function instanceValueOf(key) {
    switch (key) {
      case 'attachmentStorage': return instanceAttachment.storage;
      case 'attachmentRoot': return instanceAttachment.root;
      case 'attachmentEventLimitMB': return instanceAttachment.eventLimitMB;
      case 'attachmentEventLimitEnabled': return instanceAttachment.eventLimitEnabled;
      case 'attachmentFileLimitMB': return instanceAttachment.fileLimitMB;
      case 'attachmentFileLimitEnabled': return instanceAttachment.fileLimitEnabled;
      case 'attachmentUserQuotaEnabled': return instanceAttachment.userQuotaEnabled;
      case 'attachmentUserQuotaGB': return instanceAttachment.userQuotaGB;
      default: return undefined;
    }
  }

  /**
   * 0.9.9（P1，用户：「高级设置也需要点应用才能生效」）：只暂存，不写盘。
   * 动作型按钮（选目录、测试连接、立即备份、恢复）不走这里。
   */
  function stageInstance(patch) {
    if (!instanceAttachment.canEdit) return;
    for (const [key, value] of Object.entries(patch)) {
      if (sameValue(value, instanceBaseline[key])) delete pendingInstance[key];
      else pendingInstance[key] = value;
    }
    refreshApplyState();
  }

  /** 丢弃未应用的实例级改动：控件与服务端基线对齐。 */
  function discardInstanceStaged() {
    if (!Object.keys(pendingInstance).length) return;
    for (const key of Object.keys(pendingInstance)) delete pendingInstance[key];
    const base = instanceBaseline;
    instanceAttachment.storage = base.attachmentStorage === 'library' ? 'library' : 'app';
    instanceAttachment.root = typeof base.attachmentRoot === 'string' ? base.attachmentRoot : '';
    if (Number.isFinite(base.attachmentEventLimitMB)) instanceAttachment.eventLimitMB = base.attachmentEventLimitMB;
    if (Number.isFinite(base.attachmentFileLimitMB)) instanceAttachment.fileLimitMB = base.attachmentFileLimitMB;
    instanceAttachment.fileLimitEnabled = base.attachmentFileLimitEnabled !== false;
    // 0.9.30 R56：日程总量开关也属于暂存值，丢弃时一起回到基线。
    instanceAttachment.eventLimitEnabled = base.attachmentEventLimitEnabled !== false;
    instanceAttachment.userQuotaEnabled = base.attachmentUserQuotaEnabled === true;
    if (Number.isFinite(base.attachmentUserQuotaGB)) instanceAttachment.userQuotaGB = base.attachmentUserQuotaGB;
    fileLimitToggle.querySelector('input').checked = instanceAttachment.fileLimitEnabled;
    eventLimitToggle.querySelector('input').checked = instanceAttachment.eventLimitEnabled;
    userQuotaToggle.querySelector('input').checked = instanceAttachment.userQuotaEnabled;
    renderLimitValues();
    syncInstanceControls();
    renderAttachmentStorage();
    showLimitState('');
    refreshApplyState();
  }
  function clampLimit(value, fallback) {
    const mb = Math.floor(Number(value));
    if (!Number.isFinite(mb)) return fallback;
    return Math.min(instanceAttachment.maxMB, Math.max(instanceAttachment.minMB, mb));
  }
  /** 0.9.11（H4）：输入值是否越出允许范围；空串与非法值走回退，不算越界。 */
  function outOfLimitRange(raw) {
    return Number.isFinite(raw) && (raw < instanceAttachment.minMB || raw > instanceAttachment.maxMB);
  }
  function commitLimits() {
    if (!instanceAttachment.canEdit) return;
    // 0.9.30 R56：先按当前显示单位换回规范 MB，再夹取、校验、暂存。
    const rawEvent = limitFromDisplay(eventLimitInput.value, limitUnits.event, 'MB');
    const rawFile = limitFromDisplay(fileLimitInput.value, limitUnits.file, 'MB');
    const nextEvent = clampLimit(rawEvent, instanceAttachment.eventLimitMB);
    const nextFile = clampLimit(rawFile, instanceAttachment.fileLimitMB);
    // 日程总量上限关掉时该维度不限，单文件上限不再受总量约束。
    if (instanceAttachment.eventLimitEnabled && instanceAttachment.fileLimitEnabled && nextFile > nextEvent) {
      showLimitState(t('settings.attachment.limitInvalid'));
      renderLimitValues();
      return;
    }
    instanceAttachment.eventLimitMB = nextEvent;
    instanceAttachment.fileLimitMB = nextFile;
    renderLimitValues();
    stageInstance({ attachmentEventLimitMB: nextEvent, attachmentFileLimitMB: nextFile });
    // 夹取行为不变（仍夹到 minMB/maxMB）；只把「被改了」这件事说出来，并按当前单位显示。
    const clampedText = (value, unit) => t('settings.attachment.limitClamped', {
      value: `${limitToDisplay(value, unit, 'MB')} ${unit}`,
    });
    if (outOfLimitRange(rawEvent)) showLimitState(clampedText(nextEvent, limitUnits.event));
    else if (outOfLimitRange(rawFile)) showLimitState(clampedText(nextFile, limitUnits.file));
    else showLimitState('');
  }
  eventLimitInput.addEventListener('change', commitLimits);
  fileLimitInput.addEventListener('change', commitLimits);
  /* 0.9.6 §一·2：每用户软配额（实例级；管理员可改，普通用户只读）。 */
  const userQuotaToggle = switchToggle(instanceAttachment.userQuotaEnabled, t('settings.attachment.userQuota.toggle'), (on) => {
    instanceAttachment.userQuotaEnabled = on;
    syncInstanceControls();
    stageInstance({ attachmentUserQuotaEnabled: on });
  });
  const userQuotaGBInput = numberInput({
    // 0.9.26 R30：与上面「每个日程」「每个文件」两个数字框同一套 class（原先多挂的
    // `attachment-quota__gb` 只留作选择器钩子，本身不带任何样式）。
    class: 'input input--number attachment-quota__gb',
    min: 1,
    max: 10240,
    step: 1,
    value: instanceAttachment.userQuotaGB,
    // 0.9.28 R36：可见标签省掉（GB），单位改成框内后缀；读屏仍要带单位，这里拼全称。
    'aria-label': `${t('settings.attachment.userQuota')}（${t('settings.attachment.userQuota.unit')}）`,
    guard: false,
  });
  function commitUserQuotaGB() {
    if (!instanceAttachment.canEdit) return;
    // 0.9.30 R56：按当前显示单位换回规范 GB 再存；取值范围用服务端给的 min/max（此前写死 ≥1 GB）。
    const gb = limitFromDisplay(userQuotaGBInput.value, limitUnits.quota, 'GB');
    if (!Number.isFinite(gb) || gb < instanceAttachment.userQuotaMinGB || gb > instanceAttachment.userQuotaMaxGB) {
      showLimitState(t('settings.attachment.limitInvalid'));
      renderLimitValues();
      return;
    }
    instanceAttachment.userQuotaGB = gb;
    renderLimitValues();
    stageInstance({ attachmentUserQuotaGB: gb });
    showLimitState('');
  }
  userQuotaGBInput.addEventListener('change', commitUserQuotaGB);
  // 「管理员可改、普通用户只读」只对管理员显示；普通用户看到这句话会被当成自己能改。
  const userQuotaHint = el('p', { class: 'settings__hint', text: '' });

  /* 0.9.30 R56（用户 2026-11-26）：三行各一条「小标题｜开关｜数字框｜单位切换」，
     后三列按同一套 grid（.settings__limit）对齐；行标题不再带单位，单位由第四列切换。 */
  const eventLimitRow = settingRow(
    t('settings.attachment.eventLimit'),
    limitLine(eventLimitToggle, limitValueField(eventLimitInput, eventUnitText), eventUnitSeg),
  );
  const fileLimitRow = settingRow(
    t('settings.attachment.fileLimit'),
    limitLine(fileLimitToggle, limitValueField(fileLimitInput, fileUnitText), fileUnitSeg),
  );
  /* 配额这一组仍带 `attachment-quota` 钩子：老用例按它找「开关 + GB 数字框」，
     换成四列 grid 后钩子挂在这个容器上，结构不变、选择器不失效。 */
  const userQuotaControl = limitLine(userQuotaToggle, limitValueField(userQuotaGBInput, quotaUnitText), quotaUnitSeg);
  userQuotaControl.classList.add('attachment-quota');
  const userQuotaRow = settingRow(t('settings.attachment.userQuota'), userQuotaControl);
  /** 两条说明与校验提示放在三行之后：塞进行内会把四列挤歪。 */
  const limitsHints = el('div', { class: 'settings__stack settings__limit-hints' }, [
    el('p', { class: 'settings__hint', text: t('settings.attachment.limitsHint') }),
    userQuotaHint,
    appLimitsState,
  ]);
  const limitRows = [eventLimitRow, fileLimitRow, userQuotaRow];
  renderLimitValues();

  /** 把实例接口回包套进控件；`canEdit:false` 时整块置灰。 */
  function applyInstance(values, canEdit) {
    if (values && typeof values === 'object') {
      instanceAttachment.storage = values.attachmentStorage === 'library' ? 'library' : 'app';
      instanceAttachment.root = typeof values.attachmentRoot === 'string' ? values.attachmentRoot : '';
      const eventMB = clampLimit(values.attachmentEventLimitMB, instanceAttachment.eventLimitMB);
      const fileMB = clampLimit(values.attachmentFileLimitMB, instanceAttachment.fileLimitMB);
      instanceAttachment.eventLimitMB = eventMB;
      instanceAttachment.fileLimitMB = fileMB;
      instanceAttachment.fileLimitEnabled = values.attachmentFileLimitEnabled !== false;
      // 0.9.30 R56：旧配置没有这个字段，一律按「开」处理，行为不变。
      instanceAttachment.eventLimitEnabled = values.attachmentEventLimitEnabled !== false;
      if (Number.isFinite(Number(values.minMB))) instanceAttachment.minMB = Number(values.minMB);
      if (Number.isFinite(Number(values.maxMB))) instanceAttachment.maxMB = Number(values.maxMB);
      instanceAttachment.userQuotaEnabled = values.attachmentUserQuotaEnabled === true;
      userQuotaHint.textContent = canEdit ? t('settings.attachment.userQuota.hint') : '';
      const quotaGB = Number(values.attachmentUserQuotaGB);
      if (Number.isFinite(quotaGB) && quotaGB > 0) instanceAttachment.userQuotaGB = quotaGB;
      if (Number.isFinite(Number(values.userQuotaMinGB)) && Number(values.userQuotaMinGB) > 0) {
        instanceAttachment.userQuotaMinGB = Number(values.userQuotaMinGB);
      }
      if (Number.isFinite(Number(values.userQuotaMaxGB)) && Number(values.userQuotaMaxGB) > 0) {
        instanceAttachment.userQuotaMaxGB = Number(values.userQuotaMaxGB);
      }
    }
    if (canEdit !== undefined) instanceAttachment.canEdit = Boolean(canEdit);
    instanceAttachment.loaded = true;
    fileLimitToggle.querySelector('input').checked = instanceAttachment.fileLimitEnabled;
    eventLimitToggle.querySelector('input').checked = instanceAttachment.eventLimitEnabled;
    userQuotaToggle.querySelector('input').checked = instanceAttachment.userQuotaEnabled;
    renderLimitValues();
    syncInstanceControls();
    renderAttachmentStorage();
    // 0.9.9（P1）：服务端值是暂存比较的基线；读回后清掉已落盘的暂存项。
    instanceBaseline = {};
    for (const key of INSTANCE_VALUE_KEYS) instanceBaseline[key] = instanceValueOf(key);
    for (const key of Object.keys(pendingInstance)) {
      if (sameValue(pendingInstance[key], instanceBaseline[key])) delete pendingInstance[key];
    }
  }
  function syncInstanceControls() {
    const canEdit = instanceAttachment.canEdit;
    adminOnlyHint.hidden = canEdit;
    for (const node of Array.from(attachmentStorageRow.querySelectorAll('input, button'))) {
      // 0.9.18 N6：迁移按钮按用户生效，不跟实例级设置一起置灰。
      if (node.dataset && node.dataset.perUser) continue;
      node.disabled = !canEdit;
    }
    // 探测按钮自己记着「是否在测试中」，上面的批量置灰会覆盖它，收尾按共用件口径再同步一次。
    attachmentRootTest.setDisabled(!canEdit);
    for (const row of limitRows) {
      for (const node of Array.from(row.querySelectorAll('input, button'))) node.disabled = !canEdit;
    }
    // 关掉某个维度的上限时只禁用那个数字框；开关本身与其余两项照旧。
    if (canEdit) eventLimitInput.disabled = !instanceAttachment.eventLimitEnabled;
    if (canEdit) fileLimitInput.disabled = !instanceAttachment.fileLimitEnabled;
    // 配额关着时数字框不参与编辑，开了才可改。
    if (canEdit) userQuotaGBInput.disabled = !instanceAttachment.userQuotaEnabled;
  }
  async function loadFolderAuthState() {
    try {
      const result = await listFolderRoots();
      const permission = result && result.permission && typeof result.permission.state === 'string'
        ? result.permission
        : null;
      const enabled = Boolean(result && result.authorisationEnabled);
      const authorised = Array.isArray(result && result.authorised) ? result.authorised : [];
      const effective = Array.isArray(result && result.roots) ? result.roots.length : 0;
      if (permission && permission.state === 'unknown') {
        // 0.9.25 R15：读不到 fnOS 的权限结果时不再上屏——结果只由「测试可写」按钮表达，
        // 这行清空并隐藏（文案 key 保留，便于以后恢复）。
        fnosPermissionState = 'unknown';
        folderAuthState.textContent = '';
        delete folderAuthState.dataset.state;
        folderAuthState.hidden = true;
        return;
      }
      folderAuthState.hidden = false;
      if ((permission && permission.state === 'disabled') || (!permission && !enabled)) {
        fnosPermissionState = 'disabled';
        folderAuthState.textContent = t('settings.attachmentStorage.authDisabled');
        folderAuthState.dataset.state = 'unknown';
        return;
      }
      fnosPermissionState = permission ? 'ok' : 'legacy';
      const line = t('settings.attachmentStorage.authEnabled', { count: authorised.length, effective });
      folderAuthState.textContent = effective ? line : `${line} ${t('settings.attachmentStorage.authNarrowed')}`;
      folderAuthState.dataset.state = effective ? 'ok' : 'warn';
    } catch (err) {
      fnosPermissionState = 'unknown';
      folderAuthState.hidden = false;
      folderAuthState.textContent = err && err.message ? err.message : t('settings.advanced.adminOnly');
      folderAuthState.dataset.state = 'danger';
    }
  }

  async function loadInstanceSettings() {
    try {
      const result = await getInstanceAttachmentSettings();
      applyInstance(result && result.values ? result.values : null, result ? result.canEdit !== false : false);
      instanceState.textContent = '';
      delete instanceState.dataset.state;
      // 用量是另一个接口（不跟设置一起失败），分开读。
      void loadAttachmentUsage();
    } catch (err) {
      instanceState.textContent = err && err.message ? err.message : t('settings.advanced.adminOnly');
      instanceState.dataset.state = 'danger';
      // 读不到就按只读处理，避免普通用户在坏网络下误以为能改。
      instanceAttachment.canEdit = false;
      syncInstanceControls();
    }
  }

  const generalPage = el('div', { class: 'settings__page', role: 'tabpanel', 'aria-labelledby': 'settings-tab-general' }, [
    settingRow(
      t('settings.theme'),
      segmented(
        [
          { value: 'system', label: t('menu.theme.auto') },
          { value: 'light', label: t('menu.theme.light') },
          { value: 'dark', label: t('menu.theme.dark') },
        ],
        settings.theme === 'light' || settings.theme === 'dark' ? settings.theme : 'system',
        (value) => saveSetting({ theme: value }),
        t('settings.theme'),
      ),
    ),
    // 0.2.4 ⑭：紧跟主题分段的下一行。
    settingRow(t('settings.accentColor'), buildAccentPicker()),
    settingRow(t('settings.hour24'), switchToggle(!settings.hour12, t('settings.hour24'), (on) => saveSetting({ hour12: !on }))),
    // 0.2.12（C11-1）：原「第二时区」一项已删除，换成「农历」显示开关（默认开）。
    settingRow(
      t('settings.lunar'),
      switchToggle(settings.lunar !== false, t('settings.lunar'), (on) => saveSetting({ lunar: on })),
    ),
    // 0.6.6（用户）：「二十四节气」显示开关，位置按派单放在农历之后、中国法定节日之前。
    settingRow(
      t('settings.solarTerms'),
      switchToggle(
        settings.solarTerms !== false,
        t('settings.solarTerms'),
        (on) => saveSetting({ solarTerms: on }),
      ),
    ),
    settingRow(
      t('settings.holidays'),
      switchToggle(settings.holidaysEnabled !== false, t('settings.holidays'), (on) => saveSetting({ holidaysEnabled: on })),
    ),
    settingRow(
      t('settings.weekStart'),
      segmented(
        [
          { value: 0, label: t('settings.weekStart.sun') },
          { value: 1, label: t('settings.weekStart.mon') },
        ],
        Number(settings.weekStartsOn) === 1 ? 1 : 0,
        (value) => saveSetting({ weekStartsOn: Number(value) }),
        t('settings.weekStart'),
      ),
    ),
    weekNumberRow,
    weekModeRow,
    settingRow(t('settings.defaultCalendar'), buildDefaultCalendarSelect()),
    // 0.7.2（用户）：数据体检入口；弹窗负责列出「所属日历缺失」的记录并一键修复。
    settingRow(
      t('settings.data.check'),
      el('button', {
        class: 'btn',
        type: 'button',
        text: t('settings.data.check'),
        on: { click: () => openDataCheckDialog({ store }) },
      }),
    ),
    // 0.2.2（③）：「事件颜色（按日历/按分类）」设置项已删除——事件默认取所属
    // 日历色、可被事件级手动色覆盖，不再需要这个模式开关。
  ]);

  // 0.9.2：备份节在附件节之后（顺序：附件 → 备份）。
  // 0.9.12（P9）：备份节的值型设置也走暂存，计数进同一个「有 N 项未应用」。
  const backupSection = createBackupSection({ onStagedChange: () => refreshApplyState() });
  backupPendingCount = () => backupSection.pendingCount();

  // 0.9.1（F.4C，用户 2026-11-20）：「一般」与「标签」之间加「高级」，附件设置整体搬进来。
  // 0.9.9 P2：附件四行收进「附件」节（与备份节同一骨架：settings__section + h3 标题）。
  const attachmentSection = el('section', { class: 'settings__section' }, [
    el('h3', { class: 'settings__section-title', text: t('settings.advanced.title') }),
    adminOnlyHint,
    // 0.9.30 R55（用户 2026-11-26）：三节标题下各一行说明，附件这行写清谁能改、对谁生效。
    // 放在 adminOnlyHint 之后：「仅管理员可修改」仍是本节第一条提示，管理员态它隐藏，本行紧贴标题。
    el('p', { class: 'settings__hint', text: t('settings.advanced.attachHint') }),
    attachmentUsageRow,
    attachmentStorageRow,
    eventLimitRow,
    fileLimitRow,
    userQuotaRow,
    limitsHints,
    instanceState,
  ]);
  const advancedPage = el(
    'div',
    { class: 'settings__page', role: 'tabpanel', 'aria-labelledby': 'settings-tab-advanced', hidden: true },
    // 0.9.13（用户 2026-11-23 第 7 条）：三个顶层节固定为 附件 → 备份 → 恢复。
    [attachmentSection, backupSection.node, backupSection.recoveryNode],
  );

  /* ---- 日历页（表格，#6） ---- */

  const tableBody = el('div', { class: 'cal-table__body', role: 'table' });
  const countLabel = el('span', { class: 'cal-table__count' });
  // 0.2.9（用户 9）：这两句常驻弹窗底部（滚动容器之外）：说明文字常显，
  // 「有 N 项未应用」只在 N>0 显示；预留最小高度避免布局跳动。
  // 0.2.10（1-7）：提示与版本号同行（提示左、版本右），按钮紧随其下——不再用一条
  // 58px 高的常驻条占一行空白。「有 N 项未应用」仍只在 N>0 时出现。
  // 0.5.22（用户）：「有 N 项未应用」独占页脚上方一行，N=0 时整行
  // 不渲染、不占高度；常驻句 settings.applyHint 不再渲染（key 保留，见 i18n）。
  const pendingCountEl = el('span', { class: 'settings__pending-count', hidden: true });
  const pendingRow = el('div', { class: 'settings__pending-row', hidden: true }, [pendingCountEl]);
  const editBtn = el('button', { class: 'btn', type: 'button', text: t('settings.action.edit'), disabled: true, on: { click: () => editSelected() } });
  // 0.2.3：系统日历（我的日历/任务）不可删，按钮位改为「清空」（内容清空、日历保留）。
  // 0.2.15（D12）：编辑/删除/导出/清空四按钮统一「圆角描边」——删除与清空都是危险色
  // 文字 + 危险色描边，不再在实心/透明之间切换（描边常驻，禁用态也有框）。
  const deleteBtn = el('button', {
    class: 'btn btn--danger-outline',
    type: 'button',
    text: t('settings.action.delete'),
    disabled: true,
    on: {
      click: () => {
        const cal = selectedCalendar();
        if (cal && cal.protected) clearSelected();
        else deleteSelected();
      },
    },
  });
  const exportBtn = el('button', { class: 'btn', type: 'button', text: t('settings.action.export'), disabled: true, on: { click: () => exportSelected() } });
// 0.2.8（用户追加）：应用失败提示（role=alert，留在弹窗里）。
  const applyErrorEl = el('p', { class: 'settings__apply-error', role: 'alert', hidden: true });
  function setApplyError(message) {
    applyErrorEl.textContent = message || '';
    applyErrorEl.hidden = !message;
  }
  /** 0.4.6：回读失败/不一致时 store 抛的 code → 可读中文（不再谎报「已应用」）。 */
  function saveErrorMessage(err) {
    const code = err && err.code;
    if (code === 'settings_readback_mismatch') return t('settings.saveVerifyMismatch');
    if (code === 'settings_readback_failed') return t('settings.saveVerifyUnreadable');
    return friendlyError(err, 'settings.saveFailed');
  }
  const applyBtn = el('button', { class: 'btn btn--primary', type: 'button', text: t('settings.action.apply'), disabled: true, on: { click: () => void applyPending() } });
  const cancelBtn = el('button', { class: 'btn', type: 'button', text: t('common.cancel'), on: { click: () => requestClose() } });
  const refreshBtn = el('button', {
    class: 'icon-btn',
    type: 'button',
    'aria-label': t('settings.refresh'),
    title: t('settings.refresh'),
    // 0.6.4：`icon('refresh')` 没有对应图形（icons.js 只定义了 `sync`），
    // 窄屏取消二层裁剪后这枚按钮暴露成空白方块；改用同义的 `sync`。
    html: icon('sync', { size: 'sm' }),
    on: {
      click: () => {
        Promise.resolve(store.refreshCalendars ? store.refreshCalendars() : null)
          .then(() => {
            pending.clear();
            renderTable();
            toast(t('settings.refreshed'), { variant: 'success' });
          })
          .catch(() => toast(t('settings.refreshFailed'), { variant: 'danger' }));
      },
    },
  });

  const DAV_OPTIONS = [
    { value: 'rw', label: t('settings.davAccess.rw') },
    { value: 'ro', label: t('settings.davAccess.ro') },
    { value: 'hidden', label: t('settings.davAccess.hidden') },
  ];

  function rowState(cal, ignorePending = false) {
    const patch = ignorePending ? {} : (pending.get(cal.id) || {});
    const isSubscription = Boolean(cal.subscriptionUrl || cal.isSubscription);
    const dav = patch.davAccess !== undefined ? patch.davAccess : (cal.davAccess || 'rw');
    const kind = cal.type === 'vtodo' ? 'task' : (isSubscription ? 'subscription' : 'event');
    // 0.8.48（任务书 5.1）：合并开启时任务日历整行权限改为禁用「已合并」。
    // 暂存的合并开关立刻影响本行显示（关掉后任务日历立刻恢复原权限显示）。
    const staged = pendingSettings.tasksMerge;
    const merge = staged || (store.getSettings ? store.getSettings().tasksMerge : null);
    const mergedTask = Boolean(
      merge
      && merge.enabled === true
      && (merge.taskCalendarId || 'tasks') === 'tasks'
      && cal.id === 'tasks',
    );
    const mergeTarget = mergedTask && merge.calendarId
      ? (store.getCalendars ? store.getCalendars() : []).find((item) => item.id === merge.calendarId)
      : null;
    return {
      kind,
      visible: patch.visible !== undefined ? patch.visible : store.isCalendarVisible(cal.id),
      // 0.8.47（任务书 §三·a）：订阅日历只能「只读 / 不可见」，历史 rw 一律按 ro 显示。
      davAccess: isSubscription ? (dav === 'hidden' ? 'hidden' : 'ro') : dav,
      mergedTask,
      mergeTargetName: (mergeTarget && mergeTarget.displayName) || (merge && merge.calendarId) || '',
    };
  }

  function setPending(calId, patch) {
    // 0.8.48（任务书 5.2）：改回原值就删该行键，避免「未应用」计数虚高。
    const cal = (store.getCalendars ? store.getCalendars() : []).find((item) => item.id === calId);
    const baseline = cal ? rowState(cal, true) : {};
    const next = { ...(pending.get(calId) || {}), ...patch };
    for (const [key, value] of Object.entries(next)) {
      if (sameValue(value, baseline[key])) delete next[key];
    }
    if (Object.keys(next).length) pending.set(calId, next);
    else pending.delete(calId);
    refreshApplyState();
    updateCount();
  }

  function updateCount() {
    const calendars = store.getCalendars ? store.getCalendars() : [];
    const n = pendingCount();
    // 0.2.10（1-6）：工具条右侧「共 N 个项目」——N 是按暂存后状态仍勾选的日历数，
    // 取消/勾选暂存后立刻变化（在尚未应用时就能看到结果）。
    const visibleCount = calendars.filter((cal) => rowState(cal).visible !== false).length;
    countLabel.textContent = t('settings.countLabel', { count: visibleCount });
    pendingCountEl.textContent = n ? t('settings.unsavedCount', { count: n }) : '';
    pendingCountEl.hidden = n === 0;
    pendingRow.hidden = n === 0;
  }

  function selectRow(calId) {
    selectedCalendarId = calId;
    for (const row of tableBody.querySelectorAll('.cal-table__row')) {
      row.setAttribute('aria-selected', String(row.dataset.calendarId === calId));
    }
    const has = Boolean(calId);
    const sel = has ? selectedCalendar() : null;
    editBtn.disabled = !has;
    // 0.2.3：系统日历显示「清空」（不再灰置的删除）；普通日历显示「删除」。
    const isProtected = Boolean(sel && sel.protected);
    deleteBtn.textContent = isProtected ? t('settings.action.clear') : t('settings.action.delete');
    // 0.2.15（D12）：描边常驻（危险色），不再按「清空/删除」切换按钮形态。
    deleteBtn.disabled = !has;
    exportBtn.disabled = !has;
  }

  function selectedCalendar() {
    return (store.getCalendars ? store.getCalendars() : []).find((cal) => cal.id === selectedCalendarId) || null;
  }

  function editSelected() {
    const cal = selectedCalendar();
    if (!cal) return;
    if (onEditCalendar) return onEditCalendar(cal);
    openCalendarSettings({
      calendar: cal,
      listShares: (id) => store.listCalendarShares(id),
      onSave: (patch) =>
        Promise.resolve(store.updateCalendar(cal.id, patch)).then(
          () => toast(t('common.saved'), { variant: 'success' }),
          () => toast(t('calendar.error.save'), { variant: 'danger' }),
        ),
      // 0.8.46：订阅日历可在设置里改订阅地址并立即同步。
      onSaveUrl: (url) =>
        Promise.resolve(store.updateCalendar(cal.id, { subscriptionUrl: url }))
          .then((next) => ({ calendar: next })),
      onSyncCalendar: requestSync,
      onExport: () => exportSelected(),
    });
  }

  // 0.8.50：store 缺导出时给中文提示，不把英文堆栈弹给用户。
  function requestSync(calendarId) {
    if (typeof store.syncCalendar === 'function') return store.syncCalendar(calendarId);
    console.error('store.syncCalendar 不可用：构建产物缺少导出，请刷新页面或重装应用');
    const message = t('calendar.subscription.syncUnavailable');
    toast(message, { variant: 'danger' });
    return Promise.resolve({ ok: false, error: message });
  }

  function deleteSelected() {
    const cal = selectedCalendar();
    if (!cal || cal.protected) return;
    if (!onDeleteCalendar) return;
    // 0.2.3 阻断项修复：**不先关设置弹窗**——确认弹窗叠在设置弹窗之上；删除成功后
    // 重渲染表格，设置弹窗保持打开，用户能直接看到日历消失（此前先 closeDialog()，
    // 确认弹窗挂载/焦点恢复的时序让用户看起来像「点了没反应」）。
    onDeleteCalendar(cal, {
      onDeleted: () => {
        selectedCalendarId = '';
        renderTable();
        refreshApplyState();
      },
    });
  }

  function clearSelected() {
    const cal = selectedCalendar();
    if (!cal) return;
    if (!onClearCalendar) return;
    onClearCalendar(cal, {
      onCleared: () => {
        selectedCalendarId = '';
        renderTable();
        refreshApplyState();
      },
    });
  }

  function exportSelected() {
    const cal = selectedCalendar();
    if (!cal) return;
    closeDialog();
    if (onExportCalendar) onExportCalendar(cal);
  }

  async function applyPending() {
    const settingsPatch = { ...pendingSettings };
    const instancePatch = { ...pendingInstance };
    const hasSettings = Object.keys(settingsPatch).length > 0;
    const hasInstance = Object.keys(instancePatch).length > 0;
    const hasAi = aiPendingCount() > 0;
    if (!pending.size && !hasSettings && !hasInstance && !hasAi && backupPendingCount() === 0) return;
    const entries = [...pending.entries()];
    applyBtn.disabled = true;
    setApplyError('');
    try {
      // 0.3.2：AI 服务总开关先落库（单项请求，失败即整体失败、暂存保留可重试）。
      if (hasAi && aiPage) await aiPage.applyStaged();
      if (hasSettings) {
        await store.saveSettings(settingsPatch);
        for (const key of Object.keys(settingsPatch)) delete pendingSettings[key];
        Object.assign(settingsBaseline, settingsPatch);
      }
      // 0.9.9（P1）：实例级附件设置一次提交；失败不清暂存，弹窗不关、可重试。
      if (hasInstance) {
        const result = await putInstanceAttachmentSettings(instancePatch);
        applyInstance(
          result && result.values ? result.values : null,
          result ? result.canEdit !== false : instanceAttachment.canEdit,
        );
        for (const key of Object.keys(instancePatch)) delete pendingInstance[key];
        showLimitState('');
      }
      // 0.9.12（P9）：备份节的值型设置（范围/目标/排程/保留份数/自动/加密）一次提交。
      if (backupSection.pendingCount() > 0) await backupSection.applyStaged();
      for (const [calendarId, patch] of entries) {
        if (!Object.keys(patch).length) continue;
        await store.updateCalendar(calendarId, patch);
      }
      pending.clear();
      toast(t('settings.applied'), { variant: 'success' });
      renderTable();
      refreshApplyState();
      // 0.2.8（用户追加）：「应用」= 应用并关闭设置对话框。
      // 先清空 pending/pendingSettings 再关，保证不会触发「未应用离开确认」。
      closeDialog();
    } catch (err) {
      // 失败不关闭：保留暂存，弹窗内给中文提示，并允许重试。
      const message = saveErrorMessage(err);
      setApplyError(message);
      toast(t('settings.saveFailed'), { variant: 'danger' });
      applyBtn.disabled = false;
    }
  }

  function renderTable() {
    tableBody.replaceChildren();
    const calendars = store.getCalendars ? store.getCalendars() : [];
    tableBody.append(
      el('div', { class: 'cal-table__row cal-table__row--head', role: 'row' }, [
        el('span', { class: 'cal-table__cell cal-table__cell--name', role: 'columnheader', text: t('settings.col.name') }),
        // 0.8.47（任务书 §九）：列改为「名称 | 类型 | CalDAV 权限」，可见性只在侧栏勾选。
        el('span', { class: 'cal-table__cell cal-table__cell--kind', role: 'columnheader', text: t('settings.col.type') }),
        el('span', { class: 'cal-table__cell cal-table__cell--dav', role: 'columnheader', text: t('settings.col.davAccess') }),
      ]),
    );
    for (const cal of calendars) {
      const state = rowState(cal);
      // 0.2.10（批 1）：系统日历「不可见」禁用（默认/任务必须始终对客户端可见）；
      // 其余日历三种权限都可选。改「只读」仍允许，下方有说明。
      const isSystem = cal.id === 'default' || cal.id === 'tasks';
      const isSubscription = Boolean(cal.subscriptionUrl || cal.isSubscription);
      const davOptions = isSubscription
        ? DAV_OPTIONS.filter((opt) => opt.value !== 'rw')
        : (isSystem ? DAV_OPTIONS.filter((opt) => opt.value !== 'hidden') : DAV_OPTIONS);
      const davSelect = el('select', {
        class: 'select cal-table__dav-select',
        'aria-label': t('settings.col.davAccess'),
        ...(isSystem ? { title: t('settings.davAccess.systemHint') } : {}),
        on: { change: (e) => setPending(cal.id, { davAccess: e.target.value }) },
      }, davOptions.map((opt) => el('option', {
        value: opt.value,
        text: opt.label,
        selected: opt.value === state.davAccess,
      })));
      if (isSystem) {
        // 历史数据里若有 hidden，也不能让它被静默留在下拉里：显示为不可选占位，
        // 行下方单独给警示与「改成可读写」按钮（0.8.47 §八，不静默改数据）。
        const stale = DAV_OPTIONS.find((opt) => opt.value === 'hidden');
        if (state.davAccess === 'hidden' && stale) {
          davSelect.append(el('option', { value: 'hidden', text: stale.label, selected: true, disabled: true }));
        }
      }
      const systemHidden = isSystem && state.davAccess === 'hidden' && !state.mergedTask;
      // 合并开启：任务日历的权限不可改（客户端只看到合并集合），给禁用占位 + 一行说明。
      let davCell;
      if (state.mergedTask) {
        const mergedSelect = el('select', {
          class: 'select cal-table__dav-select',
          disabled: true,
          'aria-disabled': 'true',
          'aria-label': t('settings.col.davAccess'),
        }, [el('option', {
          value: 'merged',
          text: t('settings.davAccess.merged'),
          selected: true,
          disabled: true,
        })]);
        const api = enhanceSelect(mergedSelect);
        if (api) {
          api.trigger.disabled = true;
          api.trigger.setAttribute('aria-disabled', 'true');
        }
        davCell = el('span', {
          class: 'cal-table__cell cal-table__cell--dav cal-table__cell--merged',
          dataset: { label: t('settings.col.davAccess') },
        }, [(api && api.wrapper) || mergedSelect]);
      } else {
        davCell = el('span', {
          class: 'cal-table__cell cal-table__cell--dav',
          dataset: { label: t('settings.col.davAccess') },
        }, [enhanceSelect(davSelect)?.wrapper || davSelect]);
      }
      const row = el('div', {
        class: state.mergedTask ? 'cal-table__row cal-table__row--merged' : 'cal-table__row',
        role: 'row',
        'aria-selected': String(cal.id === selectedCalendarId),
      }, [
        el('span', { class: 'cal-table__cell cal-table__cell--name' }, [
          el('span', {
            class: `cal-select__dot${isSharedCalendar(cal) ? ' cal-select__dot--shared' : ''}`,
            style: { background: cal.colorHex || colorHex(cal.color) },
          }),
          el('button', {
            class: 'cal-table__name',
            type: 'button',
            text: cal.displayName,
            on: { click: () => selectRow(cal.id) },
          }),
        ]),
        // 0.2.3 B3：窄屏卡片式布局用 data-label 显示列名（i18n 走词典，不写死 CSS）。
        el('span', {
          class: 'cal-table__cell cal-table__cell--kind',
          dataset: { label: t('settings.col.type') },
        }, [
          el('span', {
            class: `kind-pill kind-pill--${state.kind}`,
            text: t(`calendar.kind.${state.kind}`),
          }),
        ]),
        davCell,
        ...(state.mergedTask ? [el('span', {
          class: 'cal-table__cell cal-table__dav-hint cal-table__dav-hint--row',
          text: t('settings.merge.rowHint', { calendar: state.mergeTargetName }),
        })] : []),
      ]);
      row.dataset.calendarId = cal.id;
      const selectFromRow = (e) => {
        if (e.target === davSelect || davSelect.contains(e.target)) return;
        selectRow(cal.id);
      };
      // 0.2.3：触屏/鼠标都可靠选中整行（click 在部分触屏浏览器里可能被 label/合成
      // 事件吞掉，pointerup 再兜一次；重复调用是幂等的）。
      row.addEventListener('click', selectFromRow);
      row.addEventListener('pointerup', selectFromRow);
      tableBody.append(row);
      if (systemHidden) {
        const fixBtn = el('button', {
          class: 'btn btn--ghost cal-table__warn-fix',
          type: 'button',
          text: t('settings.davAccess.systemHiddenFix'),
          on: {
            click: async (event) => {
              event.stopPropagation();
              fixBtn.disabled = true;
              try {
                await store.updateCalendar(cal.id, { davAccess: 'rw' });
                toast(t('settings.davAccess.systemHiddenFixed'), { variant: 'success' });
              } catch {
                toast(t('settings.davAccess.systemHiddenFixFailed'), { variant: 'danger' });
                fixBtn.disabled = false;
                return;
              }
              await Promise.resolve(store.refreshCalendars ? store.refreshCalendars() : null);
              pending.clear();
              renderTable();
            },
          },
        });
        tableBody.append(el('div', {
          class: 'cal-table__row cal-table__row--warn',
          role: 'row',
          dataset: { calendarId: cal.id },
        }, [
          el('span', { class: 'cal-table__cell cal-table__warn-text', text: t('settings.davAccess.systemHiddenWarn', { name: cal.displayName }) }),
          el('span', { class: 'cal-table__cell cal-table__warn-action' }, [fixBtn]),
        ]));
      }
    }
    if (!selectedCalendarId && calendars.length) selectRow(calendars[0].id);
    updateCount();
    // 0.8.48（任务书 5.2）：日历行暂存与设置暂存共用同一个计数，别只看 pending。
    refreshApplyState();
    applyBtn.disabled = pendingCount() === 0 || Boolean(mergeErrorText());
  }

  // 0.6.4（用户）：日历页签收进 CalDAV 页——表格整块搬到地址之前，
  // 不再单独占一枚页签；滚动交给 .settings__pages 一层（原页面内的第二层滚动撤掉）。
  const calendarBlock = el('div', { class: 'settings__cal-table' }, [
    // 0.2.10（1-6）：工具条常驻不滚动，右侧显示「共 N 个项目」；原来的底部
    // 「N 个项目 + 刷新」整行删除（刷新按钮并入工具条右侧），表格自己滚。
    el('div', { class: 'cal-table__toolbar' }, [
      editBtn,
      deleteBtn,
      exportBtn,
      el('div', { class: 'spacer' }),
      // 0.6.4：计数与刷新包成一组——窄屏整组换到第二行并靠右，不会出现
      // 「计数在第一行、刷新单独掉到第二行左端」的错位。
      el('div', { class: 'cal-table__meta' }, [countLabel, refreshBtn]),
    ]),
    tableBody,
    // 0.2.10（批 1）：系统日历 CalDAV 权限的边界说明（「不可见」已禁用、「只读」可写）。
    el('p', { class: 'settings__hint cal-table__dav-hint', text: t('settings.davAccess.systemHint') }),
    // 0.6.5（用户）：再补一句两套权限互相独立，紧跟在表格说明之后。
    el('p', { class: 'permission-hint', text: t('settings.davAccess.independentHint') }),
  ]);

  /* ---- 0.8.48（用户）：任务合并同步 ---- */
  // 任务日历固定是系统「任务」，不做下拉；合并目标列该用户的全部事件日历。
  const mergeDraft = { enabled: false, taskCalendarId: '', calendarId: '', ...(settings.tasksMerge || {}) };
  const mergeErrorEl = el('p', { class: 'settings__hint account-hint--danger', hidden: true });
  // 0.9.25（R24）：开关走全站唯一实现（switch-field.js），不再手写 track/thumb。
  const mergeToggleField = switchField({
    checked: mergeDraft.enabled === true,
    ariaLabel: t('settings.caldav.merge.toggle'),
    id: 'settings-merge-enabled',
    onChange: (checked) => stageMerge({ enabled: checked }),
  });
  const mergeToggle = mergeToggleField.input;
  // 外壳沿用原来的 span.switch（外层 label 已负责点击与 for 关联，避免 label 套 label）。
  const mergeSwitch = el('span', { class: 'switch' }, [...mergeToggleField.node.childNodes]);
  const mergeSelect = el('select', {
    class: 'select settings__merge-select',
    'aria-label': t('settings.caldav.merge.calendar'),
  }, []);
  // 0.7.5：与其它下拉一致，换成全站自绘 listbox（取值/change 仍走原生控件）。
  const mergeSelectApi = enhanceSelect(mergeSelect);
  const mergeSelectBox = (mergeSelectApi && mergeSelectApi.wrapper) || mergeSelect;
  // 0.9.25 R16：值列加 `settings__value`，与标签同基线（标签 padding-top 8 + 行高 20）。
  const mergeTaskName = el('span', { class: 'settings__merge-task settings__value' });
  // 0.9.22 R6：改用设置页统一网格（标签列 + 值列），与其它设置行同栏；
  // 旧的 merge 专用行/标签两个类当时无样式，标签与控件各占一行（R6 修）。
  const mergeDetail = el('div', { class: 'settings__merge-detail' }, [
    el('div', { class: 'settings__row' }, [
      el('span', { class: 'settings__label', text: t('settings.caldav.merge.taskCalendar') }),
      el('div', { class: 'settings__control' }, [mergeTaskName]),
    ]),
    el('div', { class: 'settings__row' }, [
      el('span', { class: 'settings__label', text: t('settings.caldav.merge.calendar') }),
      el('div', { class: 'settings__control' }, [mergeSelectBox]),
    ]),
  ]);

  function mergeEventCalendars() {
    const list = store && store.getCalendars ? store.getCalendars() : [];
    return list.filter((cal) => cal.type !== 'vtodo' && !cal.subscriptionUrl && !cal.isSubscription);
  }

  function refreshMergeOptions() {
    const calendars = mergeEventCalendars();
    const tasksCal = (store && store.getCalendars ? store.getCalendars() : []).find((cal) => cal.id === 'tasks');
    mergeTaskName.textContent = (tasksCal && tasksCal.displayName) || t('calendar.kind.task');
    const wanted = mergeDraft.calendarId || 'default';
    mergeSelect.textContent = '';
    for (const cal of calendars) {
      mergeSelect.append(el('option', {
        value: cal.id,
        text: cal.displayName || cal.id,
        selected: cal.id === wanted,
        // 0.9.38 R67：合并到的日历下拉同样带色点。
        dataset: { color: cal.colorHex || colorHex(cal.color) },
      }));
    }
    if (calendars.some((cal) => cal.id === wanted)) mergeDraft.calendarId = wanted;
    const legacyTaskTarget = wanted === 'tasks' || wanted === mergeDraft.taskCalendarId;
    if (!legacyTaskTarget && !calendars.some((cal) => cal.id === wanted) && calendars.length) {
      mergeDraft.calendarId = calendars[0].id;
      mergeSelect.value = calendars[0].id;
    }
    mergeSelect.disabled = !mergeDraft.enabled;
    mergeDetail.hidden = !mergeDraft.enabled;
  }

  function mergeErrorText() {
    if (!mergeDraft.enabled) return '';
    if (!mergeDraft.calendarId) return t('settings.caldav.merge.invalid');
    if (mergeDraft.calendarId === 'tasks' || mergeDraft.calendarId === mergeDraft.taskCalendarId) {
      return t('settings.caldav.merge.sameCalendar');
    }
    return '';
  }

  function renderMergeError() {
    const message = mergeErrorText();
    mergeErrorEl.textContent = message;
    mergeErrorEl.hidden = !message;
    applyBtn.disabled = pendingCount() === 0 || Boolean(message);
  }

  function stageMerge(patch) {
    Object.assign(mergeDraft, patch);
    if (mergeDraft.enabled && !mergeDraft.taskCalendarId) mergeDraft.taskCalendarId = 'tasks';
    // 下拉的显示值就是默认目标：开启时把草稿对齐，避免「未选目标」误判。
    if (mergeDraft.enabled && !mergeDraft.calendarId) mergeDraft.calendarId = mergeSelect.value || 'default';
    mergeSelect.disabled = !mergeDraft.enabled;
    mergeDetail.hidden = !mergeDraft.enabled;
    // 未开启时不清空目标：用户再次打开时沿用上次选择。
    stageSettings({ tasksMerge: { ...mergeDraft } });
    renderMergeError();
    // 合并开关影响任务日历那一行（禁用「已合并」），暂存后立刻重画表格。
    if (tableBody) renderTable();
  }

  mergeSelect.addEventListener('change', () => stageMerge({ calendarId: mergeSelect.value }));

  const mergeBlock = el('section', { class: 'settings__section settings__merge' }, [
    el('h3', { class: 'settings__section-title', text: t('settings.caldav.merge.title') }),
    // 0.9.14 §10：开关与文字同一行时套唯一写法 `settings__switch-row`
    // （`settings__merge-toggle` 只留作 JS 钩子，样式不认它）。
    el('label', { class: 'settings__merge-toggle settings__switch-row', for: 'settings-merge-enabled' }, [
      mergeSwitch,
      el('span', { text: t('settings.caldav.merge.toggle') }),
    ]),
    mergeDetail,
    el('p', { class: 'settings__hint', text: t('settings.caldav.merge.hint') }),
    mergeErrorEl,
  ]);
  refreshMergeOptions();
  renderMergeError();

  /* ---- CalDAV 账户页（0.2.2 ⑦：只保留 CalDAV 地址） ---- */

  function caldavAddress() {
    const origin = typeof location !== 'undefined' ? location.origin : '';
    if (!origin || origin === 'null') return 'http://<NAS 地址>:<端口>/';
    return `${origin}/`;
  }
  const addressInput = el('input', {
    class: 'input', type: 'text', readonly: true, value: caldavAddress(),
    'aria-label': t('settings.caldavAddress'),
  });
  addressInput.style.userSelect = 'all';
  const copyBtn = el('button', {
    class: 'btn settings__copy-btn',
    type: 'button',
    html: icon('copy', { size: 'sm' }) + `<span>${t('settings.action.copy')}</span>`,
    on: {
      click: async () => {
        try {
          if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard');
          await navigator.clipboard.writeText(addressInput.value);
          toast(t('settings.toast.copied'), { variant: 'success' });
        } catch {
          addressInput.focus();
          try { addressInput.select(); } catch { /* unsupported */ }
          toast(t('settings.copyFailed'), { variant: 'danger' });
        }
      },
    },
  });

  // 0.2.9（发布阻断）：设置 → CalDAV 账户页显示同步自检状态（读启动自愈结果 + 当前缺失）。
  const syncStatusEl = el('p', { class: 'settings__hint account-hint--sync', role: 'status' });
  // 0.6.4（用户）：诊断包从 CalDAV 页撤掉，移到「我的安全 / 安全设置」① 页的
  // 「诊断」组（`security-settings.js`）；这里不再有「导出诊断包」按钮与提示句。
  // 0.2.10（1-17）：默认日历 CalDAV 权限不是 rw 时的中文告警 + 「修复为可读写」按钮。
  const davFixHintEl = el('p', { class: 'settings__hint account-hint--warn', role: 'status', hidden: true });
  const davFixBtn = el('button', {
    class: 'btn btn--ghost',
    type: 'button',
    text: t('settings.davAccess.fix'),
    hidden: true,
    on: {
      click: async () => {
        davFixBtn.disabled = true;
        try {
          const payload = await fixCalDavDavAccess();
          const fixed = (payload && Array.isArray(payload.fixed)) ? payload.fixed : [];
          if (!fixed.length && !(payload && payload.ok)) throw new Error('fix failed');
          toast(t('settings.davAccess.fixed'), { variant: 'success' });
        } catch {
          toast(t('settings.davAccess.fixFailed'), { variant: 'danger' });
        } finally {
          davFixBtn.disabled = false;
          await refreshSyncStatus();
        }
      },
    },
  });
  function renderSyncStatus(status) {
    if (!status) {
      syncStatusEl.textContent = t('settings.reconcile.unknown');
      davFixHintEl.hidden = true;
      davFixBtn.hidden = true;
      return;
    }
    // 0.2.10：三段数字「共 N 个事件｜已同步 M｜未归属 K」。
    syncStatusEl.textContent = t('settings.reconcile.segments', {
      total: Number(status.totalEvents || 0),
      synced: Number(status.synced || 0),
      unattributed: Number(status.unattributed || 0),
    });
    // 0.2.10（1-17）：启动不静默纠正 davAccess，但自检行必须把问题摆出来，
    // 由用户点「修复为可读写」才 PATCH（审计 calendar-dav-access-fixed）。
    const dav = status.davAccess;
    const warnings = (dav && Array.isArray(dav.warnings)) ? dav.warnings : [];
    if (dav && dav.ok === false && warnings.length) {
      davFixHintEl.hidden = false;
      davFixHintEl.textContent = t('settings.davAccess.fixHint', {
        names: warnings.map((item) => item.displayName || item.calendarId).join('、'),
      });
      davFixBtn.hidden = false;
    } else {
      davFixHintEl.hidden = true;
      davFixBtn.hidden = true;
    }
  }
  async function refreshSyncStatus() {
    syncStatusEl.textContent = t('settings.reconcile.checking');
    renderSyncStatus(await getCalDavSyncStatus());
  }

  const accountPage = el('div', { class: 'settings__page', role: 'tabpanel', 'aria-labelledby': 'settings-tab-account', hidden: true }, [
    // 0.6.4（用户）：「日历」页签删除，原日历表格整块搬到 CalDAV 页最上面。
    calendarBlock,
    // 0.8.48（用户）：任务合并同步（表格之后、CalDAV 地址之前）。
    mergeBlock,
    // 0.2.2（⑦）：显示名 / 改密 / 登录状态已移到账号菜单的「账号与安全」对话框。
    // 0.6.4：页首头像与显示名小块删除（用户「头像不需要」），页内直接从日历设置开始。
    el('section', { class: 'settings__section' }, [
      el('h3', { class: 'settings__section-title', text: t('settings.caldavAddress') }),
      el('div', { class: 'settings__inline' }, [addressInput, copyBtn]),
      el('p', { class: 'settings__hint', text: t('settings.caldavHint') }),
      // 0.2.3：地址下方固定一句 HTTPS 安全提示（12px、--text-3，无图标/弹窗）。
      el('p', { class: 'settings__hint account-hint--security', text: t('settings.footer.security') }),
      // 0.2.9（发布阻断）：同步自检状态（0.2.10 起为「共 N 个事件｜已同步 M｜未归属 K」）。
      syncStatusEl,
      // 0.2.10（1-17）：davAccess 告警 + 修复按钮（仅检测到非 rw 时显示）。
      davFixHintEl,
      el('div', { class: 'settings__inline' }, [davFixBtn]),
    ]),
    // 0.2.15（D2）：设置页**不再**提供任何「安全设置 / 两步验证」入口——
    // 用户口径是「设置里的安全设置可以删除了」，0.2.13 的 TOTP、专用密码、锁定、
    // 白名单、审计等后端能力全部保留（接口不变、不影响登录/DAV），只是从界面撤掉。
    // 0.2.19（D4）：设置页不再放「账号管理」按钮——账号管理的唯一入口是头像菜单。
    // 0.2.20（E13）：连「管理员 / 只有管理员可见。」这个**空区块**也删掉（用户：
    // 页面空空的没有意义），管理员入口只剩头像菜单。
  ]);

  /* ---- 页签 ---- */

  // 0.3.0（P4）：第 4 个页签是「AI」——页签下标题才是「AI 接入」（规范 §1.1）。
  // 0.3.2：AI 页的服务总开关走「暂存 → 应用」，改动时通知这里刷新页脚按钮状态。
  // 0.6.13：页面壳先挂在这里，切到「AI」时才载入真实模块并替换进去。
  // 0.6.13：模块载入前这里先放骨架，所以外壳只负责显隐与 aria；真正的
  // `.settings__page.ai-page` 由 ai-settings.js 建，挂进来后单独取消 hidden。
  const aiPageHost = el('div', {
    class: 'settings__page settings__page-host',
    role: 'tabpanel',
    'aria-labelledby': 'settings-tab-ai',
    hidden: true,
  });

  /** 静态骨架：与安全模块同一套 `.security-skeleton` 样式，只占位、不含内容。 */
  function aiSkeleton() {
    const widths = ['100%', '70%', '40%', '100%', '70%', '40%'];
    return el('div', {
      class: 'security-skeleton settings-skeleton',
      'aria-hidden': 'true',
    }, widths.map((width) => el('span', { class: 'security-skeleton__bar', style: { width } })));
  }

  function showAiFailure() {
    const retry = el('button', {
      class: 'btn btn--primary',
      type: 'button',
      text: t('common.retry'),
      on: { click: () => { void ensureAiPage(); } },
    });
    aiPageHost.replaceChildren(
      el('p', { class: 'security-error', role: 'alert', text: t('settings.ai.loadFailed') }),
      el('div', { class: 'security-actions' }, [retry]),
    );
    retry.focus();
  }

  /** 首次切到「AI」页时载入模块；之后复用同一个实例。 */
  function ensureAiPage() {
    if (aiPage) return Promise.resolve(aiPage);
    if (aiLoadPromise) return aiLoadPromise;
    aiPageHost.setAttribute('aria-busy', 'true');
    aiPageHost.replaceChildren(aiSkeleton());
    aiLoadPromise = import('./ai-settings.js')
      .then(({ createAiSettingsPage }) => {
        const page = createAiSettingsPage({
          user,
          store,
          onStagedChange: () => refreshApplyState(),
        });
        aiPage = page;
        aiPageHost.removeAttribute('aria-busy');
        // 模块自建的根节点原本是「页签页」（自带 hidden / role）；外壳已经是页签页，
        // 直接把它的子节点搬进来，避免出现两层 `.settings__page`（外层不会继承内层的
        // hidden，测试与读屏都会看到错误的层级）。
        aiPageHost.classList.add('ai-page');
        aiPageHost.replaceChildren(...Array.from(page.page.childNodes));
        aiPendingCount = () => page.pendingCount();
        refreshApplyState();
        return page;
      })
      .catch(() => {
        aiLoadPromise = null;
        aiPageHost.removeAttribute('aria-busy');
        showAiFailure();
        return null;
      });
    return aiLoadPromise;
  }

  const tagsView = createTagsPage({ store, toast });
  void loadInstanceSettings();
  void loadFolderAuthState();
  // 0.9.18 N6：别的会话可能正在迁移；打开设置页先把「迁移中」状态接上。
  void refreshMigrationStatus();

  const tabs = [
    { id: 'general', label: t('settings.tab.general'), page: generalPage },
    // 0.9.1（F.4C，用户 2026-11-20）：附件设置搬进「高级」，位置固定在「一般」之后、「标签」之前。
    { id: 'advanced', label: t('settings.tab.advanced'), page: advancedPage },
    // 0.7.0（用户）：标签独占第 2 页签，位置固定在「一般」之后、「CalDAV」之前。
    { id: 'tags', label: t('settings.tab.tags'), page: tagsView.page },
    // 0.6.4（用户）：「日历」页签收进 CalDAV——页签由 5 枚回到 4 枚。
    { id: 'account', label: t('settings.tab.account'), page: accountPage },
    { id: 'ai', label: t('settings.tab.ai'), page: aiPageHost },
    // 0.6.2：桌面卡片改为跟随 App 登录态，不再单独发令牌 —— 设置里的「卡片」页签随之删除。
    // 0.6.15（用户）：快捷键页签搬到头像菜单（「我的安全」与「立即同步」之间），
    // 设置退回三页签：一般 / CalDAV / AI。
  ];
  const tabbar = el('div', { class: 'segmented settings__tabs', role: 'tablist', 'aria-label': t('settings.title') });
  const tabButtons = tabs.map((tabDef) => {
    const btn = el('button', {
      type: 'button',
      role: 'tab',
      id: `settings-tab-${tabDef.id}`,
      'aria-selected': 'false',
      'aria-controls': `settings-page-${tabDef.id}`,
      tabindex: '-1',
      text: tabDef.label,
      on: { click: () => selectTab(tabDef.id) },
    });
    // 0.6.0：可见文案收短时，读屏仍要念全称。
    if (tabDef.ariaLabel) btn.setAttribute('aria-label', tabDef.ariaLabel);
    tabbar.append(btn);
    return btn;
  });

  function selectTab(id) {
    const index = tabs.findIndex((tabDef) => tabDef.id === id);
    tabs.forEach((tabDef, i) => {
      const active = i === index;
      tabDef.page.hidden = !active;
      tabDef.page.id = `settings-page-${tabDef.id}`;
      tabButtons[i].setAttribute('aria-selected', String(active));
      tabButtons[i].tabIndex = active ? 0 : -1;
      if (tabDef.id === 'account' && active) renderTable();
      // 0.7.0：标签数量可能在别处（新建/删除日程）变过，每次切入重读一次。
      if (tabDef.id === 'tags' && active) void tagsView.refresh();
      // 0.9.1（F.4C）：附件设置是实例级的，可能被别的管理员改过，每次切入重读。
      if (tabDef.id === 'advanced' && active) {
        void loadInstanceSettings();
        backupSection.load();
      }
      // AI 页每次切入都重新拉一次（服务开关/凭据/提案都可能被其它会话改过）。
      // 0.3.7：列表拉完再补一次红点计数——用户可能正好停在 AI 页看着队列，
      // 受理/驳回后这里也要跟着灭掉（ai-settings.js 里已经直接刷过一次）。
      if (tabDef.id === 'ai' && active) {
        void ensureAiPage().then((page) => {
          if (!page) return;
          return Promise.resolve(page.refresh())
            .then(() => {
              // 0.6.13：懒加载页的「数据就绪」标记；骨架与会等它，不按首块出现判断。
              aiPageHost.dataset.loaded = 'true';
              refreshAiBadge();
            })
            .catch(() => {});
        });
      }
    });
    if (tabButtons[index]) {
      tabButtons[index].focus();
      // 0.9.1（F.4C）：窄屏页签条横向滚动，选中项滚进可视区（桌面不滚）。
      if (typeof tabButtons[index].scrollIntoView === 'function') {
        tabButtons[index].scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
  }
  tabbar.addEventListener('keydown', (e) => {
    const i = tabButtons.indexOf(document.activeElement);
    if (i < 0) return;
    let next = i;
    if (e.key === 'ArrowRight') next = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else return;
    e.preventDefault();
    selectTab(tabs[next].id);
  });

  /* ---- 未应用离开确认 ---- */

  function askDiscard() {
    if (confirmOpen) return;
    confirmOpen = true;
    let dismiss = null;
    const finish = (discard) => {
      if (!confirmOpen) return;
      confirmOpen = false;
      if (dismiss) dismiss();
      if (discard) {
        if (aiPage) aiPage.discardStaged();
        backupSection.discardStaged();
        pending.clear();
        discardInstanceStaged();
        closeDialog();
      }
    };
    const confirmDialog = el('div', {
      class: 'modal settings-confirm',
      role: 'alertdialog',
      'aria-modal': 'true',
      'aria-labelledby': 'settings-discard-title',
    }, [
      el('div', { class: 'modal__head' }, [
        el('h2', { class: 'modal__title', id: 'settings-discard-title', text: t('settings.discardTitle') }),
      ]),
      el('div', { class: 'modal__body' }, [el('p', { class: 'settings__hint', text: t('settings.discardText') })]),
      el('div', { class: 'modal__foot' }, [
        el('div', { class: 'spacer' }),
        el('button', { class: 'btn', type: 'button', text: t('settings.keepEditing'), on: { click: () => finish(false) } }),
        el('button', { class: 'btn btn--danger-solid', type: 'button', text: t('settings.discardLeave'), on: { click: () => finish(true) } }),
      ]),
    ]);
    dismiss = mountDialog(confirmDialog);
  }

  function requestClose() {
    if (pendingCount()) return askDiscard();
    closeDialog();
  }

  // 0.2.24（I3）：页脚只留**一行**版本号，而且这行显示的是**前端自己的版本**
  // （构建期写进 index.html 的 `<meta name="fncal-version">`）——旧资源就显示旧版本，
  // 一行字同时满足「不加新的指纹行」（用户 「不要这行」）与版本自证。
  // 后端 `/api/version` 仍会取一次，但只用来判断「是否需要刷新」：两边不一致就在
  // 这行后面补「· 需刷新」，刷新后自然消失；不弹窗、不加第二行。
  const versionEl = el('span', { class: 'settings__version' });
  const frontendVersion = getFrontendVersion();
  function setVersion(v) {
    versionEl.textContent = v ? t('settings.version', { version: v }) : 'FnCal';
  }
  setVersion(frontendVersion || version || '');
  getAppVersion().then((backendVersion) => {
    if (!frontendVersion || !backendVersion) return;
    if (backendVersion === frontendVersion) return;
    versionEl.textContent = `${t('settings.version', { version: frontendVersion })}${t('settings.needReload')}`;
  });

  // 0.2.44：页脚再补一行「开发者 / 项目介绍」——fnOS 应用中心里的 maintainer / distributor
  // 仍指向仓库（另一处在 code/fnos/manifest）；界面这一行指向 GitHub Pages 的项目介绍页
  // （0.6.9 用户要求：让用户看介绍，而不是看代码）。
  const INTRO_URL = 'https://paulcai1593.github.io/FnCal/';
  const aboutMeta = el('div', { class: 'settings__about-meta' }, [
    el('span', { text: t('settings.about.developer', { name: 'PaulCAI1593' }) }),
    el('span', { class: 'settings__about-dot', 'aria-hidden': 'true', text: '·' }),
    el('a', {
      class: 'settings__repo',
      href: INTRO_URL,
      target: '_blank',
      rel: 'noopener noreferrer',
      text: t('settings.about.repository'),
      'aria-label': t('settings.about.repositoryAria'),
    }),
  ]);

  dialog = el('div', {
    class: 'modal account-modal settings-modal',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'settings-title',
  }, [
    el('div', { class: 'modal__head' }, [
      el('h2', { class: 'modal__title', id: 'settings-title', text: t('settings.title') }),
      el('button', {
        class: 'icon-btn',
        type: 'button',
        'aria-label': t('common.close'),
        html: icon('close'),
        on: { click: () => requestClose() },
      }),
    ]),
    el('div', { class: 'modal__body settings__body' }, [
      tabbar,
      el('div', { class: 'settings__pages' }, [generalPage, advancedPage, tagsView.page, accountPage, aiPageHost]),
    ]),
    // 0.5.22（用户）：页脚收成「按钮行 + 左侧两行小块」。
    // 上面一行只放「有 N 项未应用」（N=0 时整行不渲染）；按钮行左侧小块两行：
    // 「FnCal <版本>」/「开发者 PaulCAI1593 · 项目介绍」，总高 = 同一行按钮的实际渲染高
    // （精确指针 36px、触屏 44px），两行行高各取按钮高的一半；窄屏整块换到按钮上方。
    // 0.2.8（用户追加）：应用失败时留在弹窗内给中文错误（不只是 toast）。
    el('div', { class: 'settings__foot' }, [
      pendingRow,
      el('div', { class: 'modal__foot settings__actions' }, [
        applyErrorEl,
        el('div', { class: 'settings__foot-meta' }, [versionEl, aboutMeta]),
        el('div', { class: 'spacer' }),
        cancelBtn,
        applyBtn,
      ]),
    ]),
  ]);

  function onEscGuard(e) {
    if (confirmOpen) return;
    if (e.key === 'Escape' && pendingCount()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      askDiscard();
    }
  }
  document.addEventListener('keydown', onEscGuard, true);
  const removeEscGuard = () => document.removeEventListener('keydown', onEscGuard, true);
  // 0.4.8（规范 M18 §5）：AI 页签红点的订阅已随红点删除；关窗只撤 Esc 守卫。
  closeDialog = mountDialog(dialog, () => {
    removeEscGuard();
  });
  selectTab(tab);
  // 0.6.4：日历表格并入 CalDAV 页后没有「切到日历页才渲染」的时机，开窗先建一次；
  // 切到 CalDAV 页时 selectTab 会再建一次（store 可能已被其它入口刷新）。
  // 没有 store 的调用方（只测版式/页脚的用例）跳过，避免开窗即抛错。
  if (store) renderTable();
  void refreshSyncStatus();
  return { dialog, close: closeDialog };
}

/** 0.2.2（⑦）：账号与安全对话框（显示名 / 修改密码 / 登录状态）。
 *  由头像菜单的「账号与安全」打开；显示名与登录状态从设置页搬家而来。 */
export function openAccountSecurityDialog({ user, onSignOut, onSignOutAll, onNameSaved } = {}) {
  let dialog = null;
  let closeDialog = () => {};

  const displayNameInput = el('input', {
    class: 'input',
    type: 'text',
    value: (user && (user.displayName || user.username)) || '',
    maxlength: '50',
    'aria-label': t('settings.displayName'),
    autocomplete: 'nickname',
  });
  const saveNameBtn = el('button', {
    class: 'btn',
    type: 'button',
    text: t('settings.action.saveName'),
    on: {
      click: async () => {
        const name = displayNameInput.value.trim().slice(0, 50);
        if (!name) return displayNameInput.focus();
        saveNameBtn.disabled = true;
        try {
          await updateProfile(name);
          if (user) user.displayName = name;
          // 0.6.4：账号与安全页首的头像 / 显示名小块删除（用户「头像不需要」），
          // 保存后不再回写页首节点；输入框保留新值即是最新状态。
          toast(t('settings.toast.nameSaved'), { variant: 'success' });
          if (typeof onNameSaved === 'function') onNameSaved(name);
        } catch (err) {
          toast((err && err.message) || t('settings.error.nameFailed'), { variant: 'danger' });
        } finally {
          saveNameBtn.disabled = false;
        }
      },
    },
  });

  const errorEl = el('p', { class: 'account-form__status', role: 'alert', 'aria-live': 'polite' });
  errorEl.style.display = 'none';
  const makePasswordInput = (name, label) =>
    el('input', {
      class: 'input',
      type: 'password',
      name,
      autocomplete: name.includes('current') ? 'current-password' : 'new-password',
      'aria-label': label,
    });
  const oldInput = makePasswordInput('current-password', t('account.currentPassword'));
  const newInput = makePasswordInput('new-password', t('account.newPassword'));
  const confirmInput = makePasswordInput('confirm-password', t('account.confirmPassword'));
  const submitBtn = el('button', { class: 'btn btn--primary', type: 'submit', text: t('account.action.changePassword') });
  let busy = false;
  function setStatus(message, variant = '') {
    errorEl.textContent = message || '';
    errorEl.dataset.variant = variant;
    errorEl.style.display = message ? '' : 'none';
  }
  function setBusy(value) {
    busy = value;
    submitBtn.disabled = value;
    oldInput.disabled = value;
    newInput.disabled = value;
    confirmInput.disabled = value;
  }
  const passwordForm = el('form', { class: 'account-form', novalidate: true }, [
    field(t('account.currentPassword'), oldInput),
    field(t('account.newPassword'), newInput),
    field(t('account.confirmPassword'), confirmInput),
    errorEl,
    el('div', { class: 'account-form__actions' }, [submitBtn]),
  ]);
  passwordForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (busy) return;
    const oldPassword = oldInput.value;
    const newPassword = newInput.value;
    const confirmPassword = confirmInput.value;
    if (!oldPassword) return setStatus(t('account.error.oldRequired'), 'danger');
    if (!newPassword) return setStatus(t('account.error.newRequired'), 'danger');
    if (newPassword.length < MIN_PASSWORD_LENGTH) return setStatus(t('account.error.weak'), 'danger');
    if (newPassword !== confirmPassword) return setStatus(t('account.error.mismatch'), 'danger');
    if (newPassword === oldPassword) return setStatus(t('account.error.same'), 'danger');
    setStatus('');
    setBusy(true);
    try {
      await changePassword(oldPassword, newPassword);
      oldInput.value = '';
      newInput.value = '';
      confirmInput.value = '';
      setStatus(t('account.status.passwordChanged'), 'success');
      toast(t('account.toast.passwordChanged'), { variant: 'success' });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setStatus(t('account.error.old'), 'danger');
      else setStatus((err && err.message) || t('account.error.changeFailed'), 'danger');
    } finally {
      setBusy(false);
    }
  });

  function handleSignOut() {
    closeDialog();
    if (typeof onSignOut === 'function') onSignOut();
  }
  async function handleSignOutAll() {
    const btn = dialog.querySelector('[data-action="sign-out-all"]');
    if (btn) btn.disabled = true;
    try {
      await logoutAll();
      closeDialog();
      if (typeof onSignOutAll === 'function') onSignOutAll();
    } catch (err) {
      setStatus((err && err.message) || t('account.error.signOutAllFailed'), 'danger');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  dialog = el('div', {
    class: 'modal account-modal settings-modal account-security',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'account-security-title',
  }, [
    el('div', { class: 'modal__head' }, [
      el('h2', { class: 'modal__title', id: 'account-security-title', text: t('account.security.title') }),
      el('button', {
        class: 'icon-btn',
        type: 'button',
        'aria-label': t('common.close'),
        html: icon('close'),
        on: { click: () => closeDialog() },
      }),
    ]),
    el('div', { class: 'modal__body settings__body' }, [
      // 0.6.4：页首头像 / 显示名小块删除（两处 `.settings__account` 都撤掉，DOM 里不再有）。
      el('section', { class: 'settings__section' }, [
        el('h3', { class: 'settings__section-title', text: t('settings.displayName') }),
        el('div', { class: 'settings__inline' }, [displayNameInput, saveNameBtn]),
        el('p', { class: 'settings__hint', text: t('settings.displayNameHint') }),
      ]),
      el('section', { class: 'settings__section' }, [
        el('h3', { class: 'settings__section-title', text: t('account.section.password') }),
        passwordForm,
      ]),
      el('section', { class: 'settings__section' }, [
        el('h3', { class: 'settings__section-title', text: t('account.section.session') }),
        el('div', { class: 'account-actions' }, [
          el('button', {
            class: 'btn',
            type: 'button',
            html: icon('logout', { size: 'sm' }) + `<span>${t('account.action.signOut')}</span>`,
            on: { click: handleSignOut },
          }),
          el('button', {
            class: 'btn',
            type: 'button',
            dataset: { action: 'sign-out-all' },
            html: icon('logout', { size: 'sm' }) + `<span>${t('account.action.signOutAll')}</span>`,
            on: { click: () => void handleSignOutAll() },
          }),
        ]),
        el('p', { class: 'settings__hint', text: t('account.hint.signOutAll') }),
      ]),
    ]),
  ]);
  closeDialog = mountDialog(dialog);
  return { dialog, close: () => closeDialog() };
}
