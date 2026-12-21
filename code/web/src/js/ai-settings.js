/**
 * 0.3.0（P4）：设置 → 「AI」页签。
 *
 * 设计侧唯一真源：内部《M8 AI 接入设置页规范》（下称「规范」）。
 *   - §1 页签：一般 / 日历 / CalDAV / AI / 快捷键（页签数组在 account-dialog.js）。
 *   - §2 三块：① 服务 ② AI 凭据（编辑器就地替换）③ 提案队列。
 *   - §3 日历权限矩阵：每行一个 radiogroup 三档，默认全部「不可见」。
 *   - §4 令牌一次性面板：只在创建成功那一次出现，关掉即永失。
 *   - §5 提案四态：正常 / 冲突（409）/ 过期 / 空。
 *
 * 口径（不在前端重复后端判断）：
 *   - 前端只「显示」档位名（`grantLevel` 的结果），任何权限判断都在后端 `ai-grants.mjs`；
 *   - 写操作全部走 `api-client.js` 的 `apiRequest`（自动带 `X-CSRF-Token`）；
 *   - 0.3.2（用户）：服务总开关是「设置项」，进设置弹窗的「暂存 → 应用」流程，点页脚
 *     「应用」才落库；编辑凭据、吊销、接受/拒绝提案是「动作」，仍然即时执行。
 */

import { el, clear } from './dom.js';
import { numberInput, guardNumberInput } from './number-field.js';
import { switchField } from './switch-field.js';
import { enhanceSelect } from './select-listbox.js';
import { icon } from './icons.js';
import { toast } from './toast.js';
import { mountDialog } from './recurrence-dialog.js';
import { t } from '../i18n/index.js';
import { colorHex } from './colors.js';
import { TRASH_RETENTION_FALLBACK_DAYS } from './trash-retention.js';
import {
  getAiSettings,
  updateAiSettings,
  listAiCredentials,
  createAiCredential,
  updateAiCredential,
  deleteAiCredential,
  // 0.4.13（M4 §3、M21 §3）：回收站小节只在设置页读列表/清空；恢复在提案面板。
  listAiTrash,
  clearAiTrash,
} from './api-client.js';
// 0.4.8（用户 2026-11-04 / 规范 M18 §4–§5）：提案队列的渲染、接受/驳回全部迁到
// `proposals-panel.js`（顶栏铃铛浮层是唯一入口）。这里只保留本页仍要用的三件：
// ① `confirmAction`（吊销凭据等危险动作二次确认）；② 纯函数 re-export（旧测试与旧
// import 路径不变）；③ 第三块的指向说明。
import { confirmAction } from './proposals-panel.js';

export {
  proposalIsExpired,
  proposalHoursLeft,
  proposalDiff,
  sortProposals,
  confirmAction,
} from './proposals-panel.js';

/** 三档（与后端 `GRANT_*` 同值；本页只用来渲染，不做比较）。 */
export const PERM_LEVELS = ['hidden', 'read', 'write'];

/**
 * 0.9.4（S6 · 并入 0.8.47 §三·b）：订阅日历对 AI 只能「只读 / 不可见」。
 * 矩阵按日历算可选项，避免把「读写」摆出来再靠保存时归一。
 */
export function matrixLevelsFor(calendar) {
  const isSubscription = Boolean(calendar && (calendar.subscriptionUrl || calendar.isSubscription));
  return isSubscription ? ['hidden', 'read'] : PERM_LEVELS;
}
/** 写入模式两档（规范 §0 不改项 ③：只读由「全部设为 只读」表达）。 */
export const WRITE_MODES = ['proposal', 'direct'];
export const FIELD_KEYS = ['location', 'description', 'attendees'];
export const DEFAULT_TIME_WINDOW = Object.freeze({ pastDays: 7, futureDays: 90 });
export const DEFAULT_FIELD_MASK = Object.freeze({ location: true, description: false, attendees: false });
// 0.3.3（用户）：「过去日期和未来日期可以无限制」→ 不再有上限；null = 该侧不限制。
// 下限仍是 0（0 表示只到当天边界）。
export const PAST_DAYS_LIMITS = Object.freeze({ min: 0 });
export const FUTURE_DAYS_LIMITS = Object.freeze({ min: 0 });

/* ---- 纯函数（测试直接断言） ---- */

/**
 * MCP 连接地址（规范 §2.1，0.9.9 修正）：`<当前协议>://<host>[:port]/mcp`。
 * 内网实例只讲明文 HTTP，写死 https 会让用户照抄的地址 TLS 握手失败；
 * 规则：有 http 保 http、有 https 保 https、无协议默认 https，只取 host 与端口。
 */
export function mcpAddress(origin) {
  const raw = typeof origin === 'string' ? origin.trim() : '';
  const matched = /^(?:(https?):)?\/\/([^/?#]+)/i.exec(raw);
  if (matched) {
    const scheme = matched[1] ? matched[1].toLowerCase() : 'https';
    return `${scheme}://${matched[2]}/mcp`;
  }
  return 'https://<NAS 地址>:<端口>/mcp';
}

/**
 * 占位符协议的唯一来源（0.9.9 P3）：跟随当前页面的 `location.protocol`。
 * 拿不到 location（SSR / 测试环境）时默认 https，不抛错。
 */
export function placeholderScheme(protocol) {
  const value = protocol === undefined
    ? (typeof location !== 'undefined' && location ? location.protocol : '')
    : protocol;
  return String(value).toLowerCase() === 'http:' ? 'http' : 'https';
}

/** 配置片段与技能 Prompt 共用的地址占位符；两处都从这里取，不许各写一套。 */
export function mcpPlaceholderUrl() {
  return `${placeholderScheme()}://<你的地址>/mcp`;
}

/**
 * MCP 客户端配置片段（0.3.2，用户：「MCP连接，也显示json设置」）。
 * 令牌在服务端只存哈希，没有明文可取，所以这里只能给占位符；用户复制后自己替换。
 * 0.3.3（用户）：「不要包含我自部署的地址」→ 片段里的 url 用占位符，不写当前 origin；
 * 真实地址仍在上面那行只读地址里显示与复制。
 */
export function mcpConfigJson(url) {
  return JSON.stringify({
    mcpServers: {
      fncal: {
        type: 'http',
        url,
        headers: { Authorization: 'Bearer <你的令牌>' },
      },
    },
  }, null, 2);
}

/* 0.8.43（用户：「MCP 配置片段的下面也给一下skill的配置prompt」）。
   第 18 条：技能包独立发版——以后技能包升版只改这一个常量，网页其它处不写死版本号。 */
const SKILL_TAG = 'mcp-skill-v1.0.22';
const SKILL_FILE = 'FnCal-MCP-Skill-1.0.22.zip';
const SKILL_SKILL_MD = 'skills/fncal-mcp/SKILL.md';
// 0.8.43（用户 2026-11-19：「默认用gitee的网址吧」）：主地址走 Gitee，GitHub 留作备用。
// 注意两个用户不同名：Gitee 是 Paul1593，GitHub 是 PaulCAI1593。
export const SKILL_PACKAGE = Object.freeze({
  version: '1.0.22',
  giteeSkillMd: `https://gitee.com/Paul1593/FnCal/raw/main/${SKILL_SKILL_MD}`,
  giteeDownload: `https://gitee.com/Paul1593/FnCal/releases/download/${SKILL_TAG}/${SKILL_FILE}`,
  githubSkillMd: `https://raw.githubusercontent.com/PaulCAI1593/FnCal/main/${SKILL_SKILL_MD}`,
  githubDownload: `https://github.com/PaulCAI1593/FnCal/releases/download/${SKILL_TAG}/${SKILL_FILE}`,
});

/** 技能配置 Prompt（0.8.43）：占位符与 `mcpConfigJson` 同一套，不写当前 origin、不写真实令牌。 */
export function mcpSkillPrompt() {
  const p = SKILL_PACKAGE;
  return [
    '请帮我配置 FnCal 技能：',
    `1. 读取技能说明：${p.giteeSkillMd}`,
    `2. 安装技能包：${p.giteeDownload}`,
    `3. 按上面的 MCP 配置连接 FnCal：地址 ${mcpPlaceholderUrl()}，请求头 Authorization: Bearer <你的令牌>。`,
    '4. 连上后调用 list_calendars，把你能看到的日历列给我。',
    `（Gitee 打不开时改用 GitHub：${p.githubSkillMd} 与 ${p.githubDownload}）`,
  ].join('\n');
}

/** 档位文案（只做显示）。 */
export function permLabel(level) {
  return t(`settings.ai.perm.${PERM_LEVELS.includes(level) ? level : 'hidden'}`);
}

/** 权限摘要（规范 §2.2）：「2 个只读 · 1 个读写 · 提案」。 */
export function credentialSummary(credential) {
  if (!credential) return '';
  const summary = credential.grantSummary || { read: 0, write: 0, hidden: 0 };
  const parts = [];
  if (summary.read > 0) parts.push(t('settings.ai.summary.read', { n: summary.read }));
  if (summary.write > 0) parts.push(t('settings.ai.summary.write', { n: summary.write }));
  if (!parts.length) parts.push(t('settings.ai.summary.none'));
  parts.push(t(credential.writeMode === 'direct' ? 'settings.ai.summary.direct' : 'settings.ai.summary.proposal'));
  return parts.join(' · ');
}

/** 「最近使用」相对时间（规范 §2.2；从未使用显示「从未使用」）。 */
export function relativeUsedAt(iso, nowMs = Date.now()) {
  const at = Date.parse(iso || '');
  if (!Number.isFinite(at)) return t('settings.ai.neverUsed');
  const minutes = Math.max(0, Math.floor((nowMs - at) / 60000));
  if (minutes < 1) return t('settings.ai.usedJustNow');
  if (minutes < 60) return t('settings.ai.usedMinutes', { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('settings.ai.usedHours', { n: hours });
  return t('settings.ai.usedDays', { n: Math.floor(hours / 24) });
}

/** 时间窗数值钳回（规范 §2.3：越界值失焦时钳回；0.3.3 起没有上限）。 */
export function clampDays(value, limits, fallback) {
  const number = Number.parseInt(String(value == null ? '' : value), 10);
  if (!Number.isFinite(number)) return fallback;
  const max = limits.max === undefined ? Number.POSITIVE_INFINITY : limits.max;
  return Math.min(max, Math.max(limits.min, number));
}

/** 时间窗某侧显示用文本：null 显示「不限制」，否则「N 天」。 */
export function windowDaysLabel(days) {
  if (days === null || days === undefined) return t('settings.ai.editor.unlimited');
  return t('settings.ai.editor.daysValue', { n: days });
}
/* ---- 通用控件 ---- */

function switchControl({ checked, disabled, ariaLabel, onChange }) {
  return switchField({ checked, ariaLabel, disabled, onChange });
}

/**
 * 分段单选（`role=radiogroup` + `role=radio`）：矩阵行、批量条、写入模式共用。
 * 方向键在组内循环（规范 §6 要求键盘可达；roving tabindex 保证整组只占一个 Tab 位）。
 * 0.4.13：支持 setDisabled——凭据编辑器「操作方式」两行要随日历权限（有没有 write 档）
 * 与 AI 接入总开关即时切换禁用态，不能等重渲染。
 */
function segmentedRadioGroup({ label, options, value, disabled = false, onChange }) {
  let isDisabled = Boolean(disabled);
  const group = el('div', {
    class: 'segmented ai-seg',
    role: 'radiogroup',
    'aria-label': label,
  });
  const buttons = options.map((option) => {
    const checked = option.value === value;
    const button = el('button', {
      type: 'button',
      role: 'radio',
      'aria-checked': String(checked),
      tabindex: checked ? '0' : '-1',
      disabled: isDisabled,
      text: option.label,
      'data-value': option.value,
      on: {
        click: () => {
          if (isDisabled) return;
          select(option.value, button);
        },
      },
    });
    group.append(button);
    return button;
  });

  function select(next, focusTarget) {
    buttons.forEach((button) => {
      const checked = button.dataset.value === next;
      button.setAttribute('aria-checked', String(checked));
      button.tabIndex = checked ? 0 : -1;
    });
    // 先落焦点再通知：onChange 可能弹出二次确认弹窗（写入模式 direct），
    // 弹窗自己会把焦点放到「取消」上；反过来会把焦点从弹窗里抢回分段控件。
    if (focusTarget) focusTarget.focus();
    onChange(next);
  }

  group.addEventListener('keydown', (event) => {
    if (isDisabled) return;
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    let next = index;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % buttons.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + buttons.length) % buttons.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = buttons.length - 1;
    else return;
    event.preventDefault();
    select(buttons[next].dataset.value, buttons[next]);
  });

  return {
    node: group,
    buttons,
    setValue: (next) => buttons.forEach((button) => {
      const checked = button.dataset.value === next;
      button.setAttribute('aria-checked', String(checked));
      button.tabIndex = checked ? '0' : '-1';
    }),
    /** 0.4.13：禁用态即时切换（只读凭据 / AI 接入关闭）。 */
    setDisabled: (next) => {
      isDisabled = Boolean(next);
      for (const button of buttons) button.disabled = isDisabled;
    },
  };
}

/* ---- 页面 ---- */

/**
 * 构造 AI 页签。
 * @param {{user?: object, store?: object, now?: () => number}} options
 * @returns {{page: HTMLElement, refresh: () => Promise<void>}}
 */
export function createAiSettingsPage({ user, store, now = () => Date.now(), onStagedChange = null } = {}) {
  const isAdmin = Boolean(user && user.role === 'admin');
  const state = {
    settings: null,
    settingsLoading: false,
    settingsError: false,
    /** 0.3.2：服务总开关的暂存值（null = 没有未应用更改，跟随 state.settings.enabled）。 */
    enabledDraft: null,
    credentials: [],
    credsLoading: false,
    credsError: false,
    editor: null,
    token: null,
    /** 0.4.13（M4 §3、M21 §3）：回收站小节的数据（条目数、保留期、加载/失败态）。 */
    trash: { items: [], count: 0, retentionDays: TRASH_RETENTION_FALLBACK_DAYS, loading: false, loaded: false, error: false, saving: false },
  };
  let loaded = false;

  const calendars = () => {
    const list = store && typeof store.getCalendars === 'function' ? store.getCalendars() : [];
    return Array.isArray(list) ? list : [];
  };
  const calendarById = (id) => calendars().find((item) => item && item.id === id) || null;
  const calendarName = (id) => {
    const found = calendarById(id);
    return (found && (found.displayName || found.name)) || id || '';
  };

  const serviceBody = el('div', {});
  const credsSection = el('section', { class: 'settings__section settings__section--creds' });
  /**
   * 0.4.14（M4 §2 硬规则 1、M21 第 3 版 §2.4）：回收站设置是全局的，但入口只放在
   * 删除方式为「回收站」的凭据编辑器里；AI 页底部不再有独立回收站块。
   */
  let trashBlock = null;
  // 0.4.9（用户 2026-11-04）：「设置里这行字不要」——提案队列整块（含标题）
  // 从本页删除，不留空壳；入口只有顶栏铃铛。

  const page = el('div', {
    class: 'settings__page ai-page',
    role: 'tabpanel',
    'aria-labelledby': 'settings-tab-ai',
    hidden: true,
  }, [
    // 0.6.6（用户）：页签已写「AI」，页内大标题「AI 接入」与页签语义重复，删除。
    // 删后页面第一块直接是「服务」卡片；settings.ai.title 保留（别处可能引用）。
    el('section', { class: 'settings__section settings__section--service' }, [
      el('h3', { class: 'settings__section-title', text: t('settings.ai.service') }),
      serviceBody,
    ]),
    credsSection,
  ]);

  /* ---- ① 服务块（规范 §2.1） ---- */

  function renderService() {
    clear(serviceBody);
    const settings = state.settings;
    const savedOn = Boolean(settings && settings.enabled);
    // 0.3.2：开关位置显示暂存值；「服务未开」提示与复制按钮仍按已保存值判断（未应用不生效）。
    const serviceOn = state.enabledDraft === null ? savedOn : state.enabledDraft;
    const loading = state.settingsLoading;
    const errored = state.settingsError;

    const enabledRow = el('div', { class: 'settings__row' }, [
      el('span', { class: 'settings__label', text: t('settings.ai.serviceEnabled') }),
      el('div', { class: 'settings__control settings__control--inline' }, [
        switchControl({
          checked: serviceOn,
          disabled: !isAdmin || loading || errored,
          ariaLabel: t('settings.ai.serviceEnabled'),
          onChange: (next) => stageEnabled(next),
        }).node,
        state.enabledDraft !== null
          ? el('span', { class: 'ai-hint-inline ai-staged', role: 'status', text: t('settings.ai.serviceStaged') })
          : null,
        !isAdmin ? el('span', { class: 'ai-hint-inline', text: t('settings.ai.serviceAdminOnly') }) : null,
      ]),
    ]);

    /* 0.4.13（用户 2026-11-04 口径 + M4 §2 硬规则⑧）：删除方式不再是全局设置，
       已改为凭据编辑器里的「操作方式」两组之一（见 renderEditor）。服务块只剩总开关与 MCP 信息。 */

    const addressInput = el('input', {
      class: 'input ai-mcp-address',
      type: 'text',
      readonly: true,
      value: loading ? t('settings.ai.loading') : mcpAddress(typeof location !== 'undefined' ? location.origin : ''),
      'aria-label': t('settings.ai.mcpAddress'),
    });
    addressInput.style.userSelect = 'all';
    const copyBtn = el('button', {
      class: 'btn settings__copy-btn ai-mcp-copy',
      type: 'button',
      disabled: loading || errored || !savedOn,
      html: icon('copy', { size: 'sm' }) + `<span>${t('settings.action.copy')}</span>`,
      'aria-label': t('settings.ai.copyMcpAria'),
      on: {
        click: async () => {
          try {
            if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard');
            await navigator.clipboard.writeText(addressInput.value);
            toast(t('settings.ai.toast.mcpCopied'), { variant: 'success' });
          } catch {
            addressInput.focus();
            try { addressInput.select(); } catch { /* unsupported */ }
            toast(t('settings.copyFailed'), { variant: 'danger' });
          }
        },
      },
    });
    const addressRow = el('div', { class: 'settings__row' }, [
      el('span', { class: 'settings__label', text: t('settings.ai.mcpAddress') }),
      el('div', { class: 'settings__control' }, [
        el('div', { class: 'settings__inline' }, [addressInput, copyBtn]),
        !savedOn && !loading && !errored
          ? el('p', { class: 'ai-hint', text: t('settings.ai.serviceOff') })
          : null,
      ]),
    ]);

    /* 0.3.2（用户）：「MCP连接，也显示json设置」——给一份可直接粘进客户端的片段。
       0.3.3（用户）：「并且不要包含我自部署的地址」→ 片段里写占位符，不写真实 origin。 */
    const configText = mcpConfigJson(mcpPlaceholderUrl());
    const configPre = el('pre', { class: 'ai-mcp-json', tabindex: '0', 'aria-label': t('settings.ai.mcpJson') }, [
      el('code', { text: configText }),
    ]);
    const configCopyBtn = el('button', {
      class: 'btn settings__copy-btn ai-mcp-json-copy',
      type: 'button',
      disabled: loading || errored,
      html: icon('copy', { size: 'sm' }) + `<span>${t('settings.action.copy')}</span>`,
      'aria-label': t('settings.ai.copyJsonAria'),
      on: {
        click: async () => {
          try {
            if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard');
            await navigator.clipboard.writeText(configText);
            toast(t('settings.ai.toast.jsonCopied'), { variant: 'success' });
          } catch {
            configPre.focus();
            toast(t('settings.copyFailed'), { variant: 'danger' });
          }
        },
      },
    });
    const configRow = el('div', { class: 'settings__row settings__row--stack' }, [
      el('span', { class: 'settings__label', text: t('settings.ai.mcpJson') }),
      el('div', { class: 'settings__control' }, [
        configPre,
        el('div', { class: 'settings__inline' }, [configCopyBtn]),
        el('p', { class: 'ai-hint', text: t('settings.ai.mcpJsonHint') }),
        el('p', { class: 'ai-hint', text: t('settings.ai.mcpTokenHint') }),
      ]),
    ]);

    /* 0.8.43（用户 2026-11-19）：「MCP 配置片段的下面也给一下skill的配置prompt」。
       结构与 configRow 同构：label → control → pre → 复制按钮 → 提示。 */
    const skillText = mcpSkillPrompt();
    const skillPre = el('pre', {
      class: 'ai-mcp-json ai-skill-prompt',
      tabindex: '0',
      'aria-label': t('settings.ai.skillPrompt'),
    }, [el('code', { text: skillText })]);
    const skillCopyBtn = el('button', {
      class: 'btn settings__copy-btn ai-skill-prompt-copy',
      type: 'button',
      disabled: loading || errored,
      html: icon('copy', { size: 'sm' }) + `<span>${t('settings.action.copy')}</span>`,
      'aria-label': t('settings.ai.copySkillAria'),
      on: {
        click: async () => {
          try {
            if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard');
            await navigator.clipboard.writeText(skillText);
            toast(t('settings.ai.toast.skillCopied'), { variant: 'success' });
          } catch {
            skillPre.focus();
            toast(t('settings.copyFailed'), { variant: 'danger' });
          }
        },
      },
    });
    const skillRow = el('div', { class: 'settings__row settings__row--stack' }, [
      el('span', { class: 'settings__label', text: t('settings.ai.skillPrompt') }),
      el('div', { class: 'settings__control' }, [
        skillPre,
        el('div', { class: 'settings__inline' }, [skillCopyBtn]),
        el('p', { class: 'ai-hint', text: t('settings.ai.skillPromptHint') }),
        el('p', { class: 'ai-hint', text: t('settings.ai.skillTokenHint') }),
      ]),
    ]);

    serviceBody.append(enabledRow, addressRow, configRow, skillRow);
    if (loading) serviceBody.setAttribute('aria-busy', 'true');
    else serviceBody.removeAttribute('aria-busy');

    if (errored) {
      serviceBody.append(el('div', { class: 'ai-error' }, [
        el('span', { class: 'ai-error__text', role: 'alert', text: t('settings.ai.loadFailed') }),
        el('button', {
          class: 'btn btn--ghost',
          type: 'button',
          text: t('settings.ai.retry'),
          on: { click: () => { loadService(); } },
        }),
      ]));
    }
  }

  /* ---- ①-b 回收站小节（M4 §3、M21 §3）：自动清理下拉 + 已存条数 + 清空 ---- */

  function trashCountText() {
    const trash = state.trash;
    if (trash.loading) return t('settings.ai.loading');
    if (trash.error) return t('settings.ai.trash.loadFailed');
    return trash.count > 0 ? t('settings.ai.trash.count', { n: trash.count }) : t('settings.ai.trash.empty');
  }

  function renderTrashBlock() {
    if (!trashBlock) return;
    clear(trashBlock);
    const trash = state.trash;
    const countHint = el('p', { class: 'ai-hint', text: trashCountText() });
    const select = el('select', {
      class: 'input ai-trash__retention',
      disabled: !isAdmin || trash.loading || trash.error || trash.saving,
      'aria-label': t('settings.ai.trash.retention'),
      on: {
        change: () => { saveRetention(Number(select.value)); },
      },
    });
    for (const option of [3, 7, 14, 30]) {
      select.append(el('option', { value: String(option), text: t('settings.ai.trash.retentionOption', { n: option }) }));
    }
    select.value = String(trash.retentionDays);
    const retentionRow = el('div', { class: 'settings__row' }, [
      el('span', { class: 'settings__label', text: t('settings.ai.trash.retention') }),
      el('div', { class: 'settings__control settings__control--inline' }, [enhanceSelect(select)?.wrapper || select, countHint]),
    ]);
    const clearBtn = el('button', {
      class: 'btn btn--danger-outline ai-trash__clear',
      type: 'button',
      disabled: !isAdmin || trash.loading || trash.error || trash.saving || trash.count <= 0,
      'aria-disabled': String(trash.count <= 0),
      text: t('settings.ai.trash.clear'),
      on: { click: () => { requestClearTrash(); } },
    });
    const clearRow = el('div', { class: 'settings__row' }, [
      el('span', { class: 'settings__label', text: t('settings.ai.trash.clear') }),
      el('div', { class: 'settings__control settings__control--inline' }, [clearBtn]),
    ]);
    trashBlock.append(el('p', { class: 'ai-hint ai-trash__global', text: t('settings.ai.trash.globalHint') }));
    if (trash.error) {
      trashBlock.append(el('div', { class: 'ai-error' }, [
        el('span', { class: 'ai-error__text', role: 'alert', text: t('settings.ai.trash.loadFailed') }),
        el('button', {
          class: 'btn btn--ghost',
          type: 'button',
          text: t('settings.ai.retry'),
          on: { click: () => { loadTrash(); } },
        }),
      ]));
    }
    trashBlock.append(retentionRow, clearRow);
  }

  async function loadTrash() {
    state.trash.loading = true;
    state.trash.error = false;
    renderTrashBlock();
    try {
      const payload = await listAiTrash();
      state.trash.items = (payload && payload.items) || [];
      state.trash.count = Number(payload && payload.count) || state.trash.items.length;
      // 0.9.4（S6 · E3）：保留期以服务端为准；字段缺失或非法（<=0）才回退常量。
      const serverRetention = Number(payload && payload.retentionDays);
      state.trash.retentionDays = serverRetention > 0 ? serverRetention : TRASH_RETENTION_FALLBACK_DAYS;
    } catch {
      state.trash.error = true;
    } finally {
      state.trash.loading = false;
      state.trash.loaded = true;
      renderTrashBlock();
    }
  }

  /** 改保留期即保存（M21 §3）；读回列表，条数变少时追加「已按新保留期清理」提示。 */
  async function saveRetention(days) {
    const before = state.trash.count;
    state.trash.saving = true;
    try {
      const payload = await updateAiSettings({ trashRetentionDays: days });
      state.settings = (payload && payload.settings) || state.settings;
      state.trash.retentionDays = days;
      await loadTrash();
      let text = t('settings.ai.trash.toastRetention', { n: days });
      if (state.trash.count < before) text += ` · ${t('settings.ai.trash.retentionPruned')}`;
      toast(text, { variant: 'success' });
    } catch (err) {
      toast((err && err.message) || t('settings.ai.loadFailed'), { variant: 'danger' });
    } finally {
      state.trash.saving = false;
      renderTrashBlock();
    }
  }

  function requestClearTrash() {
    if (state.trash.count <= 0) return;
    confirmAction({
      title: t('settings.ai.trash.clearTitle'),
      text: t('settings.ai.trash.clearText', { n: state.trash.count }),
      confirmLabel: t('settings.ai.trash.clearConfirm'),
      cancelLabel: t('settings.ai.cancel'),
      danger: true,
      onConfirm: async () => {
        try {
          await clearAiTrash();
          toast(t('settings.ai.trash.toastCleared'), { variant: 'success' });
          await loadTrash();
        } catch (err) {
          toast((err && err.message) || t('settings.ai.trash.failed'), { variant: 'danger' });
        }
      },
    });
  }

  /**
   * 0.3.2（用户）：「AI设置修改，直接应用了」——开关只改暂存，不落库。
   * 点设置弹窗页脚的「应用」才调 `updateAiSettings`；点「取消/放弃更改」回到已保存值。
   */
  function stageEnabled(next) {
    const saved = Boolean(state.settings && state.settings.enabled);
    state.enabledDraft = next === saved ? null : next;
    renderService();
    if (typeof onStagedChange === 'function') onStagedChange();
  }

  /** 本页的未应用项数（只有服务总开关一项）。 */
  function pendingCount() {
    return state.enabledDraft === null ? 0 : 1;
  }

  /** 由设置弹窗的「应用」调用：失败时抛错，暂存保留，界面报错允许重试。 */
  async function applyStaged() {
    if (state.enabledDraft === null) return;
    const next = state.enabledDraft;
    const payload = await updateAiSettings(next);
    state.settings = (payload && payload.settings) || { enabled: next };
    state.enabledDraft = null;
    renderService();
    renderCreds();
    if (typeof onStagedChange === 'function') onStagedChange();
  }

  /** 由设置弹窗的「放弃更改」调用：丢掉暂存，界面回到已保存值。 */
  function discardStaged() {
    if (state.enabledDraft === null) return;
    state.enabledDraft = null;
    renderService();
    if (typeof onStagedChange === 'function') onStagedChange();
  }

  async function loadService() {
    state.settingsLoading = true;
    state.settingsError = false;
    renderService();
    try {
      const payload = await getAiSettings();
      state.settings = (payload && payload.settings) || { enabled: false };
    } catch {
      state.settingsError = true;
    } finally {
      state.settingsLoading = false;
      renderService();
    }
  }

  /* ---- ② 凭据块：列表 / 编辑器 / 令牌面板 ---- */

  const emptyDraft = () => ({
    label: '',
    grants: Object.fromEntries(calendars().map((calendar) => [calendar.id, 'hidden'])),
    timeWindow: { ...DEFAULT_TIME_WINDOW },
    fieldMask: { ...DEFAULT_FIELD_MASK },
    writeMode: 'proposal',
    // 0.4.13（用户 2026-11-04 口径 / M21 §2.3）：删除方式按凭据存，默认提案。
    deleteMode: 'proposal',
    // 0.7.12（M6 §2.1）：标签两项权限（新建与编辑共用一项、删除单列），默认提案；与日历 grants 无关。
    tagWriteMode: 'proposal',
    tagDeleteMode: 'proposal',
    // 0.4.13（M4 §4）：AI 端批准开关，默认关。旧凭据没有该字段时按 false 处理。
    agentApproval: false,
    // 0.9.1（任务书 §三·五 C.4）：附件开关，默认开（旧凭据缺字段按 true，升级后不会突然读不到）。
    allowAttachments: true,
    // 1.0.19 阶段 6：共享邀请权限。A（处理收到的共享邀请/交接请求）默认提案；B（主动发起共享邀请、移除成员）默认关。
    shareInviteMode: 'proposal',
    shareInviteOutbound: false,
    // 0.4.22（M4-0.4.22 S1）：审批页 PIN。pin 只是草稿值，pinSet 来自服务端，不回显哈希。
    pin: '',
    pinSet: false,
    clearPin: false,
    // 0.4.23（S12 ⑦）：令牌前缀掩码；新建时为空。
    tokenHint: '',
  });

  function draftFromCredential(credential) {
    const grants = {};
    for (const calendar of calendars()) {
      const level = credential && credential.grants ? credential.grants[calendar.id] : null;
      grants[calendar.id] = PERM_LEVELS.includes(level) ? level : 'hidden';
    }
    const window = (credential && credential.timeWindow) || {};
    const mask = (credential && credential.fieldMask) || {};
    return {
      label: (credential && credential.label) || '',
      grants,
      timeWindow: {
        // 0.3.3：null = 不限制，必须原样保留（Number(null) 会变成 0，不能走 isFinite 归一）。
        pastDays: window.pastDays === null
          ? null
          : (Number.isFinite(Number(window.pastDays)) ? Number(window.pastDays) : DEFAULT_TIME_WINDOW.pastDays),
        futureDays: window.futureDays === null
          ? null
          : (Number.isFinite(Number(window.futureDays)) ? Number(window.futureDays) : DEFAULT_TIME_WINDOW.futureDays),
      },
      fieldMask: {
        location: typeof mask.location === 'boolean' ? mask.location : DEFAULT_FIELD_MASK.location,
        description: typeof mask.description === 'boolean' ? mask.description : DEFAULT_FIELD_MASK.description,
        attendees: typeof mask.attendees === 'boolean' ? mask.attendees : DEFAULT_FIELD_MASK.attendees,
      },
      writeMode: credential && credential.writeMode === 'direct' ? 'direct' : 'proposal',
      // 0.4.13：旧凭据没有 deleteMode 时按 proposal 处理（后端也会补默认）。
      deleteMode: credential && credential.deleteMode === 'trash' ? 'trash' : 'proposal',
      // 0.7.12（M6 §2.1）：旧凭据没有两项标签权限时按 proposal 回读（后端也会补默认）。
      tagWriteMode: credential && credential.tagWriteMode === 'direct' ? 'direct' : 'proposal',
      tagDeleteMode: credential && credential.tagDeleteMode === 'direct' ? 'direct' : 'proposal',
      agentApproval: Boolean(credential && credential.agentApproval === true),
      // 0.9.1（C.4）：缺字段按开启处理。
      allowAttachments: !(credential && credential.allowAttachments === false),
      // 1.0.19 阶段 6：旧凭据缺字段时按默认（提案 / 关闭）回读。
      shareInviteMode: credential && credential.shareInviteMode === 'direct' ? 'direct' : 'proposal',
      shareInviteOutbound: Boolean(credential && credential.shareInviteOutbound === true),
      // 0.4.22（S1）：只拿到「是否已设置」，PIN 哈希与明文都不会下发。
      pin: '',
      pinSet: Boolean(credential && credential.pinSet === true),
      clearPin: false,
      // 0.4.23（S12 ⑦）：令牌区块只显示前缀掩码，完整令牌永远不回显。
      tokenHint: (credential && credential.tokenHint) || '',
    };
  }

  function openCreateEditor() {
    const start = () => {
      state.token = null;
      state.editor = { mode: 'create', id: null, draft: emptyDraft(), initial: null, saving: false, error: '' };
      state.editor.initial = JSON.stringify(state.editor.draft);
      renderCreds();
    };
    // 规范 §2.2：没有任何日历对 AI 可见时先确认（新建后 AI 读不到数据）。
    // 新建草稿的矩阵默认全「不可见」，所以「可见」只能按「有没有日历可选」判定。
    if (!calendars().length) {
      confirmAction({
        title: t('settings.ai.new'),
        text: t('settings.ai.noVisibleWarn'),
        confirmLabel: t('settings.ai.confirm'),
        danger: false,
        onConfirm: start,
      });
      return;
    }
    start();
  }

  function openEditEditor(credential) {
    state.editor = {
      mode: 'edit',
      id: credential.id,
      draft: draftFromCredential(credential),
      initial: JSON.stringify(draftFromCredential(credential)),
      saving: false,
      error: '',
    };
    state.token = null;
    renderCreds();
  }

  function editorDirty() {
    if (!state.editor || !state.editor.initial) return false;
    return JSON.stringify(state.editor.draft) !== state.editor.initial;
  }

  function closeEditor() {
    if (editorDirty()) {
      const label = state.editor && state.editor.draft && state.editor.draft.label
        ? state.editor.draft.label
        : t('settings.ai.editor.newTitle');
      confirmAction({
        title: t('settings.ai.editor.discardTitle'),
        text: t('settings.ai.editor.discardText', { label }),
        confirmLabel: t('settings.ai.editor.discard'),
        danger: false,
        onConfirm: () => {
          state.editor = null;
          renderCreds();
        },
      });
      return;
    }
    state.editor = null;
    renderCreds();
  }

  function renderCredsHeading() {
    const head = el('div', { class: 'settings__section-head' }, [
      el('h3', { class: 'settings__section-title', text: t('settings.ai.credentials') }),
      el('button', {
        class: 'btn btn--ghost ai-new-cred',
        type: 'button',
        disabled: state.credsLoading || !(state.settings && state.settings.enabled),
        text: t('settings.ai.new'),
        on: { click: () => openCreateEditor() },
      }),
    ]);
    return head;
  }

  function renderCredList() {
    const serviceOn = Boolean(state.settings && state.settings.enabled);
    const body = el('div', {});
    clear(credsSection);
    credsSection.append(
      renderCredsHeading(),
      // 0.6.5（用户）：AI 凭据的权限与 CalDAV 专用密码是两套，先说明再列凭据。
      el('p', { class: 'permission-hint', text: t('settings.ai.credentials.independentHint') }),
      body,
    );

    if (state.credsLoading) {
      body.setAttribute('aria-busy', 'true');
      body.append(el('p', { class: 'ai-hint', text: t('settings.ai.loading') }));
      return;
    }
    if (state.credsError) {
      body.append(el('div', { class: 'ai-error' }, [
        el('span', { class: 'ai-error__text', role: 'alert', text: t('settings.ai.loadFailed') }),
        el('button', {
          class: 'btn btn--ghost',
          type: 'button',
          text: t('settings.ai.retry'),
          on: { click: () => { loadCredentials(); } },
        }),
      ]));
      return;
    }
    if (!serviceOn) body.append(el('p', { class: 'ai-hint', text: t('settings.ai.serviceOffList') }));

    if (!state.credentials.length) {
      body.append(el('div', { class: 'ai-empty' }, [
        el('p', { class: 'ai-hint', text: t('settings.ai.empty') }),
      ]));
      return;
    }

    const list = el('div', { class: 'ai-creds', role: 'list' });
    for (const credential of state.credentials) list.append(renderCredRow(credential));
    body.append(list);
  }

  function renderCredRow(credential) {
    const revoked = Boolean(credential.revokedAt);
    /* 0.4.14（M21 第 3 版 §4）：行内标记——`对话内代办` 在前、`可直删` 在后；
       `可直删` 只看该凭据自己的 `deleteMode === 'trash'`，且至少有一个写档日历。 */
    const badges = [];
    if (credential.agentApproval === true) {
      badges.push(el('span', {
        class: 'ai-badge ai-cred-row__badge ai-badge--agent',
        title: t('settings.ai.badge.agentApprovalTitle'),
        text: t('settings.ai.badge.agentApproval'),
      }));
    }
    const deleteMode = credential.deleteMode === 'trash' ? 'trash' : 'proposal';
    const writeGrants = credential.grantSummary && Number(credential.grantSummary.write) > 0;
    if (deleteMode === 'trash' && writeGrants) {
      badges.push(el('span', {
        class: 'ai-badge ai-cred-row__badge ai-badge--direct-delete',
        title: t('settings.ai.badge.directDeleteTitle'),
        text: t('settings.ai.badge.directDelete'),
      }));
    }
    const row = el('div', {
      class: `ai-cred-row${revoked ? ' ai-cred-row--revoked' : ''}`,
      role: 'listitem',
      'data-credential-id': credential.id,
    }, [
      el('div', { class: 'ai-cred-row__meta' }, [
        el('span', { class: 'ai-cred-row__name', text: credential.label || credential.id }),
        el('span', { class: 'ai-cred-row__summary', text: credentialSummary(credential) }),
        badges.length ? el('span', { class: 'ai-cred-row__badges' }, badges) : null,
      ]),
      el('span', { class: 'ai-cred-row__used', text: relativeUsedAt(credential.lastUsedAt, now()) }),
      el('div', { class: 'ai-cred-row__actions' }, [
        revoked
          ? el('span', { class: 'ai-cred-row__revoked', text: t('settings.ai.revoked') })
          : el('button', {
            class: 'btn btn--ghost ai-cred-edit',
            type: 'button',
            text: t('settings.ai.edit'),
            on: { click: () => openEditEditor(credential) },
          }),
        // 0.3.3（用户）：「令牌吊销就直接删除」→ 按钮改成删除，点了就把这条凭据从表里去掉。
        el('button', {
          class: 'btn btn--danger ai-cred-delete',
          type: 'button',
          text: t('settings.ai.delete'),
          on: { click: () => requestDelete(credential) },
        }),
      ]),
    ]);
    return row;
  }

  function requestDelete(credential) {
    confirmAction({
      title: t('settings.ai.deleteTitle'),
      text: t('settings.ai.deleteText', { label: credential.label || credential.id }),
      confirmLabel: t('settings.ai.deleteConfirm'),
      danger: true,
      onConfirm: async () => {
        try {
          await deleteAiCredential(credential.id);
          toast(t('settings.ai.toast.deleted'), { variant: 'success' });
          await loadCredentials();
        } catch (err) {
          toast((err && err.message) || t('settings.ai.loadFailed'), { variant: 'danger' });
        }
      },
    });
  }

  function renderEditor() {
    const editor = state.editor;
    const draft = editor.draft;
    // 0.6.5（用户 2026-11-08）：保存按钮「未改动」时灰显。声明放最前，
    // 因为下面的渲染期回调（refreshModeAvailability / syncApprovalBlocks）会提前调 refreshSave()。
    let saveBtn = null;
    clear(credsSection);
    // 编辑器每次重建都会丢弃旧的回收站子块引用（0.4.14、M21 第 3 版 §2.4）。
    trashBlock = null;

    const backBtn = el('button', {
      class: 'btn btn--ghost ai-editor__back',
      type: 'button',
      text: t('settings.ai.editor.back'),
      on: { click: () => closeEditor() },
    });

    const title = el('h3', {
      class: 'settings__section-title ai-editor__title',
      text: editor.mode === 'create' ? t('settings.ai.editor.newTitle') : (draft.label || t('settings.ai.edit')),
    });

    const nameInput = el('input', {
      class: 'input ai-editor__name',
      type: 'text',
      value: draft.label,
      'aria-label': t('settings.ai.editor.name'),
      on: {
        input: () => {
          draft.label = nameInput.value;
          refreshSave();
        },
      },
    });

    /**
     * 0.4.23（M4 §S12）：凭据编辑器按区块分组。
     * 每个区块 = 标题 + 一行说明 + 内容；顺序固定，见下方 editorEl。
     */
    const block = (titleKey, hintKey, children) => el('section', { class: 'ai-block' }, [
      el('h4', { class: 'ai-block__title', text: t(titleKey) }),
      hintKey ? el('p', { class: 'ai-block__hint', text: t(hintKey) }) : null,
      ...children,
    ]);

    const nameBlock = block('settings.ai.editor.block.name', 'settings.ai.editor.block.nameHint', [nameInput]);

    /* 权限矩阵（规范 §3） */
    const matrixRows = new Map();
    const hint = el('p', { class: 'ai-hint ai-matrix__hint', role: 'status' });
    const setAllButtons = PERM_LEVELS.map((level) => el('button', {
      class: 'btn btn--ghost ai-matrix__setall-btn',
      type: 'button',
      text: permLabel(level),
      'data-level': level,
      on: {
        click: () => {
          for (const [calendarId, entry] of matrixRows) {
            // 0.9.4（S6 · 并入 0.8.47 §三·b）：订阅日历只有「只读 / 不可见」，批量设「读写」时落到只读。
            const next = entry.subscription && level === 'write' ? 'read' : level;
            draft.grants[calendarId] = next;
            entry.group.setValue(next);
          }
          hint.textContent = t('settings.ai.editor.setAllDone', { n: matrixRows.size, perm: permLabel(level) });
          refreshModeAvailability();
        },
      },
    }));
    const setAll = el('div', {
      class: 'ai-matrix__setall',
      role: 'radiogroup',
      'aria-label': t('settings.ai.editor.setAll'),
    }, [
      el('span', { class: 'ai-matrix__setall-label', text: t('settings.ai.editor.setAll') }),
      ...setAllButtons,
    ]);

    const matrixRowsEl = el('div', { class: 'ai-matrix__rows' });
    for (const calendar of calendars()) {
      // 0.9.4（S6 · 并入 0.8.47 §三·b）：订阅日历对 AI 只能「只读 / 不可见」。
      const isSubscription = Boolean(calendar.subscriptionUrl || calendar.isSubscription);
      if (isSubscription && draft.grants[calendar.id] === 'write') draft.grants[calendar.id] = 'read';
      const levels = matrixLevelsFor(calendar);
      const dot = el('span', { class: 'ai-matrix__dot', 'aria-hidden': 'true' });
      dot.style.setProperty('--cal-color', (calendar && calendar.color && colorHex(calendar.color)) || 'var(--text-3)');
      const group = segmentedRadioGroup({
        label: t('settings.ai.matrix.aria', { name: calendar.displayName || calendar.id }),
        options: levels.map((level) => ({ value: level, label: permLabel(level) })),
        value: draft.grants[calendar.id] || 'hidden',
        onChange: (next) => { draft.grants[calendar.id] = next; refreshModeAvailability(); },
      });
      matrixRows.set(calendar.id, { group, subscription: isSubscription });
      matrixRowsEl.append(el('div', { class: 'ai-matrix__row', 'data-calendar-id': calendar.id }, [
        el('div', { class: 'ai-matrix__name' }, [
          dot,
          el('span', { class: 'ai-matrix__name-text', text: calendar.displayName || calendar.id }),
        ]),
        group.node,
      ]));
    }
    const matrix = el('div', { class: 'ai-matrix' }, [setAll, matrixRowsEl, hint]);
    const matrixBlock = block('settings.ai.editor.block.matrix', 'settings.ai.editor.block.matrixHint', [matrix]);

    /* 操作方式（M21 §2 第 2 版）：两组对称模式，都按凭据存、默认都「提案」。
       行一「新建、修改」= writeMode（沿用既有字段，不改名）；行二「删除」= deleteMode（0.4.13 新增）。
       位置固定：日历权限矩阵之后、时间窗之前。切「直接通过」「回收站」都要二次确认；
       取消只回滚控件、不改草稿；切回「提案」不确认，但旁注说明回收站条目仍可恢复。 */
    const hasWriteGrant = () => Object.values(draft.grants || {}).some((level) => level === 'write');
    const serviceOn = Boolean(state.settings && state.settings.enabled);
    const modesDisabled = () => !serviceOn || !hasWriteGrant();
    /** 0.4.14：编辑器 DOM 建好后才允许同步回收站子块（模式切换、矩阵改动都会触发）。 */
    let editorReady = false;

    const writeHint = el('p', { class: 'ai-hint ai-mode__hint' });
    const deleteHint = el('p', { class: 'ai-hint ai-mode__hint' });

    function paintWriteHint(mode) {
      writeHint.replaceChildren(document.createTextNode(t('settings.ai.writeMode.hintProposal')));
      if (mode === 'direct') {
        writeHint.append(el('span', { class: 'ai-danger-hint', text: ` ${t('settings.ai.writeMode.directWarn')}` }));
      }
    }
    function paintDeleteHint(mode) {
      deleteHint.replaceChildren(document.createTextNode(t('settings.ai.deleteMode.hintProposal')));
      if (mode === 'trash') {
        deleteHint.append(el('span', { class: 'ai-danger-hint', text: ` ${t('settings.ai.deleteMode.trashWarn')}` }));
      } else {
        deleteHint.append(el('span', { class: 'ai-hint-inline', text: ` ${t('settings.ai.deleteMode.proposalHint')}` }));
      }
    }

    const writeGroup = segmentedRadioGroup({
      label: t('settings.ai.writeMode.group'),
      options: [
        { value: 'direct', label: t('settings.ai.writeMode.direct') },
        { value: 'proposal', label: t('settings.ai.writeMode.proposal') },
      ],
      value: draft.writeMode,
      disabled: modesDisabled(),
      onChange: (next) => {
        if (next === draft.writeMode) return;
        if (next === 'direct') {
          // 取消 → 视觉回滚到当前真实值（分段控件已被用户点成 direct）。
          confirmAction({
            title: t('settings.ai.writeMode.confirmTitle'),
            text: t('settings.ai.writeMode.confirmText'),
            confirmLabel: t('settings.ai.writeMode.confirmLabel'),
            cancelLabel: t('settings.ai.cancel'),
            danger: true,
            onConfirm: () => {
              draft.writeMode = 'direct';
              writeGroup.setValue('direct');
              paintWriteHint('direct');
              syncApprovalBlocks();
            },
            onCancel: () => writeGroup.setValue(draft.writeMode),
          });
          return;
        }
        draft.writeMode = 'proposal';
        writeGroup.setValue('proposal');
        paintWriteHint('proposal');
        syncApprovalBlocks();
      },
    });

    const deleteGroup = segmentedRadioGroup({
      label: t('settings.ai.deleteMode.group'),
      options: [
        { value: 'trash', label: t('settings.ai.deleteMode.trash') },
        { value: 'proposal', label: t('settings.ai.deleteMode.proposal') },
      ],
      value: draft.deleteMode,
      disabled: modesDisabled(),
      onChange: (next) => {
        if (next === draft.deleteMode) return;
        if (next === 'trash') {
          confirmAction({
            title: t('settings.ai.deleteMode.confirmTitle'),
            text: t('settings.ai.deleteMode.confirmText'),
            confirmLabel: t('settings.ai.deleteMode.confirmLabel'),
            cancelLabel: t('settings.ai.cancel'),
            danger: true,
            onConfirm: () => {
              draft.deleteMode = 'trash';
              deleteGroup.setValue('trash');
              paintDeleteHint('trash');
              syncApprovalBlocks();
              syncTrashBlock();
            },
            onCancel: () => deleteGroup.setValue(draft.deleteMode),
          });
          return;
        }
        draft.deleteMode = 'proposal';
        deleteGroup.setValue('proposal');
        paintDeleteHint('proposal');
        syncApprovalBlocks();
        syncTrashBlock();
      },
    });

    const writeRow = el('div', { class: 'settings__row ai-mode-row', 'data-mode': 'writeMode' }, [
      el('span', { class: 'settings__label', text: t('settings.ai.writeMode.group') }),
      el('div', { class: 'settings__control' }, [writeGroup.node, writeHint]),
    ]);
    const deleteRow = el('div', { class: 'settings__row ai-mode-row', 'data-mode': 'deleteMode' }, [
      el('span', { class: 'settings__label', text: t('settings.ai.deleteMode.group') }),
      el('div', { class: 'settings__control' }, [deleteGroup.node, deleteHint]),
    ]);
    const modeNotes = el('div', { class: 'ai-mode__notes' });

    /** 只读凭据（没有 write 档）与 AI 接入关闭：两组都禁用并旁注（不隐藏，避免布局跳动）。 */
    function refreshModeAvailability() {
      const disabled = modesDisabled();
      writeGroup.setDisabled(disabled);
      deleteGroup.setDisabled(disabled);
      writeRow.classList.toggle('ai-mode-row--disabled', disabled);
      deleteRow.classList.toggle('ai-mode-row--disabled', disabled);
      // 0.7.12：标签两项只看 AI 接入开关，不看日历写档（只读凭据也能直写标签）。
      for (const entry of tagModeRows) {
        entry.group.setDisabled(!serviceOn);
        entry.row.classList.toggle('ai-mode-row--disabled', !serviceOn);
      }
      clear(modeNotes);
      if (!serviceOn) {
        modeNotes.append(el('p', { class: 'ai-hint', text: t('settings.ai.deleteMode.disabled') }));
      } else if (!hasWriteGrant()) {
        modeNotes.append(el('p', { class: 'ai-hint', text: t('settings.ai.deleteMode.readonly') }));
      }
      syncTrashBlock();
      refreshSave();
    }

    paintWriteHint(draft.writeMode);
    paintDeleteHint(draft.deleteMode);

    /* 0.7.12（M6 §2.4，用户「新建和编辑还在一起，和日历权限一致」）：标签两项权限。
       标签是全局注册表，与日历 grants 无关，所以不受「没有 write 档」限制，只跟 AI
       接入开关走；两项各自独立、默认「提案」。 */
    const tagModeRows = [];
    function buildTagModeRow({ key, titleKey, hintKey, op }) {
      const hint = el('p', { class: 'ai-hint ai-mode__hint' });
      const paint = (mode) => {
        hint.replaceChildren(document.createTextNode(t(hintKey)));
        if (mode === 'direct') {
          hint.append(el('span', { class: 'ai-danger-hint', text: ` ${t('settings.ai.tagMode.directWarn')}` }));
        }
      };
      const group = segmentedRadioGroup({
        label: t(titleKey),
        options: [
          { value: 'direct', label: t('settings.ai.writeMode.direct') },
          { value: 'proposal', label: t('settings.ai.writeMode.proposal') },
        ],
        value: draft[key],
        disabled: !serviceOn,
        onChange: (next) => {
          if (next === draft[key]) return;
          if (next === 'direct') {
            confirmAction({
              title: t('settings.ai.tagMode.confirmTitle'),
              text: t('settings.ai.tagMode.confirmText'),
              confirmLabel: t('settings.ai.writeMode.confirmLabel'),
              cancelLabel: t('settings.ai.cancel'),
              danger: true,
              onConfirm: () => { draft[key] = 'direct'; group.setValue('direct'); paint('direct'); refreshSave(); },
              onCancel: () => group.setValue(draft[key]),
            });
            return;
          }
          draft[key] = 'proposal';
          group.setValue('proposal');
          paint('proposal');
          refreshSave();
        },
      });
      paint(draft[key]);
      const row = el('div', { class: 'settings__row ai-mode-row', 'data-mode': key, 'data-tag-op': op }, [
        el('span', { class: 'settings__label', text: t(titleKey) }),
        el('div', { class: 'settings__control' }, [group.node, hint]),
      ]);
      tagModeRows.push({ group, row });
      return row;
    }
    const tagRows = el('div', { class: 'ai-tag-modes', 'data-tag-modes': '' }, [
      buildTagModeRow({ key: 'tagWriteMode', titleKey: 'settings.ai.tagMode.write', hintKey: 'settings.ai.tagMode.writeHint', op: 'write' }),
      buildTagModeRow({ key: 'tagDeleteMode', titleKey: 'settings.ai.tagMode.delete', hintKey: 'settings.ai.tagMode.deleteHint', op: 'delete' }),
    ]);
    const tagModesBlock = block('settings.ai.editor.block.tags', 'settings.ai.editor.block.tagsHint', [tagRows]);

    refreshModeAvailability();

    /* 0.9.1（任务书 §三·五 C.4）：凭据级「附件」开关，默认开。
       关闭后 list_attachments / get_attachment / create_attachment_upload_link
       统一回 attachment_forbidden（用户 2026-11-20「凭证下可以设置附件开关」）。 */
    const attachSwitch = switchControl({
      checked: draft.allowAttachments !== false,
      ariaLabel: t('settings.ai.credential.attachments'),
      onChange: (next) => {
        draft.allowAttachments = next;
        refreshSave();
      },
    });
    const attachRow = el('div', { class: 'settings__row ai-switch-row', 'data-mode': 'allowAttachments' }, [
      el('span', { class: 'settings__label', text: t('settings.ai.credential.attachments') }),
      el('div', { class: 'settings__control' }, [attachSwitch.node]),
    ]);
    const attachHint = el('p', { class: 'ai-hint', text: t('settings.ai.credential.attachmentsHint') });

    const operationBlock = block('settings.ai.editor.block.operation', 'settings.ai.editor.block.operationHint', [
      writeRow,
      deleteRow,
      attachRow,
      attachHint,
      modeNotes,
    ]);

    /* 0.7.12（M6 §2.4）：日历权限与标签权限之间加一条分隔线（同一编辑器里的两套权限）。
       间距由 .ai-editor__body 的 flex gap 提供，元素本身只画 1px 边框。 */
    const permissionsDivider = el('div', {
      class: 'ai-editor__divider',
      'data-ai-divider': 'permissions',
      'aria-hidden': 'true',
    });

    /* 0.4.13（M4 §4、M21 §4）：AI 端批准开关，默认关；打开必须二次确认，取消回滚。 */
    const agentSwitch = switchControl({
      checked: draft.agentApproval === true,
      ariaLabel: t('settings.ai.agentApproval.label'),
      onChange: (next) => {
        if (!next) {
          draft.agentApproval = false;
          syncApprovalBlocks();
          return;
        }
        confirmAction({
          title: t('settings.ai.agentApproval.confirmTitle'),
          text: t('settings.ai.agentApproval.confirmText'),
          confirmLabel: t('settings.ai.agentApproval.confirmLabel'),
          cancelLabel: t('settings.ai.cancel'),
          danger: true,
          onConfirm: () => { draft.agentApproval = true; syncApprovalBlocks(); },
          onCancel: () => { agentSwitch.input.checked = draft.agentApproval === true; },
        });
      },
    });
    const agentBlock = el('div', { class: 'ai-approval__switch' }, [
      el('div', { class: 'settings__row' }, [
        el('span', { class: 'settings__label', text: t('settings.ai.agentApproval.label') }),
        el('div', { class: 'settings__control' }, [agentSwitch.node]),
      ]),
      el('p', { class: 'ai-hint', text: t('settings.ai.agentApproval.hint') }),
      /* 0.4.18 M4 §5：有的客户端会弹确认框，行为与文字确认一致，用户要知道差别。 */
      el('p', { class: 'ai-hint', text: t('settings.ai.agentApproval.clientHint') }),
    ]);

    /* 0.4.22（M4-0.4.22 S1）：审批页 4 位 PIN。服务端只存 bcrypt 哈希，编辑时只显示「已设置」。 */
    const pinInput = el('input', {
      class: 'input ai-pin__input',
      type: 'password',
      inputmode: 'numeric',
      maxlength: '4',
      autocomplete: 'one-time-code',
      value: draft.pin || '',
      placeholder: t('settings.ai.credential.pin.placeholder'),
      'aria-label': t('settings.ai.credential.pin.label'),
      on: {
        input: () => {
          const digits = String(pinInput.value || '').replace(/\D+/g, '').slice(0, 4);
          if (digits !== pinInput.value) pinInput.value = digits;
          draft.pin = digits;
          if (digits) draft.clearPin = false;
          paintPin();
          refreshSave();
        },
      },
    });
    const pinState = el('span', { class: 'ai-pin__state', text: '' });
    const pinClearBtn = el('button', {
      class: 'btn btn--ghost ai-pin__clear',
      type: 'button',
      text: t('settings.ai.credential.pin.clear'),
      on: {
        click: () => {
          confirmAction({
            title: t('settings.ai.credential.pin.clearConfirmTitle'),
            text: t('settings.ai.credential.pin.clearConfirmText'),
            confirmLabel: t('settings.ai.credential.pin.clearConfirmLabel'),
            cancelLabel: t('settings.ai.cancel'),
            danger: true,
            onConfirm: () => {
              draft.clearPin = true;
              draft.pin = '';
              draft.pinSet = false;
              pinInput.value = '';
              paintPin();
              refreshSave();
            },
          });
        },
      },
    });
    function paintPin() {
      const hasDraft = Boolean(draft.pin);
      pinInput.placeholder = t(draft.pinSet && !hasDraft
        ? 'settings.ai.credential.pin.setPlaceholder'
        : 'settings.ai.credential.pin.placeholder');
      pinClearBtn.hidden = !draft.pinSet || draft.clearPin || hasDraft;
      /* 0.4.24（M4-0.4.24 §S17）：已设置时输入框占位已写「已设置（留空不改）」，不再重复显示
         「已设置」状态字（它也挤掉输入框宽度：375 宽下占位只剩约 132px，而需要 144px）。
         只保留「保存后清除」这一条非重复的草稿态提示；有草稿时不显示状态字。 */
      pinState.textContent = hasDraft
        ? ''
        : (draft.clearPin ? t('settings.ai.credential.pin.willClear') : '');
      pinState.hidden = !pinState.textContent;
      pinClearBtn.disabled = Boolean(editor.saving);
    }
    paintPin();
    /* 0.4.24（M4-0.4.24 §S14）：PIN 行固定「标签 + 输入 + 清除」一行；≤520 标签独占一行，
       控件行（输入 + 清除）仍单行且按钮靠右。 */
    const pinBlock = el('div', { class: 'ai-pin' }, [
      el('div', { class: 'settings__row ai-row--inline ai-pin__row' }, [
        el('span', { class: 'settings__label', text: t('settings.ai.credential.pin.label') }),
        el('div', { class: 'settings__control' }, [pinInput, pinState, pinClearBtn]),
      ]),
      el('p', { class: 'ai-hint', text: t('settings.ai.credential.pin.hint') }),
    ]);

    /* 0.4.23（M4 §S11/S13）：代办批准只在至少一项操作方式为「提案」时出现；
       打开开关后才显示 PIN 区块。两者都不是提案时，草稿也归一化为关闭并清 PIN。 */
    const approvalAllowed = () => draft.writeMode === 'proposal' || draft.deleteMode === 'proposal';
    const approvalBlock = block('settings.ai.editor.block.approval', null, [agentBlock, pinBlock]);
    function syncApprovalBlocks() {
      const allowed = approvalAllowed();
      if (!allowed) {
        draft.agentApproval = false;
        draft.pin = '';
        draft.pinSet = false;
        draft.clearPin = false;
        agentSwitch.input.checked = false;
        pinInput.value = '';
        paintPin();
      }
      approvalBlock.hidden = !allowed;
      pinBlock.hidden = !allowed || draft.agentApproval !== true;
      refreshSave();
    }
    syncApprovalBlocks();

    /* 1.0.19 阶段 6：共享邀请权限。
       A「处理收到的共享邀请与交接请求」分提案/直接通过，默认提案；
       B「主动发起共享邀请、移除成员」独立开关，默认关，打开后仍要用户在一次性审批页点确认。 */
    const shareModeHint = el('p', { class: 'ai-hint ai-mode__hint' });
    function paintShareModeHint(mode) {
      shareModeHint.replaceChildren(document.createTextNode(t('settings.ai.shareMode.hintProposal')));
      if (mode === 'direct') {
        shareModeHint.append(el('span', { class: 'ai-danger-hint', text: ` ${t('settings.ai.shareMode.directWarn')}` }));
      }
    }
    const shareModeGroup = segmentedRadioGroup({
      label: t('settings.ai.shareMode.group'),
      options: [
        { value: 'proposal', label: t('settings.ai.shareMode.proposal') },
        { value: 'direct', label: t('settings.ai.shareMode.direct') },
      ],
      value: draft.shareInviteMode,
      disabled: !serviceOn,
      onChange: (next) => {
        if (next === draft.shareInviteMode) return;
        if (next === 'direct') {
          confirmAction({
            title: t('settings.ai.shareMode.confirmTitle'),
            text: t('settings.ai.shareMode.confirmText'),
            confirmLabel: t('settings.ai.shareMode.confirmLabel'),
            cancelLabel: t('settings.ai.cancel'),
            danger: true,
            onConfirm: () => {
              draft.shareInviteMode = 'direct';
              shareModeGroup.setValue('direct');
              paintShareModeHint('direct');
              refreshSave();
            },
            onCancel: () => shareModeGroup.setValue(draft.shareInviteMode),
          });
          return;
        }
        draft.shareInviteMode = 'proposal';
        shareModeGroup.setValue('proposal');
        paintShareModeHint('proposal');
        refreshSave();
      },
    });
    paintShareModeHint(draft.shareInviteMode);
    const shareModeRow = el('div', { class: `settings__row ai-mode-row${serviceOn ? '' : ' ai-mode-row--disabled'}`, 'data-mode': 'shareInviteMode' }, [
      el('span', { class: 'settings__label', text: t('settings.ai.shareMode.group') }),
      el('div', { class: 'settings__control' }, [shareModeGroup.node, shareModeHint]),
    ]);
    const shareOutboundSwitch = switchControl({
      checked: draft.shareInviteOutbound === true,
      disabled: !serviceOn,
      ariaLabel: t('settings.ai.shareOutbound.label'),
      onChange: (next) => {
        draft.shareInviteOutbound = next === true;
        refreshSave();
      },
    });
    const shareOutboundRow = el('div', { class: 'settings__row ai-switch-row', 'data-mode': 'shareInviteOutbound' }, [
      el('span', { class: 'settings__label', text: t('settings.ai.shareOutbound.label') }),
      el('div', { class: 'settings__control' }, [shareOutboundSwitch.node]),
    ]);
    const shareOutboundHint = el('p', { class: 'ai-hint', text: t('settings.ai.shareOutbound.hint') });
    const shareBlock = block('settings.ai.editor.block.share', 'settings.ai.editor.block.shareHint', [
      shareModeRow,
      shareOutboundRow,
      shareOutboundHint,
    ]);

    /* 时间窗（规范 §2.3；0.3.3 用户：「过去日期和未来日期可以无限制」） */
    const buildWindowSide = ({ key, labelKey, limits, ariaKey }) => {
      const unlimited = draft.timeWindow[key] === null;
      const input = numberInput({
        class: 'input input--number ai-window__input',
        min: String(limits.min),
        max: limits.max === undefined ? undefined : String(limits.max),
        step: '1',
        value: unlimited ? '' : String(draft.timeWindow[key]),
        disabled: unlimited,
        'aria-label': t(ariaKey),
        on: {
          blur: () => {
            if (draft.timeWindow[key] === null) return;
            draft.timeWindow[key] = clampDays(input.value, limits, DEFAULT_TIME_WINDOW[key]);
            input.value = String(draft.timeWindow[key]);
            refreshSave();
          },
          input: () => {
            const parsed = Number.parseInt(input.value, 10);
            if (Number.isFinite(parsed)) draft.timeWindow[key] = Math.max(limits.min, parsed);
            refreshSave();
          },
        },
      });
      guardNumberInput(input, { min: limits.min, max: limits.max ?? Infinity });
      const unlimitedInput = el('input', {
        type: 'checkbox',
        class: 'ai-window__unlimited',
        checked: unlimited,
        'aria-label': t(ariaKey === 'settings.ai.editor.pastDays'
          ? 'settings.ai.editor.pastUnlimited'
          : 'settings.ai.editor.futureUnlimited'),
        on: {
          change: () => {
            if (unlimitedInput.checked) {
              draft.timeWindow[key] = null;
              input.value = '';
              input.disabled = true;
            } else {
              draft.timeWindow[key] = DEFAULT_TIME_WINDOW[key];
              input.value = String(draft.timeWindow[key]);
              input.disabled = false;
            }
            refreshSave();
          },
        },
      });
      return el('label', { class: 'ai-window__field' }, [
        el('span', { class: 'ai-window__label', text: t(labelKey) }),
        input,
        el('span', { class: 'ai-window__unlimited-wrap' }, [
          unlimitedInput,
          el('span', { class: 'ai-window__unlimited-text', text: t('settings.ai.editor.unlimited') }),
        ]),
      ]);
    };
    const windowBlock = block('settings.ai.editor.block.window', 'settings.ai.editor.block.windowHint', [
      el('div', { class: 'ai-window' }, [
        buildWindowSide({ key: 'pastDays', labelKey: 'settings.ai.editor.pastDays', limits: PAST_DAYS_LIMITS, ariaKey: 'settings.ai.editor.pastDays' }),
        buildWindowSide({ key: 'futureDays', labelKey: 'settings.ai.editor.futureDays', limits: FUTURE_DAYS_LIMITS, ariaKey: 'settings.ai.editor.futureDays' }),
      ]),
    ]);

    /* 字段开关（规范 §2.3） */
    const fieldRows = FIELD_KEYS.map((key) => el('div', { class: 'settings__row ai-field-row' }, [
      el('span', { class: 'settings__label', text: t(`settings.ai.field.${key}`) }),
      el('div', { class: 'settings__control' }, [
        switchControl({
          checked: draft.fieldMask[key],
          ariaLabel: t(`settings.ai.field.${key}`),
          onChange: (next) => { draft.fieldMask[key] = next; refreshSave(); },
        }).node,
      ]),
    ]));
    const fieldsBlock = block('settings.ai.editor.block.fields', 'settings.ai.editor.block.fieldsHint', fieldRows);

    /* 0.4.23（M4 §S12 ⑦）：令牌区块只显示前缀掩码；完整令牌永远不回显。
       「重置」沿用既有 REST：用同一份配置新建凭据，再删除旧凭据（不新增接口）。 */
    const tokenMask = el('span', { class: 'ai-token__mask', text: draft.tokenHint ? `${draft.tokenHint}••••••••` : '—' });
    const resetTokenBtn = el('button', {
      class: 'btn btn--ghost ai-token__reset',
      type: 'button',
      text: t('settings.ai.editor.block.tokenReset'),
      disabled: editor.mode !== 'edit' || Boolean(editor.saving),
      on: { click: () => requestResetToken() },
    });
    const tokenBlock = block('settings.ai.editor.block.token', 'settings.ai.editor.block.tokenHint', [
      /* 0.4.24（M4-0.4.24 §S14）：令牌行同样固定在「标签 + 掩码 + 重置令牌」一行。 */
      el('div', { class: 'settings__row ai-row--inline ai-token__row' }, [
        el('span', { class: 'settings__label', text: t('settings.ai.editor.block.token') }),
        el('div', { class: 'settings__control' }, [tokenMask, resetTokenBtn]),
      ]),
    ]);

    /* 0.4.23（M4 §S12 ⑧）：删除凭据置底、危险色。 */
    const deleteCredBtn = el('button', {
      class: 'btn btn--danger-outline ai-editor__delete',
      type: 'button',
      text: t('settings.ai.editor.block.deleteBtn'),
      on: { click: () => requestEditorDelete() },
    });
    const deleteBlock = block('settings.ai.editor.block.delete', 'settings.ai.editor.block.deleteHint', [deleteCredBtn]);

    const errorLine = el('p', { class: 'ai-editor__error', role: 'alert', text: editor.error || '' });
    /**
 * 0.6.5：名称合法 + 有改动才可保存。
     * 新建态不要求改动（打开就是为了新建），编辑态与关闭时的放弃确认共用 editorDirty()。
     */
    function canSave() {
      if (!draft.label || !draft.label.trim()) return false;
      return editor.mode === 'create' || editorDirty();
    }
    /** 0.6.5：重算保存按钮的 disabled 与「没有改动」提示。 */
    function refreshSave() {
      if (!saveBtn) return;
      const ok = canSave();
      saveBtn.disabled = !ok || Boolean(editor.saving);
      if (!ok && editor.mode === 'edit' && draft.label && draft.label.trim() && !editorDirty()) {
        saveBtn.title = t('settings.ai.editor.noChanges');
      } else {
        saveBtn.removeAttribute('title');
      }
    }
    saveBtn = el('button', {
      class: 'btn btn--primary ai-editor__save',
      type: 'button',
      disabled: !canSave() || editor.saving,
      text: editor.saving ? t('settings.ai.editor.saving') : t('settings.ai.editor.save'),
      on: { click: () => saveEditor() },
    });
    // 0.6.5：首帧就按「是否改动」定灰显与提示（编辑态打开即灰）。
    refreshSave();

    const cancelBtn = el('button', {
      class: 'btn ai-editor__cancel',
      type: 'button',
      text: t('settings.ai.cancel'),
      on: { click: () => closeEditor() },
    });

    const bodyEl = el('div', { class: 'ai-editor__body' }, [
      nameBlock,
      matrixBlock,
      windowBlock,
      fieldsBlock,
      operationBlock,
      permissionsDivider,
      tagModesBlock,
      approvalBlock,
      shareBlock,
      tokenBlock,
      deleteBlock,
      errorLine,
    ]);
    const footerEl = el('div', { class: 'ai-editor__actions ai-editor__footer' }, [saveBtn, cancelBtn]);
    const editorEl = el('div', { class: 'ai-editor' }, [
      el('div', { class: 'ai-editor__head' }, [backBtn, title]),
      bodyEl,
      footerEl,
    ]);
    credsSection.append(editorEl);
    editorReady = true;

    /**
     * 0.6.5（用户 2026-11-08）：保存条吸底会盖住最后一行，按实测高度给正文留底。
     * CSS 只读 `--ai-editor-foot-h`（外加 52px 兜底），不再写死第二套高度。
     */
    function syncFootHeight() {
      const h = footerEl.getBoundingClientRect ? footerEl.getBoundingClientRect().height : 0;
      if (h > 0) editorEl.style.setProperty('--ai-editor-foot-h', `${Math.round(h)}px`);
    }
    syncFootHeight();
    // 首帧后布局才稳定（字体加载、软键盘、屏幕旋转）；只在编辑器还在文档里时写。
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    raf(() => {
      if (editorEl.isConnected) syncFootHeight();
    });
    if (typeof ResizeObserver === 'function') {
      const footObserver = new ResizeObserver(() => syncFootHeight());
      footObserver.observe(footerEl);
      editorEl.__footObserver = footObserver;
    }

    /**
     * 0.4.14（M21 第 3 版 §2.4）：回收站子块的出现条件 = 该凭据「删除」为回收站 + 有写档日历。
     * 只读凭据不渲染（§2.7）；AI 接入关闭时照常渲染并可用（§2.4）。
     * 位置固定在「操作方式」块之后、「代办批准」块之前。
     */
    function syncTrashBlock() {
      if (!editorReady) return;
      const should = draft.deleteMode === 'trash' && hasWriteGrant();
      if (!should) {
        if (trashBlock) {
          trashBlock.remove();
          trashBlock = null;
        }
        return;
      }
      if (!trashBlock) {
        trashBlock = el('div', { class: 'ai-block ai-block--trash' });
        bodyEl.insertBefore(trashBlock, approvalBlock);
      }
      renderTrashBlock();
      if (!state.trash.loaded && !state.trash.loading) loadTrash();
    }

    function buildPayload() {
      const effectiveApproval = approvalAllowed() && draft.agentApproval === true;
      const payload = {
        label: draft.label.trim(),
        grants: { ...draft.grants },
        timeWindow: { ...draft.timeWindow },
        fieldMask: { ...draft.fieldMask },
        writeMode: draft.writeMode,
        deleteMode: draft.deleteMode,
        // 0.7.12（M6 §2.1）：标签两项按凭据存，脏判定与保存都要带上。
        tagWriteMode: draft.tagWriteMode,
        tagDeleteMode: draft.tagDeleteMode,
        agentApproval: effectiveApproval,
        // 0.9.1（C.4）：附件开关按凭据存，脏判定与保存都带上。
        allowAttachments: draft.allowAttachments !== false,
        // 1.0.19 阶段 6：共享邀请权限。
        shareInviteMode: draft.shareInviteMode === 'direct' ? 'direct' : 'proposal',
        shareInviteOutbound: draft.shareInviteOutbound === true,
      };
      if (effectiveApproval && draft.pin) payload.pin = draft.pin;
      else if (editor.mode === 'edit' && (draft.clearPin || !effectiveApproval)) payload.clearPin = true;
      return payload;
    }

    /**
     * 0.4.23（S12 ⑦）：重置令牌 = 用同一份配置新建凭据再删除旧凭据（不改后端接口）。
     * 新令牌只在响应里出现一次；失败时回滚新建的凭据，旧凭据不受影响。
     */
    function requestResetToken() {
      const current = state.editor;
      if (!current || current.mode !== 'edit' || current.saving) return;
      if (draft.pinSet && !draft.pin) {
        current.error = t('settings.ai.editor.block.tokenResetPin');
        renderCreds();
        return;
      }
      confirmAction({
        title: t('settings.ai.editor.block.tokenResetTitle'),
        text: t('settings.ai.editor.block.tokenResetText'),
        confirmLabel: t('settings.ai.editor.block.tokenResetLabel'),
        cancelLabel: t('settings.ai.cancel'),
        danger: true,
        onConfirm: async () => {
          current.saving = true;
          renderCreds();
          let fresh = null;
          try {
            const created = await createAiCredential(buildPayload());
            fresh = created && created.credential;
            if (!fresh) throw new Error(t('settings.ai.editor.block.tokenResetFailed'));
            await deleteAiCredential(current.id);
            state.credentials = [fresh, ...state.credentials.filter((item) => item.id !== current.id)];
            state.editor = null;
            state.token = { value: (created && created.token) || '', credential: fresh };
            toast(t('settings.ai.toast.saved'), { variant: 'success' });
            renderCreds();
          } catch {
            if (fresh) {
              try { await deleteAiCredential(fresh.id); } catch { /* 保留旧凭据即可 */ }
            }
            current.saving = false;
            current.error = t('settings.ai.editor.block.tokenResetFailed');
            renderCreds();
          }
        },
      });
    }

    /** 0.4.23（S12 ⑧）：编辑器内删除凭据，删完回列表。 */
    function requestEditorDelete() {
      const current = state.editor;
      if (!current || current.mode !== 'edit' || current.saving) return;
      confirmAction({
        title: t('settings.ai.editor.block.deleteTitle'),
        text: t('settings.ai.editor.block.deleteText', { label: draft.label || draft.tokenHint || '' }),
        confirmLabel: t('settings.ai.editor.block.deleteLabel'),
        cancelLabel: t('settings.ai.cancel'),
        danger: true,
        onConfirm: async () => {
          current.saving = true;
          renderCreds();
          try {
            await deleteAiCredential(current.id);
            state.credentials = state.credentials.filter((item) => item.id !== current.id);
            state.editor = null;
            toast(t('settings.ai.toast.deleted'), { variant: 'success' });
            renderCreds();
          } catch (err) {
            current.saving = false;
            current.error = (err && err.message) || t('settings.ai.loadFailed');
            renderCreds();
          }
        },
      });
    }

    syncTrashBlock();
  }

  async function saveEditor() {
    const editor = state.editor;
    if (!editor) return;
    const draft = editor.draft;
    // 0.4.23（M4 §S11/S13）：代办批准只在至少一项操作方式为「提案」时生效；
    // 保存时归一化，避免把「直接通过 + 回收站」的开关或 PIN 留在凭据上。
    const effectiveApproval = (draft.writeMode === 'proposal' || draft.deleteMode === 'proposal')
      && draft.agentApproval === true;
    // 0.4.22（S1）：PIN 要么留空（不修改），要么正好 4 位数字。
    if (effectiveApproval && draft.pin && !/^\d{4}$/.test(draft.pin)) {
      editor.error = t('settings.ai.credential.pin.invalid');
      renderCreds();
      return;
    }
    const payload = {
      label: draft.label.trim(),
      grants: { ...draft.grants },
      timeWindow: { ...draft.timeWindow },
      fieldMask: { ...draft.fieldMask },
      writeMode: draft.writeMode,
      // 0.4.13：两组操作方式都按凭据存，脏判定与保存都必须带上删除方式。
      deleteMode: draft.deleteMode,
      // 0.7.12（M6 §2.1）：标签两项权限。
      tagWriteMode: draft.tagWriteMode,
      tagDeleteMode: draft.tagDeleteMode,
      agentApproval: effectiveApproval,
      // 0.9.1（C.4）：附件开关按凭据存。
      allowAttachments: draft.allowAttachments !== false,
      // 1.0.19 阶段 6：共享邀请权限。
      shareInviteMode: draft.shareInviteMode === 'direct' ? 'direct' : 'proposal',
      shareInviteOutbound: draft.shareInviteOutbound === true,
    };
    // 0.4.22：只在有值时带 pin；编辑态点过「清除」或代办批准不生效时清 PIN。
    if (effectiveApproval && draft.pin) payload.pin = draft.pin;
    else if (editor.mode === 'edit' && (draft.clearPin || !effectiveApproval)) payload.clearPin = true;
    editor.saving = true;
    editor.error = '';
    renderCreds();
    try {
      if (editor.mode === 'create') {
        const result = await createAiCredential(payload);
        const credential = result && result.credential;
        if (credential) state.credentials = [credential, ...state.credentials];
        state.editor = null;
        // 明文令牌只在创建响应里出现一次（规范 §4）。
        state.token = { value: (result && result.token) || '', credential };
        toast(t('settings.ai.toast.saved'), { variant: 'success' });
      } else {
        const result = await updateAiCredential(editor.id, payload);
        const credential = result && result.credential;
        if (credential) {
          state.credentials = state.credentials.map((item) => (item.id === credential.id ? credential : item));
        }
        state.editor = null;
        toast(t('settings.ai.toast.saved'), { variant: 'success' });
      }
      renderCreds();
    } catch (err) {
      editor.saving = false;
      editor.error = (err && err.message) || t('settings.ai.loadFailed');
      renderCreds();
    }
  }

  function renderToken() {
    const tokenValue = (state.token && state.token.value) || '';
    clear(credsSection);
    const input = el('input', {
      class: 'input ai-token__value',
      type: 'text',
      readonly: true,
      value: tokenValue,
      'aria-label': t('settings.ai.token.title'),
    });
    input.style.userSelect = 'all';
    const copyBtn = el('button', {
      class: 'btn ai-token__copy',
      type: 'button',
      'aria-label': t('settings.ai.copyTokenAria'),
      html: icon('copy', { size: 'sm' }) + `<span>${t('settings.action.copy')}</span>`,
      on: {
        click: async () => {
          try {
            if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard');
            await navigator.clipboard.writeText(input.value);
            toast(t('settings.ai.toast.tokenCopied'), { variant: 'success' });
          } catch {
            input.focus();
            try { input.select(); } catch { /* unsupported */ }
            toast(t('settings.copyFailed'), { variant: 'danger' });
          }
        },
      },
    });
    const ackBtn = el('button', {
      class: 'btn btn--primary ai-token__ack',
      type: 'button',
      text: t('settings.ai.token.ack'),
      on: {
        click: () => {
          state.token = null;
          renderCreds();
        },
      },
    });
    const panel = el('div', { class: 'ai-token', 'aria-live': 'polite' }, [
      el('p', { class: 'ai-token__warn', text: t('settings.ai.token.title') }),
      el('p', { class: 'ai-hint', text: t('settings.ai.token.text') }),
      el('div', { class: 'settings__inline' }, [input, copyBtn]),
      el('div', { class: 'ai-editor__actions' }, [ackBtn]),
    ]);
    credsSection.append(panel);
    input.focus();
    try { input.select(); } catch { /* unsupported */ }
  }

  function renderCreds() {
    if (state.token) return renderToken();
    if (state.editor) return renderEditor();
    return renderCredList();
  }

  async function loadCredentials() {
    state.credsLoading = true;
    state.credsError = false;
    renderCreds();
    try {
      const payload = await listAiCredentials();
      state.credentials = (payload && payload.credentials) || [];
    } catch {
      state.credsError = true;
    } finally {
      state.credsLoading = false;
      renderCreds();
    }
  }

  /* ---- 首次加载 ---- */

  async function refresh() {
    if (!state.settings && !state.settingsLoading) await loadService();
    await loadCredentials();
    loaded = true;
  }

  renderService();
  renderCreds();

  return {
    page,
    refresh,
    pendingCount,
    applyStaged,
    discardStaged,
    get loaded() { return loaded; },
  };
}
