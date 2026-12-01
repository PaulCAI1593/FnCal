// 0.9.2（任务书 §三）：设置 → 高级 → 备份。
//
// 按用户备份：所有登录用户都能配置、测试、立即备份、恢复自己的数据；
// 与上一节「附件」不同，那一节只有管理员可改。
//
// 包内容三选：我的设置 / 我的日程 / 我的附件（默认关）；关联文件夹永不备份。

import { el } from './dom.js';
import { switchInput as switchInputField, switchNode } from './switch-field.js';
import { icon } from './icons.js';
import { toast } from './toast.js';
import { friendlyError } from './error-text.js';
import { createTimeField } from './time-field.js';
import { settingsFileField } from './file-field.js';
import { openFolderBrowser } from './folder-browser.js';
import { NUMBER_CLASS, numberInput } from './number-field.js';
import { enhanceSelect } from './select-listbox.js';
import { createProbeButton } from './probe-button.js';
import { segmentedControl } from './segmented-control.js';
import { t } from '../i18n/index.js';
import {
  getBackupSettings,
  putBackupSettings,
  testBackupDestination,
  runBackup,
  getBackupStatus,
  listBackupFiles,
  restoreBackupFile,
  restoreBackupUpload,
} from './api-client.js';

// 0.9.34 R58：备份列表一页 50 条；有 hasMore 时底部给「加载更多」。
const BACKUP_FILES_PAGE = 50;

const DESTINATIONS = [
  { value: 'local', label: 'settings.advanced.backup.dest.local', short: 'settings.advanced.backup.dest.local.short' },
  { value: 'nas', label: 'settings.advanced.backup.dest.nas', short: 'settings.advanced.backup.dest.nas.short' },
  { value: 'webdav', label: 'settings.advanced.backup.dest.webdav' },
  { value: 's3', label: 'settings.advanced.backup.dest.s3' },
];

const SCHEDULES = [
  { value: 'daily', label: 'settings.advanced.backup.schedule.daily' },
  { value: 'weekly', label: 'settings.advanced.backup.schedule.weekly' },
  { value: 'everyNDays', label: 'settings.advanced.backup.schedule.everyNDays' },
  // 0.9.25 R19：每月——按保存设置那天的日号在每月同一时刻跑；当月没有该日回落月末。
  { value: 'monthly', label: 'settings.advanced.backup.schedule.monthly' },
];

const WEEKDAYS = [
  [1, '周一'],
  [2, '周二'],
  [3, '周三'],
  [4, '周四'],
  [5, '周五'],
  [6, '周六'],
  [7, '周日'],
];

function section(title, children) {
  return el('div', { class: 'settings__section settings__section--sub' }, [
    // 0.9.16（B2 规格 §2.4 / §7-2）：子节标题降到行标签档（--fs-base/600/--text-2），
    // 层级靠「有无线 + 大项标题 --fs-md」区分，不再与父级同款。
    el('h3', { class: 'settings__section-title settings__section-title--sub', text: title }),
    ...children,
  ]);
}

// 0.9.16（B2）：备份域的勾选框统一成开关。开关本体用现成 `.switch`（40×24，base.css），
// 行仍是设置页网格：标签列 + 值列；值列左起排开关，与 0.9.12 §10 的同行写法同一套。
function switchInput(checked, onChange, ariaLabel) {
  return switchInputField({ checked, ariaLabel, onChange });
}

function switchOf(input) {
  return switchNode(input);
}

function switchRow(label, input) {
  return el('div', { class: 'settings__row' }, [
    el('span', { class: 'settings__label', text: label }),
    el('div', { class: 'settings__control settings__switch-row settings__switch-row__control' }, [
      switchOf(input),
    ]),
  ]);
}

// 0.9.9 §4：备份行改走 settings__row（标签列 + 控件列），不再自带一套 96px 排版。
function inputRow(label, control) {
  return el('div', { class: 'settings__row' }, [
    el('span', { class: 'settings__label', text: label }),
    el('div', { class: 'settings__control' }, [control]),
  ]);
}

function textInput(value, { type = 'text', placeholder = '', onCommit, ariaLabel = '', extraClass = '', min, max, step } = {}) {
  if (type === 'number') {
    const numeric = numberInput({
      class: extraClass ? `input ${extraClass}` : NUMBER_CLASS,
      value: value == null ? '' : String(value),
      placeholder,
      'aria-label': ariaLabel || placeholder,
      min,
      max,
      step,
    });
    numeric.addEventListener('change', () => onCommit(numeric.value));
    return numeric;
  }
  const node = el('input', {
    class: extraClass ? `input ${extraClass}` : 'input',
    type,
    value: value == null ? '' : String(value),
    placeholder,
    'aria-label': ariaLabel || placeholder,
    min,
    max,
    step,
  });
  node.addEventListener('change', () => onCommit(node.value));
  return node;
}

function selectBox(options, value, onChange, ariaLabel) {
  const node = el('select', { class: 'input select', 'aria-label': ariaLabel });
  for (const item of options) {
    node.append(el('option', { value: String(item.value), text: item.label }));
  }
  node.value = String(value);
  node.addEventListener('change', () => onChange(node.value));
  // 0.9.25 R21：备份页的下拉统一走全站自绘 listbox（select-listbox.js）。
  // 原生 select 仍是取值与事件源，只是不显示；调用点用返回元素的 `.select`
  // 读/写值，改完值调 `.listbox.sync()` 同步触发器文字。
  const api = enhanceSelect(node);
  const field = api ? api.wrapper : node;
  field.select = node;
  field.listbox = api;
  return field;
}

/**
 * 备份设置节。返回 `{ node, load, pendingCount, applyStaged, discardStaged }`；
 * 切到「高级」页时调 `load()`。
 *
 * 0.9.12（P9）：值型设置一律进暂存，点外壳的「应用」时一次提交（与 P1 实例级附件、
 * AI 页同一套）；动作按钮（测试连接、立即备份、恢复、下载）保持即时。
 * `onStagedChange` 用于让外壳刷新「有 N 项未应用」计数。
 */
export function createBackupSection({ onStagedChange } = {}) {
  const state = {
    settings: null,
    /** 0.9.12（P9）：暂存 patch（未写盘）。`settings` 始终是磁盘真值。 */
    pending: {},
    status: {},
    files: [],
    // 0.9.34 R58：备份列表分页（默认一页 50 条，有 hasMore 才给「加载更多」）。
    filesTotal: 0,
    filesHasMore: false,
    filesLoading: false,
    canEdit: true,
    pollTimer: null,
    testOk: false,
    /** 0.9.17 D4：GET 回来 repaired=true（存量三项全关已回落默认）时为真。 */
    scopeRepaired: false,
  };

  const scopeSettingsInput = switchInput(true, (on) =>
    commit({ scope: { ...state.settings.scope, settings: on } }), t('settings.advanced.backup.scope.settings'));
  const scopeCalendarsInput = switchInput(true, (on) =>
    commit({ scope: { ...state.settings.scope, calendars: on } }), t('settings.advanced.backup.scope.calendars'));
  const scopeAttachmentsInput = switchInput(false, (on) =>
    commit({ scope: { ...state.settings.scope, attachments: on } }), t('settings.advanced.backup.scope.attachments'));
  const scopeSettings = switchRow(t('settings.advanced.backup.scope.settings'), scopeSettingsInput);
  const scopeCalendars = switchRow(t('settings.advanced.backup.scope.calendars'), scopeCalendarsInput);
  const scopeAttachments = switchRow(t('settings.advanced.backup.scope.attachments'), scopeAttachmentsInput);
  const scopeRepairedHint = el('p', { class: 'settings__hint', text: t('settings.advanced.backup.scopeRepaired'), hidden: true });

  // 0.9.26 R30：分段控件改走共用件（src/js/segmented-control.js）。
  // 窄屏 ≤360px 只显示短文案（应用 / NAS），完整文案挂在按钮 aria-label 上。
  const destSeg = segmentedControl({
    ariaLabel: t('settings.advanced.backup.destination'),
    role: 'group',
    items: DESTINATIONS.map((item) => ({
      value: item.value,
      label: t(item.label),
      short: item.short ? t(item.short) : undefined,
      data: { 'data-kind': item.value },
    })),
    onPick: (value) => chooseDestination(value),
  });

  // 0.9.25 R17：NAS 路径不再手打，改「只读输入框 + 选择 NAS 文件夹」按钮，
  // 文件夹浏览器是站点自绘（folder-browser.js），符合「新增控件不用原生外观」规则。
  // 0.9.25 R18：服务端只认 root（app/lib/backup-settings.mjs 的 normalizeDestination），
  // 旧代码发 path 会被归一化成空串，保存后变成「非绝对路径」误报。
  const nasPathInput = el('input', {
    class: 'input',
    type: 'text',
    readonly: true,
    placeholder: '/vol1/备份/FnCal',
    'aria-label': t('settings.advanced.backup.dest.nasPath'),
  });
  const nasPathPick = el('button', {
    class: 'btn',
    type: 'button',
    text: t('settings.attachmentStorage.pick'),
    on: {
      click: () =>
        openFolderBrowser({
          mode: 'pick',
          path: nasPathInput.value || '',
          title: t('settings.attachmentStorage.pick'),
          onPick: (picked) => {
            const root = String(picked || '').trim();
            if (!root) return;
            // 选中只写暂存；点「应用」才提交，取消不动原值。
            nasPathInput.value = root;
            void commit({ destination: { ...state.settings.destination, kind: 'nas', root } });
          },
        }),
    },
  });
  const webdavUrlInput = textInput('', {
    placeholder: 'https://dav.example.com/fncal/',
    ariaLabel: t('settings.advanced.backup.dest.webdavUrl'),
    onCommit: (value) => commit({ destination: { ...state.settings.destination, kind: 'webdav', url: value.trim() } }),
  });
  const webdavUserInput = textInput('', {
    ariaLabel: t('settings.advanced.backup.dest.webdavUser'),
    onCommit: (value) => commit({ destination: { ...state.settings.destination, kind: 'webdav', username: value.trim() } }),
  });
  const webdavPasswordInput = textInput('', {
    type: 'password',
    ariaLabel: t('settings.advanced.backup.dest.webdavPassword'),
    onCommit: (value) => {
      if (!value) return;
      void commit({ destination: { ...state.settings.destination, kind: 'webdav', password: value } });
      webdavPasswordInput.value = '';
    },
  });
  const s3EndpointInput = textInput('', {
    placeholder: 'https://s3.example.com',
    ariaLabel: t('settings.advanced.backup.dest.s3Endpoint'),
    onCommit: (value) => commit({ destination: { ...state.settings.destination, kind: 's3', endpoint: value.trim() } }),
  });
  const s3BucketInput = textInput('', {
    ariaLabel: t('settings.advanced.backup.dest.s3Bucket'),
    onCommit: (value) => commit({ destination: { ...state.settings.destination, kind: 's3', bucket: value.trim() } }),
  });
  const s3AccessInput = textInput('', {
    ariaLabel: t('settings.advanced.backup.dest.s3AccessKey'),
    onCommit: (value) => commit({ destination: { ...state.settings.destination, kind: 's3', accessKeyId: value.trim() } }),
  });
  const s3SecretInput = textInput('', {
    type: 'password',
    ariaLabel: t('settings.advanced.backup.dest.s3Secret'),
    onCommit: (value) => {
      if (!value) return;
      void commit({ destination: { ...state.settings.destination, kind: 's3', secretAccessKey: value } });
      s3SecretInput.value = '';
    },
  });
  const s3RegionInput = textInput('us-east-1', {
    ariaLabel: t('settings.advanced.backup.dest.s3Region'),
    onCommit: (value) => commit({ destination: { ...state.settings.destination, kind: 's3', region: value.trim() || 'us-east-1' } }),
  });
  const s3PrefixInput = textInput('', {
    ariaLabel: t('settings.advanced.backup.dest.s3Prefix'),
    onCommit: (value) => commit({ destination: { ...state.settings.destination, kind: 's3', prefix: value.trim() } }),
  });

  const nasBox = el('div', { class: 'settings__stack' }, [
    inputRow(t('settings.advanced.backup.dest.nasPath'), el('div', { class: 'folder-field__row' }, [nasPathInput, nasPathPick])),
    el('p', { class: 'settings__hint', text: t('settings.advanced.backup.dest.nasHint') }),
  ]);
  const webdavBox = el('div', { class: 'settings__stack' }, [
    inputRow(t('settings.advanced.backup.dest.webdavUrl'), webdavUrlInput),
    inputRow(t('settings.advanced.backup.dest.webdavUser'), webdavUserInput),
    inputRow(t('settings.advanced.backup.dest.webdavPassword'), webdavPasswordInput),
  ]);
  const s3Box = el('div', { class: 'settings__stack' }, [
    inputRow(t('settings.advanced.backup.dest.s3Endpoint'), s3EndpointInput),
    inputRow(t('settings.advanced.backup.dest.s3Bucket'), s3BucketInput),
    inputRow(t('settings.advanced.backup.dest.s3AccessKey'), s3AccessInput),
    inputRow(t('settings.advanced.backup.dest.s3Secret'), s3SecretInput),
    inputRow(t('settings.advanced.backup.dest.s3Region'), s3RegionInput),
    inputRow(t('settings.advanced.backup.dest.s3Prefix'), s3PrefixInput),
  ]);

  // 0.9.26 R26：三态「测试写入」按钮与附件那行同一份共用件；作用于当前选中的整个目标配置，
  // 四个目标类型共用一个按钮。结果只由按钮表达，下面不再有结论行。
  const testButton = createProbeButton({
    label: t('settings.advanced.backup.probe'),
    busyLabel: t('settings.advanced.backup.probeBusy'),
    okLabel: t('settings.advanced.backup.probeOk'),
    failLabel: t('settings.advanced.backup.probeFail'),
    run: () => probeDestination(),
    onFail: (message) => {
      if (message) toast(message, { variant: 'danger' });
    },
  });

  const autoToggle = switchInput(false, (on) => void toggleAuto(on), t('settings.advanced.backup.auto'));
  const autoRow = switchRow(t('settings.advanced.backup.auto'), autoToggle);

  // 0.9.6：可选口令加密（口令只用于派生密钥；回包只给 hasKey）。
  const encryptionToggle = switchInput(false, (on) => void toggleEncryption(on), t('settings.advanced.backup.encrypt.toggle'));
  const encryptionRow = switchRow(t('settings.advanced.backup.encrypt.toggle'), encryptionToggle);
  // 0.9.16 B10（规格 §2.1）：口令输入框与「修改口令」按钮同一行，复用现成的
  // `.folder-field__row`（flex、gap 8、输入框 flex 1 1 12em、按钮不压缩）。
  const encryptionPassInput = textInput('', {
    type: 'password',
    placeholder: t('settings.advanced.backup.encrypt.placeholder'),
    ariaLabel: t('settings.advanced.backup.encrypt.placeholder'),
    onCommit: (value) => void applyPassphrase(value),
  });
  const encryptionChangeButton = el('button', {
    class: 'btn',
    type: 'button',
    text: t('settings.advanced.backup.encrypt.change'),
  });
  // 0.9.17 U7（规格 §4）：口令行回到标准两列——标签「加密口令」+ 值列里的输入框与按钮；
  // 不再用缩进子区（.settings__sub 的 124px 无标签列就是批次截图里的「左侧空」）。
  const encryptionPassRow = el('div', { class: 'settings__row', hidden: true }, [
    el('span', { class: 'settings__label', text: t('settings.advanced.backup.encrypt.passLabel') }),
    el('div', { class: 'settings__control' }, [
      el('div', { class: 'folder-field__row' }, [encryptionPassInput, encryptionChangeButton]),
    ]),
  ]);
  const encryptionState = el('p', { class: 'settings__hint' });
  // 开关的 change 由 switchInput() 统一接线（与自动备份同一套），这里不再重复挂。
  encryptionChangeButton.addEventListener('click', () => {
    encryptionPassRow.hidden = false;
    encryptionPassInput.focus();
  });

  // 0.9.26 R25：每月「日期」。缺省时沿用 0.9.25 的锚日（保存设置那天的日号），
  // 与后端 monthlyDayOf() 的回退口径一致；切到其它周期只隐藏，值留在 state 里。
  function anchorDayOf(settings) {
    const at = Date.parse((settings && settings.updatedAt) || '');
    const day = Number.isFinite(at) ? new Date(at).getDate() : new Date().getDate();
    return Math.min(31, Math.max(1, day));
  }

  function normaliseDayNumber(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return anchorDayOf(state.settings);
    return Math.min(31, Math.max(1, Math.round(n)));
  }

  const scheduleKind = selectBox(
    SCHEDULES.map((item) => ({ value: item.value, label: t(item.label) })),
    'daily',
    (value) => {
      const nextSchedule = { ...(state.settings && state.settings.schedule), kind: value };
      // 首次切到「每月」时把锚日显式写进设置：界面显示的就是实际执行日。
      if (value === 'monthly' && !Number.isInteger(nextSchedule.dayOfMonth)) {
        nextSchedule.dayOfMonth = anchorDayOf(state.settings);
      }
      commit({ schedule: nextSchedule });
    },
    t('settings.advanced.backup.schedule'),
  );
  // 0.9.17 U6（规格 §3）：备份时间改用站内 TimeField，与编辑器同一组件；触屏仍走原生滚轮
  // （TimeField 的 native 默认取 prefersNativeTimePicker()），设置内固定 24 小时制（§8.1-3）。
  const scheduleTime = createTimeField({
    label: t('settings.advanced.backup.schedule.time'),
    className: 'settings__time-field',
    hour12: false,
  });
  scheduleTime.value = '03:30';
  scheduleTime.addEventListener('change', () => {
    commit({ schedule: { ...state.settings.schedule, time: scheduleTime.value || '03:30' } });
  });
  const scheduleWeekday = selectBox(
    WEEKDAYS.map(([value, label]) => ({ value, label })),
    1,
    (value) => commit({ schedule: { ...state.settings.schedule, weekday: Number(value) } }),
    t('settings.advanced.backup.schedule.weekday'),
  );
  const scheduleEvery = textInput('3', {
    extraClass: 'input--number',
    min: 2,
    max: 365,
    step: 1,
    ariaLabel: t('settings.advanced.backup.schedule.everyDays'),
    onCommit: (value) => commit({ schedule: { ...state.settings.schedule, everyDays: Number(value) || 3 } }),
  });
  const scheduleDay = textInput('1', {
    extraClass: 'input--number',
    min: 1,
    max: 31,
    step: 1,
    ariaLabel: t('settings.advanced.backup.schedule.dayLabel'),
    onCommit: (value) => {
      const day = normaliseDayNumber(value);
      scheduleDay.value = String(day);
      commit({ schedule: { ...state.settings.schedule, dayOfMonth: day } });
    },
  });
  const scheduleDayRow = inputRow(t('settings.advanced.backup.schedule.dayLabel'), scheduleDay);
  const retentionInput = textInput('5', {
    extraClass: 'input--number',
    min: 1,
    max: 100,
    step: 1,
    ariaLabel: t('settings.advanced.backup.retention'),
    onCommit: (value) => commit({ retention: Number(value) || 5 }),
  });
  // 0.9.25（R20）：五个控件的宽度/高度与左缘由 `.backup-schedule` 作用域统一。
  const scheduleBox = el('div', { class: 'settings__stack backup-schedule' }, [
    inputRow(t('settings.advanced.backup.schedule'), scheduleKind),
    inputRow(t('settings.advanced.backup.schedule.time'), scheduleTime.el),
    scheduleDayRow,
    inputRow(t('settings.advanced.backup.schedule.weekday'), scheduleWeekday),
    inputRow(t('settings.advanced.backup.schedule.everyDays'), scheduleEvery),
    inputRow(t('settings.advanced.backup.retention'), retentionInput),
  ]);

  const runButton = el('button', { class: 'btn', type: 'button', text: t('settings.advanced.backup.run') });
  // 0.9.12（P12-a）：立即备份只读已保存设置；有暂存时先说明，别让用户以为改过的值已生效。
  const runNowHint = el('p', {
    class: 'settings__hint',
    text: t('settings.advanced.backup.runPending'),
    hidden: true,
  });
  const statusLine = el('p', { class: 'settings__hint' });
  runButton.addEventListener('click', () => void startBackup());

  const fileSelect = el('select', { class: 'input select', 'aria-label': t('settings.advanced.backup.restore.pick') });
  // 0.9.25 R21：恢复目标文件下拉也走自绘 listbox；选项是异步填的，填完调 sync()。
  const fileSelectApi = enhanceSelect(fileSelect);
  const fileSelectBox = (fileSelectApi && fileSelectApi.wrapper) || fileSelect;
  // 0.9.13 §4：原生文件控件不再裸露，改成 label + sr-only input + 自绘按钮 + 文件名 + 清除。
  const fileField = settingsFileField({
    accept: '.tar.gz,.tgz,application/gzip',
    buttonLabel: t('settings.advanced.backup.restore.upload.choose'),
    emptyLabel: t('settings.advanced.backup.restore.upload.empty'),
    clearLabel: t('settings.advanced.backup.restore.upload.clear'),
  });
  const uploadInput = fileField.input;
  // 0.9.34 R58：列表分页。只在还有下一页时显示，加载中禁用（防连点拉重页）。
  const loadMoreButton = el('button', {
    type: 'button',
    class: 'btn btn--ghost',
    text: t('settings.advanced.backup.restore.more'),
  });
  loadMoreButton.hidden = true;
  loadMoreButton.addEventListener('click', () => void loadMoreFiles());
  // 0.9.16（B2 规格 §2.2 / §7-2）：恢复模式由两个 radio 改成分段控件（role=radiogroup），
  // 与「备份到」同一族，总高 36 由 .segmented 一条规则决定；模式只在内存（每次打开默认「合并」），
  // 不写盘、不进暂存——与旧 radio 语义一致。
  let restoreMode = 'merge';
  const modeSeg = el('div', {
    class: 'segmented',
    role: 'radiogroup',
    'aria-label': t('settings.advanced.backup.restore.mode'),
  });
  const modeButtons = new Map();
  const modeRow = inputRow(t('settings.advanced.backup.restore.mode'), modeSeg);

  function setRestoreMode(value) {
    restoreMode = value;
    for (const [v, b] of modeButtons) {
      b.classList.toggle('is-on', v === value);
      b.setAttribute('aria-checked', String(v === value));
    }
    confirmRow.hidden = value !== 'overwrite';
    syncRestoreDanger();
  }

  for (const [value, label] of [
    ['merge', t('settings.advanced.backup.restore.merge')],
    ['overwrite', t('settings.advanced.backup.restore.overwrite')],
  ]) {
    const modeButton = el('button', {
      type: 'button',
      role: 'radio',
      'data-mode': value,
      'aria-checked': String(value === restoreMode),
      text: label,
    });
    modeButton.addEventListener('click', () => setRestoreMode(value));
    modeButtons.set(value, modeButton);
    modeSeg.append(modeButton);
  }
  modeButtons.get(restoreMode)?.classList.add('is-on');

  // 0.9.16（B2 规格 §2.2）：radiogroup 的键盘口径——←/→（↑/↓同）在两段间移动并选中，
  // 与「备份到」分段控件一致，不要求用户去点。
  modeSeg.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const entries = [...modeButtons.entries()];
    if (!entries.length) return;
    const current = entries.findIndex(([v]) => v === restoreMode);
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
    const [nextValue, nextButton] = entries[(current + step + entries.length) % entries.length];
    event.preventDefault();
    setRestoreMode(nextValue);
    nextButton.focus();
  });
  const confirmInput = textInput('', {
    placeholder: t('settings.advanced.backup.restore.confirmHint'),
    ariaLabel: t('settings.advanced.backup.restore.confirmHint'),
    onCommit: () => {},
  });
  // 0.9.17 U8（规格 §5.3）：二次确认回到标准两列行，标签 + 值列输入框。
  const confirmRow = el('div', { class: 'settings__row', hidden: true }, [
    el('span', { class: 'settings__label', text: t('settings.advanced.backup.restore.confirmLabel') }),
    el('div', { class: 'settings__control' }, [confirmInput]),
  ]);
  const restorePassInput = textInput('', {
    type: 'password',
    placeholder: t('settings.advanced.backup.restore.passphrasePlaceholder'),
    ariaLabel: t('settings.advanced.backup.restore.passphrasePlaceholder'),
    onCommit: () => {},
  });
  const restorePassRow = inputRow(t('settings.advanced.backup.restore.passphrase'), restorePassInput);
  const restoreButton = el('button', { class: 'btn', type: 'button', text: t('settings.advanced.backup.restore.action') });
  restoreButton.addEventListener('click', () => void startRestore());

  /** 0.9.14（规格2裁定 4）：覆盖恢复是危险动作，按钮切既有 btn--danger；合并回普通色级。 */
  function syncRestoreDanger() {
    restoreButton.classList.toggle('btn--danger', restoreMode === 'overwrite');
  }

  // 0.9.9 §2/§5：备份的外层 div 退役，六个块本身就是节；「备份」降为这一组的节标题（h3）。
  const node = el('section', { class: 'settings__section' }, [
    el('h3', { class: 'settings__section-title', text: t('settings.advanced.backup.title') }),
    el('p', { class: 'settings__hint', text: t('settings.advanced.backup.desc') }),
    section(t('settings.advanced.backup.scope'), [
      scopeSettings,
      scopeCalendars,
      scopeAttachments,
      scopeRepairedHint,
      el('p', { class: 'settings__hint', text: t('settings.advanced.backup.scope.attachmentsHint') }),
    ]),
    section(t('settings.advanced.backup.destination'), [destSeg, nasBox, webdavBox, s3Box, testButton]),
    section(t('settings.advanced.backup.auto'), [autoRow, scheduleBox]),
    section(t('settings.advanced.backup.encrypt'), [
      encryptionRow,
      el('p', { class: 'settings__hint', text: t('settings.advanced.backup.encrypt.hint') }),
      encryptionPassRow,
      encryptionState,
    ]),
    section(t('settings.advanced.backup.run'), [runButton, runNowHint, statusLine]),
  ]);

  // 0.9.13（用户 2026-11-23 第 7 条；口径 m02492）：恢复从备份节里拆出来，成为高级页的
  // 第三个顶层节；只搬结构，合并/覆盖、输入「恢复」二字确认、自动安全备份、恢复期 503 全部不变。
  const recoveryNode = el('section', { class: 'settings__section' }, [
    el('h3', { class: 'settings__section-title', text: t('settings.advanced.recoveryTitle') }),
    el('p', { class: 'settings__hint', text: t('settings.advanced.recoveryHint') }),
    inputRow(
      t('settings.advanced.backup.restore.pick'),
      el('div', { class: 'settings__stack' }, [fileSelectBox, loadMoreButton]),
    ),
    inputRow(t('settings.advanced.backup.restore.upload'), fileField.node),
    modeRow,
    restorePassRow,
    el('p', { class: 'settings__hint', text: t('settings.advanced.backup.restore.passphraseHint') }),
    confirmRow,
    restoreButton,
  ]);

  /** 磁盘值 + 暂存值的合并视图：界面与「测试连接」读它；写盘只读 `state.settings`。 */
  function effectiveSettings() {
    const base = state.settings || {};
    const out = { ...base };
    for (const [key, value] of Object.entries(state.pending)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        out[key] = { ...(base[key] || {}), ...value };
      } else {
        out[key] = value;
      }
    }
    return out;
  }

  function sameJson(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  /**
   * 0.9.28 R36（用户 2026-11-26「改动之后改回去还是显示未应用」）：分段/下拉切换会在
   * 暂存里留下「只属于原分支」的子字段——周期从「每月」改回「每天」仍带 dayOfMonth、
   * 备份位置从 NAS 改回应用文件夹仍带 root——于是明明改回原值，计数回不到 0。
   * 比较前先按当前分支丢掉不适用字段，两侧同样处理，再逐项比。
   */
  const BRANCH_FIELDS = {
    destination: {
      byKind: {
        local: ['root', 'path', 'url', 'username', 'password', 'endpoint', 'bucket', 'accessKeyId', 'secretAccessKey', 'region', 'prefix'],
        nas: ['url', 'username', 'password', 'endpoint', 'bucket', 'accessKeyId', 'secretAccessKey', 'region', 'prefix'],
        webdav: ['root', 'path', 'endpoint', 'bucket', 'accessKeyId', 'secretAccessKey', 'region', 'prefix'],
        s3: ['root', 'path', 'url', 'username', 'password'],
      },
    },
    schedule: {
      byKind: {
        daily: ['weekday', 'everyDays', 'dayOfMonth'],
        weekly: ['everyDays', 'dayOfMonth'],
        everyNDays: ['weekday', 'dayOfMonth'],
        monthly: ['weekday', 'everyDays'],
      },
    },
  };

  /** 按当前分支剪掉不适用的子字段；未知分支原样返回。 */
  function normalizeBranch(key, value) {
    const rule = BRANCH_FIELDS[key];
    const out = { ...value };
    if (!rule) return out;
    for (const field of rule.byKind[out.kind] || []) delete out[field];
    return out;
  }

  /** 与磁盘相同的暂存项直接丢掉，计数才能回到 0（用户把值改回原样）。 */
  function prunePending(next) {
    const base = state.settings || {};
    const out = {};
    for (const [key, value] of Object.entries(next)) {
      if (key === 'encryptionPassphrase') {
        out[key] = value;
        continue;
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const merged = normalizeBranch(key, { ...(base[key] || {}), ...value });
        const baseNorm = normalizeBranch(key, base[key] || {});
        if (sameJson(merged, baseNorm)) continue;
        out[key] = value;
        continue;
      }
      if (sameJson(value, base[key])) continue;
      out[key] = value;
    }
    return out;
  }

  function notifyStaged() {
    if (typeof onStagedChange === 'function') onStagedChange();
  }

  function currentDestination() {
    const settings = effectiveSettings();
    return settings && settings.destination ? settings.destination : { kind: 'local' };
  }

  function renderDestination() {
    const kind = currentDestination().kind || 'local';
    for (const button of Array.from(destSeg.querySelectorAll('[role="radio"]'))) {
      button.setAttribute('aria-checked', String(button.dataset.kind === kind));
    }
    nasBox.hidden = kind !== 'nas';
    webdavBox.hidden = kind !== 'webdav';
    s3Box.hidden = kind !== 's3';
    // 0.9.29 R45（用户 2026-11-26「备份位置-应用文件夹不显示测试写入按钮」）：应用文件夹没有
    // 可测目标，与附件那行同口径（account-dialog.js 的 attachmentRootTest 也是应用态隐藏）。
    testButton.hidden = kind === 'local';
    const dest = currentDestination();
    // 0.9.25 R18：优先读 root；0.9.24 及更早写下的 path 仍可回显。
    if (kind === 'nas') nasPathInput.value = dest.root || dest.path || '';
    if (kind === 'webdav') {
      webdavUrlInput.value = dest.url || '';
      webdavUserInput.value = dest.username || '';
      webdavPasswordInput.value = '';
    }
    if (kind === 's3') {
      s3EndpointInput.value = dest.endpoint || '';
      s3BucketInput.value = dest.bucket || '';
      s3AccessInput.value = dest.accessKeyId || '';
      s3SecretInput.value = '';
      s3RegionInput.value = dest.region || 'us-east-1';
      s3PrefixInput.value = dest.prefix || '';
    }
  }

  function encryptionOf() {
    const settings = effectiveSettings();
    return settings.encryption && typeof settings.encryption === 'object' ? settings.encryption : {};
  }

  function hasStagedEncryption() {
    return Boolean(state.pending.encryption || state.pending.encryptionPassphrase);
  }

  function renderEncryption() {
    const enc = encryptionOf();
    const hasKey = enc.hasKey === true;
    encryptionToggle.checked = enc.enabled === true;
    const pendingPass = Boolean(state.pending.encryptionPassphrase);
    // 0.9.16 B10（规格 §2.1 可见性矩阵）：开关/口令/暂存任一存在就展开口令行。
    encryptionPassRow.hidden = !(enc.enabled === true || hasKey || pendingPass);
    // 未设置口令时「修改口令」禁用置灰；输入即提交、无需按钮。
    encryptionChangeButton.disabled = !hasKey && !pendingPass;
    if (hasKey) setPassMasked(true);
    else if (!pendingPass) setPassMasked(false);
    // 0.9.12（P9）：暂存未应用时明确说明——否则界面看起来像是已经生效。
    if (hasStagedEncryption()) {
      encryptionState.textContent = t('settings.advanced.backup.encrypt.staged');
      encryptionState.dataset.state = 'staged';
      return;
    }
    if (enc.enabled && hasKey) {
      encryptionState.textContent = t('settings.advanced.backup.encrypt.on');
      encryptionState.dataset.state = 'ok';
      return;
    }
    delete encryptionState.dataset.state;
    encryptionState.textContent = hasKey
      ? t('settings.advanced.backup.encrypt.offHasKey')
      : t('settings.advanced.backup.encrypt.off');
  }

  /** 0.9.12（P9）：加密开关与口令也只进暂存，随「应用」一次提交。 */
  function commitEncryption(patch) {
    if (!state.settings) return;
    commit(patch);
  }

  async function toggleEncryption(on) {
    if (on && encryptionOf().hasKey !== true && !state.pending.encryptionPassphrase) {
      encryptionToggle.checked = false;
      encryptionPassRow.hidden = false;
      encryptionState.textContent = t('settings.advanced.backup.encrypt.needPassphrase');
      encryptionState.dataset.state = 'danger';
      encryptionPassInput.focus();
      return;
    }
    await commitEncryption({ encryption: { enabled: on } });
  }

  /**
   * 0.9.16 B10（规格 §2.2）：已设置口令时输入框显示哨兵掩码。
   * focus 清空进入输入态；commit 时护栏拒收哨兵，绝不把掩码当口令提交。
   */
  const PASS_MASK = '••••••••';

  function setPassMasked(masked) {
    if (masked) {
      encryptionPassInput.value = PASS_MASK;
      encryptionPassInput.dataset.masked = '1';
      encryptionPassInput.setAttribute('aria-label', t('settings.advanced.backup.encrypt.setAria'));
      return;
    }
    encryptionPassInput.value = '';
    delete encryptionPassInput.dataset.masked;
    encryptionPassInput.setAttribute('aria-label', t('settings.advanced.backup.encrypt.placeholder'));
  }

  function applyPassphrase(value) {
    const passphrase = String(value || '');
    // 护栏：哨兵掩码不是口令，直接丢弃（防止把 8 个圆点写盘）。
    if (passphrase === PASS_MASK) return;
    // 未编辑就失焦：空值视为「不修改」，恢复掩码，不产生暂存。
    if (!passphrase) {
      if (encryptionOf().hasKey === true) setPassMasked(true);
      return;
    }
    if (passphrase.length < 8) {
      encryptionState.textContent = t('settings.advanced.backup.encrypt.tooShort');
      encryptionState.dataset.state = 'danger';
      return;
    }
    commit({ encryption: { enabled: true }, encryptionPassphrase: passphrase });
    setPassMasked(true);
    encryptionPassRow.hidden = false;
  }

  encryptionPassInput.addEventListener('focus', () => {
    if (encryptionPassInput.dataset.masked === '1') setPassMasked(false);
  });

  function render() {
    const settings = effectiveSettings();
    const scope = settings.scope || {};
    scopeSettings.querySelector('input').checked = scope.settings !== false;
    scopeCalendars.querySelector('input').checked = scope.calendars !== false;
    scopeAttachments.querySelector('input').checked = scope.attachments === true;
    scopeRepairedHint.hidden = state.scopeRepaired !== true;
    autoToggle.checked = settings.enabled === true;
    const schedule = settings.schedule || {};
    scheduleKind.select.value = schedule.kind || 'daily';
    scheduleKind.listbox?.sync();
    scheduleTime.value = schedule.time || '03:30';
    scheduleWeekday.select.value = String(schedule.weekday || 1);
    scheduleWeekday.listbox?.sync();
    scheduleEvery.value = String(schedule.everyDays || 3);
    // 0.9.26 R25：日期框回显「已有值」，没有就用锚日；只有每月显示。
    scheduleDay.value = String(Number.isInteger(schedule.dayOfMonth) ? schedule.dayOfMonth : anchorDayOf(settings));
    scheduleDayRow.hidden = schedule.kind !== 'monthly';
    scheduleWeekday.closest('.settings__row').hidden = schedule.kind !== 'weekly';
    scheduleEvery.closest('.settings__row').hidden = schedule.kind !== 'everyNDays';
    retentionInput.value = String(settings.retention || 5);
    renderDestination();
    renderEncryption();
    renderStatus();
    // 0.9.12（P12-a）：暂存计数变化时同步提示可见性。
    runNowHint.hidden = pendingCount() === 0;
  }

  function renderStatus() {
    const status = state.status || {};
    if (status.running) {
      runButton.disabled = true;
      statusLine.textContent = t('settings.advanced.backup.status.running');
    } else {
      runButton.disabled = false;
      const parts = [];
      if (status.lastRunAt) {
        parts.push(
          t('settings.advanced.backup.status.last', {
            time: new Date(status.lastRunAt).toLocaleString(),
            result: status.lastResult === 'ok' ? t('settings.advanced.backup.status.ok') : t('settings.advanced.backup.status.failed'),
          }),
        );
      }
      if (status.nextRunAt) parts.push(t('settings.advanced.backup.status.next', { time: new Date(status.nextRunAt).toLocaleString() }));
      if (status.lastEncrypted === true) parts.push(t('settings.advanced.backup.status.encrypted'));
      if (status.lastError) parts.push(status.lastError);
      statusLine.textContent = parts.length ? parts.join(' · ') : t('settings.advanced.backup.status.none');
    }
  }

  function renderFiles() {
    const files = Array.isArray(state.files) ? state.files : [];
    // 0.9.34 R58：「加载更多」只反映分页状态；加载中禁用，取完（hasMore=false）隐藏。
    loadMoreButton.hidden = !state.filesHasMore;
    loadMoreButton.disabled = state.filesLoading === true;
    // 0.9.11（H3）：重建选项会清掉当前选中项。先记住用户原来选的那份，
    // 新列表里还在就恢复选中；已经不在（例如被轮换删掉）才回到第一项。
    const previous = fileSelect.value;
    fileSelect.replaceChildren();
    if (!files.length) {
      fileSelect.append(el('option', { value: '', text: t('settings.advanced.backup.restore.none') }));
      restoreButton.disabled = true;
      return;
    }
    restoreButton.disabled = false;
    for (const item of files) {
      const size = item.bytes ? ` · ${(item.bytes / (1024 * 1024)).toFixed(1)} MB` : '';
      fileSelect.append(el('option', { value: item.name, text: `${item.name}${size}` }));
    }
    const names = files.map((item) => item.name);
    fileSelect.value = previous && names.includes(previous) ? previous : names[0];
    fileSelectApi?.sync();
  }

  async function load() {
    try {
      const result = await getBackupSettings();
      state.settings = result && result.settings ? result.settings : {};
      state.scopeRepaired = state.settings.repaired === true;
      state.canEdit = true;
      state.testOk = false;
      render();
    } catch (err) {
      statusLine.textContent = err && err.message ? err.message : '';
      statusLine.dataset.state = 'danger';
      return;
    }
    void refreshStatus();
    void refreshFiles();
  }

  async function refreshStatus() {
    try {
      const result = await getBackupStatus();
      state.status = result && result.status ? result.status : {};
      renderStatus();
      if (state.status.running && !state.pollTimer) {
        state.pollTimer = setInterval(() => {
          void getBackupStatus()
            .then((r) => {
              state.status = r && r.status ? r.status : {};
              renderStatus();
              if (!state.status.running) {
                clearInterval(state.pollTimer);
                state.pollTimer = null;
                toast(t('toast.backupDone'));
                void refreshFiles();
              }
            })
            .catch(() => {});
        }, 2000);
      }
    } catch {
      /* 状态读不到不影响设置编辑 */
    }
  }

  async function refreshFiles() {
    state.filesLoading = true;
    try {
      const result = await listBackupFiles({ limit: BACKUP_FILES_PAGE, offset: 0 });
      state.files = result && Array.isArray(result.items) ? result.items : [];
      state.filesTotal = result && Number.isFinite(result.total) ? result.total : state.files.length;
      state.filesHasMore = Boolean(result && result.hasMore);
    } catch {
      state.files = [];
      state.filesTotal = 0;
      state.filesHasMore = false;
    } finally {
      state.filesLoading = false;
      renderFiles();
    }
  }

  /** 0.9.34 R58：追加下一页；失败保持现状，按钮仍可再点。 */
  async function loadMoreFiles() {
    if (state.filesLoading || !state.filesHasMore) return;
    state.filesLoading = true;
    renderFiles();
    try {
      const result = await listBackupFiles({ limit: BACKUP_FILES_PAGE, offset: state.files.length });
      if (result && Array.isArray(result.items)) state.files = state.files.concat(result.items);
      state.filesTotal = result && Number.isFinite(result.total) ? result.total : state.files.length;
      state.filesHasMore = Boolean(result && result.hasMore);
    } catch {
      /* 下一页取不到就保持现状，让用户还能再点一次 */
    } finally {
      state.filesLoading = false;
      renderFiles();
    }
  }

  /**
   * 0.9.12（P9）：只暂存并重绘，**不发写请求**。字段按 key 合并：
   * `scope` / `destination` / `schedule` / `encryption` 内层合并，其余整体替换。
   */
  function commit(patch) {
    if (!state.settings) return;
    const next = { ...state.pending };
    for (const [key, value] of Object.entries(patch)) {
      if (key !== 'encryptionPassphrase' && value && typeof value === 'object' && !Array.isArray(value)) {
        next[key] = { ...(next[key] || {}), ...value };
      } else {
        next[key] = value;
      }
    }
    state.pending = prunePending(next);
    render();
    notifyStaged();
  }

  function pendingCount() {
    return Object.keys(state.pending).length;
  }

  /** 放弃离开：回到磁盘值。 */
  function discardStaged() {
    if (!Object.keys(state.pending).length) return;
    state.pending = {};
    render();
    notifyStaged();
  }

  /** 「应用」：全部暂存字段合并成一次 PUT。失败保留暂存并抛出，由外壳提示可重试。 */
  async function applyStaged() {
    const patch = { ...state.pending };
    if (!Object.keys(patch).length) return;
    const result = await putBackupSettings(patch);
    if (result && result.settings) state.settings = result.settings;
    state.scopeRepaired = false;
    state.pending = {};
    render();
    notifyStaged();
  }

  function chooseDestination(kind) {
    commit({ destination: { ...currentDestination(), kind } });
  }

  /** R26：只探测当前目标配置，不写任何页面文字（三态与失败 toast 由共用件负责）。 */
  async function probeDestination() {
    try {
      const result = await testBackupDestination(currentDestination());
      if (result && result.ok) {
        state.testOk = true;
        return { ok: true, message: result.message || '' };
      }
      state.testOk = false;
      return { ok: false, message: (result && result.message) || t('settings.advanced.backup.testFailed') };
    } catch (err) {
      state.testOk = false;
      return { ok: false, message: err && err.message ? err.message : t('settings.advanced.backup.testFailed') };
    }
  }

  async function toggleAuto(on) {
    if (on && !state.testOk) {
      const outcome = await probeDestination();
      if (!outcome.ok) {
        autoToggle.checked = false;
        return;
      }
    }
    void commit({ enabled: on });
  }

  async function startBackup() {
    // 0.9.25（R22）：禁用只是外观，处理器自己再挡一次，防键盘/脚本重复提交。
    if (runButton.disabled) return;
    const scope = state.settings && state.settings.scope ? state.settings.scope : {};
    if (!scope.settings && !scope.calendars && !scope.attachments) {
      toast(t('settings.advanced.backup.scopeEmpty'), { variant: 'danger' });
      return;
    }
    runButton.disabled = true;
    try {
      await runBackup();
      toast(t('settings.advanced.backup.started'));
      void refreshStatus();
    } catch (err) {
      runButton.disabled = false;
      toast(err && err.message ? err.message : t('settings.advanced.backup.failed'), { variant: 'danger' });
    }
  }

  /**
   * 0.9.16 B13：优先走 app.js 的统一数据重载入口（重拉事件/日历/标签 + 重渲染）；
   * 没有这个入口时退回整页刷新。两条恢复路径（列表选文件、上传包）都走这里。
   */
  async function reloadAfterRestore() {
    if (typeof window === 'undefined') return;
    const reload = window.__fncalReloadData;
    if (typeof reload === 'function') {
      try {
        await reload();
        return;
      } catch {
        /* 重载失败再退回整页刷新 */
      }
    }
    if (window.location && typeof window.location.reload === 'function') window.location.reload();
  }

  async function startRestore() {
    const mode = restoreMode;
    const confirm = mode === 'overwrite' ? confirmInput.value.trim() : '';
    const passphrase = restorePassInput.value.trim();
    if (mode === 'overwrite' && confirm !== '恢复') {
      toast(t('settings.advanced.backup.restore.confirmHint'), { variant: 'danger' });
      return;
    }
    const file = uploadInput.files && uploadInput.files[0];
    restoreButton.disabled = true;
    // 0.9.14（规格2裁定 1）：恢复期间按钮保持 disabled，加 aria-busy 并切「正在恢复…」，结束后复原。
    restoreButton.setAttribute('aria-busy', 'true');
    restoreButton.textContent = t('settings.advanced.recovering');
    try {
      if (file) await restoreBackupUpload(file, { mode, confirm, passphrase });
      else if (fileSelect.value) await restoreBackupFile(fileSelect.value, { mode, confirm, passphrase });
      else {
        toast(t('settings.advanced.backup.restore.none'), { variant: 'danger' });
        return;
      }
      restorePassInput.value = '';
      toast(t('toast.restoreDone'));
      void refreshFiles();
      void refreshStatus();
      // 0.9.16 B13（派单 m01933）：恢复成功后立刻重拉数据并重渲染；失败分支不刷新。
      await reloadAfterRestore();
    } catch (err) {
      // 0.9.17 D1：服务端中文原因原样显示；英文异常（解压/网络）一律换中文，界面不出现英文报错。
      toast(friendlyError(err, 'settings.advanced.backup.failed'), { variant: 'danger' });
    } finally {
      restoreButton.disabled = false;
      restoreButton.removeAttribute('aria-busy');
      restoreButton.textContent = t('settings.advanced.backup.restore.action');
    }
  }

  return { node, recoveryNode, load, pendingCount, applyStaged, discardStaged };
}
