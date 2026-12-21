/**
 * Item editor modal — create / edit / delete a single event, out-of-office
 * block, or task. All three share one window: a segmented toggle (shown only
 * while creating) switches between them in place, so the user never loses their
 * typing to a different dialog. Tasks live in their own store (see
 * store.saveTask), so task mode routes its own save/delete but reuses the same
 * shared fields (title, all-day, date, notes, color).
 *
 * The modal owns its DOM and talks to the store directly; after any mutation
 * it invokes `onChange` so the app can re-render the active view. Deletions are
 * non-blocking with an Undo toast rather than a confirm dialog.
 */
import { el, clear, linkify } from './dom.js';
import { switchNode } from './switch-field.js';
import { icon } from './icons.js';
import { openContextMenu } from './context-menu.js';
// 0.7.0：详情卡标题前显示「emoji 名称」；注册表镜像由 store.loadTags() 维护。
import { categoryTagName, isSharedCalendar, tagCategoryLabel, tagForRecord, tagDisplayName, titleWithoutTagEmoji } from './store.js';
import { splitTagTitle } from './tag-display.js';
// 0.8.39：农历日期 / 规则说明的唯一实现（详情卡与搜索结果共用）。
import { lunarHintText } from './lunar-text.js';
// 0.7.5（用户「下拉菜单的分组也可以折叠」）：与筛选面板下拉共用折叠状态。
import { expandAllGroups, isGroupCollapsed, toggleGroupCollapsed } from './tag-dropdown-collapse.js';
import { enhanceSelect, closeAllOpenMenus } from './select-listbox.js';
// 0.7.7（用户「名称和地点能选之前写过的」）：标题与地点下方的历史候选。
import { createTextSuggest, stripLeadingEmoji } from './text-suggest.js';
import { toast } from './toast.js';
import { closeOnBackdrop } from './scrim.js';
import { guestLabel, sharedMemberRows } from './lib/shared-members.js';
import { EVENT_COLORS, DEFAULT_COLOR, categoryLabel, colorHex, customColorSwatch } from './colors.js';
import { openCalendarName } from './calendar-dialog.js';
import {
  buildPresets,
  matchPreset,
  describeRecurrence,
  normalizeRecurrence,
  isScheduledOccurrence,
  materializeOccurrence,
  countScheduledBefore,
} from './recurrence.js';
import { openCustomRecurrence, openScopeDialog, mountDialog } from './recurrence-dialog.js';
import { isBlocked, isOfflineError } from './offline.js';
import {
  toDateInputValue,
  toTimeInputValue,
  fromDateTimeInputs,
  startOfDay,
  endOfDay,
  addDays,
  diffCalendarDays,
  roundToNearestMinutes,
  addMinutes,
  isSameDay,
  formatTime,
  formatTimeRange,
  formatFullDate,
  formatDateRange,
  formatTimeInZone,
  isValidTimeZone,
  tzLabel,
  tzOffsetLabel,
} from './date-utils.js';
// 0.9.0（用户「附件总归对应一个日程」）：附件按某一次挂；列表、上传、删除走这几个封装。
import { attachmentUrl, copyAttachmentsFromFolder, deleteAttachment, getAttachmentUsage, getInstanceAttachmentSettings, listAttachments, testFolder, uploadAttachment } from './api-client.js';
import { openAttachmentViewer } from './attachment-viewer.js';
// 0.9.1（任务书 §三·六 D）：绑定 NAS 文件夹时用的是只读浏览层。
import { openFolderBrowser } from './folder-browser.js';
import { createTimeField, ownsEscape } from './time-field.js';
// 0.9.25（R24）：全站日期唯一入口。
import { createDateFieldButton } from './date-field.js';
import { closeDatePopover } from './date-popover.js';
// 0.8.36：任务重复的推进判断（与 store.toggleTask 同一口径）。
import { taskRepeats } from './task-repeat.js';
// 0.8.39：农历系列的「第 N 次」按现存实例编号，槽位毫秒与展开函数同一份算法。
import { lunarSlotMs } from './lunar-repeat.js';
// 0.2.12（C11-3）：编辑器里的农历标注/重复走同一份农历换算（与后端同源）。
// 0.2.19（D3）：日期字段改回「一个日期按钮 + 弹层日历」，农历显示/选择在
// date-popover.js 里；这里只需要公历 → 农历的换算来写字段文案。
import {
  LUNAR_RULE_MONTHLY,
  LUNAR_RULE_YEARLY,
  lunarMonthlyDates,
  lunarYearlyDates,
  solarToLunar,
} from './lib/lunar-core.js';
import { t } from '../i18n/index.js';
import { initKeyboardInset, keyboardState, onKeyboardChange } from './keyboard-inset.js';
// 0.7.22（m00…）：标签下拉 / 分组下拉改成浮层，避开弹窗正文的滚动裁剪。
import { createFloatingLayer } from './floating-layer.js';

// 0.5.13：应用一起来就挂可视视口监听（键盘开合 → --vv-* 变量 + html.kb-open）。
// 弹窗只在自己打开期间订阅变化；初始化幂等，测试里重复加载不会重复绑定。
initKeyboardInset();

/** What the guest field accepts as an address. Deliberately loose — the mail
 *  server is the real judge — but strict enough that a name or a half-typed
 *  address is never offered, or taken, as a guest. */
const GUEST_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function createEventModal({
  store,
  onChange,
  user,
  // Opens the account menu on the public-holiday toggle (see app.js).
  // A holiday's details card offers it as its one action; null hides it.
  onHolidaySettings = null,
}) {
  let scrim = null;
  // 0.7.22（m00…）：本次打开期间标签下拉浮层的收尾函数；关窗时调用，
  // 避免 body 上留下 `.editor__tag-list` 孤儿节点。
  let closeTagListFloat = null;
  // 0.5.13：弹窗打开期间订阅可视视口变化（键盘开合），关闭时退订。
  let stopKeyboardWatch = null;
  let current = null; // the event/task being edited, or null for new
// 1.0.11（用户 2026-12-06）：「转让发起人」在新建事件（current 为 null）时也要生效，
// 所以单独记一份本次打开期间的发起人覆盖，保存时优先用它。
let hostOverride = null;
  let mode = 'event'; // 'event' | 'ooo' (out of office) | 'task'
  let color = DEFAULT_COLOR;
  // 0.2.2（⑨）：用户是否在本次编辑里手动选过颜色——只有点过色块才写
  // colorOverride，否则颜色继续跟随所属日历色。
  let colorPicked = false;
  let recurrence = null; // the recurrence rule for this event, or null
  let reminders = []; // minutes-before values for this event (timed events only)
  let guests = []; // RSVP guest list [{ email, name?, status }] (events only)
  let openedGuestsJson = '[]'; // guests as shown at open, to detect a change on save
  // 1.0.17（用户 2026-12-19）：共享日历自动预填的参与者快照。改选日历时用它区分
  // 「自动预填」与「用户自己加的参与者」，避免把预填成员写进非共享日历。
  let prefilledGuestsJson = null;
  // 1.0.17（用户 2026-12-19）：本次编辑的事件是否按「共享日程」显示参与者字段。
  // 首次确认（保存）后的共享日历事件改选到「我的日历」时，它成为该日历里的
  // 共享日程；编辑个人日历里自带参与者的已有事件同样成立。
  let sharedEventEditing = false;
  let meeting = null; // the meeting link on this event { url, code? }, or null
  let openedMeetingJson = 'null'; // the link as shown at open, to detect a change on save
  let selfRemoved = false; // the user took themself off the list — don't re-add this open
  // 0.9.0：附件行状态（列表来自服务端，只缓存本次打开的结果）。
  let attachItems = [];
  let attachTotalBytes = 0;
  // 0.9.1：附件放哪儿（app 应用内 / library NAS 附件库 / linked 绑定文件夹）。
  let attachStorage = 'app';
  let attachBusy = false;
  // 0.9.18 N2：从 NAS 选文件时是服务端复制（没有字节进度），只报本轮要复制的文件数。
  let attachCopyCount = 0;
  let attachRequestSeq = 0;
  // 0.9.2 §8.5.2：本次上传的进度与取消句柄（一次可多选文件，逐个上传）。
  let attachUpload = null;
  let attachRel = '';
  let attachParentRel = null;
  // 0.9.15 任务 C（规格 1）：B 态一次列出全树——来源行、分组、网格展开开关。
  let attachFolder = '';
  let attachTotal = 0;
  let attachTruncated = false;
  let attachRecursiveDone = false;
  let attachShowAll = false;
  // 当前账号的邮箱，用于在参与者列表里识别「我」。由后端 /api/v1/me 提供，
  // 没有则留空（不弹任何权限框）。
  let selfEmail =
    user && typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
  // 用户 2026-12-06（m01387）：本地账号没有邮箱，「组织者」判定与「转让发起人」
  // 要用账号 id（/api/v1/me 的 uid 就是 user.id）。
  const selfUid = user && typeof user.id === 'string' ? user.id : '';
  let preOooState = null; // event-mode config snapshot, so returning from OOO restores it
  let lastRepeatValue = 'none'; // last committed <select> value (to revert on cancel)
  let openedRuleJson = 'null'; // the rule as shown at open, to detect a Repeat change on save
  let openedLunarRule = 'null'; // 0.8.35：打开时的农历重复（规则 + 间隔 + 结束日期）快照
  // 0.2.12（C11-3）：农历开关。`lunar` 落地为记录上的农历标记；`lunarYearly` /
  // `lunarMonthly` 表示「按农历每年 / 每月重复」——它们不写 RRULE，而是在 ICS 里写
  // X-FNCAL-LUNAR-RULE 与 RDATE 列表（服务端权威），所以 recurrence 在这里被刻意置空。
  // 0.8.35：`lunarInterval` / `lunarUntil` 是农历「自定义」的两项，默认 1 / 不结束。
  let lunarYear = 0;
  let lunar = false;
  let lunarYearly = false;
  let lunarMonthly = false;
  let lunarInterval = 1;
  let lunarUntil = null;
  let lunarMonth = 0;
  let lunarDay = 0;
  let lunarLeap = false;
  let lastFocused = null;
  let onCloseCb = null; // caller cleanup to run when this modal closes (e.g. remove a create preview)
  let viewing = false; // true while the read-only details card (not the editor) is up
  // 0.9.29：详情卡用这个序号作废过期的打开/刷新（等附件列表期间又开了别的日程）。
  let viewOpenSeq = 0;
  // 0.2.0（B2）：事件/任务所属日历。'' 表示后端不支持多日历（旧部署），此时不渲染日历下拉。
  let calendarId = '';
  // 0.3.9：系列事件打开时的原始日历（出现对象不带 calendarId，日历挂在 master 上）。
  // 用于判断「是否真的换了日历」——显示提示、限制「仅此事件」范围都要它。
  let seriesCalendarId = '';
  // 0.2.8（用户）：事件模式最后选的日历。新建弹窗在「事件 / 任务」之间切换时，
  // 切到任务 = 任务日历（色随日历），切回事件 = 回到这个日历（没有则用默认日历）。
  let lastEventCalendarId = '';
  const fields = {};
  // 0.7.0：标签控件建在 BuildForm() 里（跟着表单生命周期），保存与回填在工厂层用到，
  // 所以由 BuildForm() 结束时把三个入口挂到这里；未建表单时为 null。
  let formApi = null;
  // 0.9.1（任务书 §三·六 D）：编辑器与详情卡都要读绑定目录，所以挂在工厂层
  // （BuildForm 里只建控件、把渲染器挂到这里，退出表单后仍可调用）。
  let boundFolder = '';
  let boundFolderAccess = null;
  let renderFolderRow = () => {};
  // 0.9.16 B7（用户；规格 §2.3）：附件来源两态。绑定文件夹存在时默认 B 态，
  // 其余默认 A 态；切换只切显示，不自动删附件、不自动解绑（裁定 3/4）。
  let attachMode = 'files';
  const OOO_COLOR = 'graphite';

  /** 后端是否提供多日历 API（旧部署/测试替身没有，日历下拉整个不出现）。 */
  function multiCalendar() {
    return typeof store.getCalendars === 'function';
  }

  function calendarVisible(id) {
    if (typeof store.isCalendarVisible === 'function') return store.isCalendarVisible(id);
    const cal = typeof store.getCalendar === 'function' ? store.getCalendar(id) : null;
    return !cal || cal.visible !== false;
  }

  /** 当前模式可选的日历：事件模式列出**全部** VEVENT 日历（0.2.4：隐藏的也要
   *  能选——隐藏只影响显示，不是「不可用」）；任务模式只用系统「任务」日历
   *  （0.2.4 真机 P0-5/P0-6：任务只能建在「任务」日历）。 */
  function calendarOptions() {
    if (!multiCalendar()) return [];
    const all = (store.getCalendars() || []).filter((c) =>
      mode === 'task' ? c.type === 'vtodo' : c.type !== 'vtodo',
    );
    // 1.0.0 P1：只读共享日历不出现在下拉里——选了也写不进去（后端 403）。
    // 1.0.19 G2/G4：共享日历成员（读写与只读）不能新建，新建时下拉不出现成员共享日历；
    // 编辑已有日程时保留，便于把事件移到自己有写权限的日历（共享日历内的日程本身锁日历）。
    const creating = !current;
    const writable = all.filter((c) =>
      !(c.shared === true && (c.role === 'read' || creating)),
    );
    if (mode === 'task') {
      const sys = writable.filter((c) => c.id === 'tasks');
      if (sys.length) return sys;
      return writable.slice(0, 1);
    }
    return writable;
  }

  function currentCalendar() {
    if (!multiCalendar()) return null;
    return (typeof store.getCalendar === 'function' ? store.getCalendar(calendarId) : null) || null;
  }

  /** 2026-12-06（用户）：共享日历里的附件只能查看，不能新增或删除 —— 不论读写档。
   *  参与者视角的日历带 shared:true；发起人看自己的日历是 owner，可正常管理附件。 */
  function attachViewOnly() {
    const cal = currentCalendar();
    return Boolean(cal && cal.shared === true);
  }

  /** 日历是否有共享用户（meta.shares，0.2.1 才写入）。0.2.0 没有共享入口，
   *  因此个人日历的参与者字段整块不显示（需求收敛），但事件里已有的
   *  参与者数据与 ICS ATTENDEE 读写保持不变。 */
  function calendarShared() {
    // 1.0.0 P1：发起人侧看 shares、参与者侧看 shared，两者都算共享日历。
    return isSharedCalendar(currentCalendar());
  }

  /** 打开编辑器时确定起始日历：编辑取对象自身日历；新建事件取默认日历/上次使用；
   *  新建任务取第一个 VTODO 日历。 */
  function initialCalendarId(event, defaults) {
    if (!multiCalendar()) return '';
    if (event && event.calendarId) return event.calendarId;
    if (defaults && defaults.calendarId) return defaults.calendarId;
    const all = store.getCalendars() || [];
    if (mode === 'task') {
      const tasks = all.filter((c) => c.type === 'vtodo');
      // 0.2.4：任务固定落在系统「任务」日历。
      const sys = tasks.find((c) => c.id === 'tasks');
      return (sys && sys.id) || (tasks[0] && tasks[0].id) || '';
    }
    const settings = store.getSettings ? store.getSettings() : {};
    // 设置里的默认日历优先于「上次使用」。
    const wanted = settings.defaultCalendarId || settings.lastCalendarId;
    if (wanted) {
      const cal = all.find((c) => c.id === wanted);
      // 1.0.0 P1：只读共享日历不能当新建目标——跳过它，落到下一个可写日历。
      // 1.0.19 G2：共享日历成员不能新建，跳过全部成员共享日历。
      if (cal && cal.type !== 'vtodo' && !(cal.shared === true)) return wanted;
    }
    const first = all.find((c) => c.type !== 'vtodo' && !(c.shared === true));
    return (first && first.id) || '';
  }

  /** 下拉触发器上显示的日历名与色点。 */
  function syncCalendarField() {
    if (!fields.calendarTrigger) return;
    const cal = currentCalendar();
    // 0.7.2（用户）：编辑器保留「我的日历」兜底，不再显示「已删除的日历」
    // 这一项；记录级 calendarId 损坏交给 设置 → 数据 → 检查数据 修复。
    fields.calendarDot.style.background = cal ? colorHex(cal.color) : 'transparent';
    // 1.0.8（用户 2026-12-06）：触发器上的色点跟随日历是否共享（菱形 / 圆点）。
    fields.calendarDot.classList.toggle('cal-select__dot--shared', isSharedCalendar(cal));
    fields.calendarName.textContent = cal ? cal.displayName : '';
    fields.calendarName.title = cal ? cal.displayName : '';
    // 0.3.9：系列事件也能改所属日历（store.updateSeries / updateFuture 会重写
    // 键空间）。只有「任务日历唯一」时才锁死。
    const singleTaskCalendar = mode === 'task' && calendarOptions().length <= 1;
    // 1.0.19 B5/G4：共享日历内的日程不能换日历（后端 403），触发器锁死并显示说明。
    const lockedShared = Boolean(current && cal && cal.shared === true);
    fields.calendarTrigger.disabled = singleTaskCalendar || lockedShared;
    fields.calendarTrigger.setAttribute('aria-disabled', String(singleTaskCalendar || lockedShared));
    fields.calendarHint.textContent = lockedShared
      ? t('calendar.sharedLockHint')
      : mode === 'task' && singleTaskCalendar ? t('calendar.taskFixed') : '';
    fields.calendarHint.style.display = lockedShared || (mode === 'task' && singleTaskCalendar) ? '' : 'none';
    // 0.3.9：系列被移到另一个日历时，给一行说明（未改时隐藏）。
    const movedSeries = Boolean(
      current && current.seriesId && seriesCalendarId && calendarId !== seriesCalendarId,
    );
    if (fields.calendarSeriesHint) {
      fields.calendarSeriesHint.textContent = movedSeries
        ? t('calendar.seriesMoveHint', { name: cal ? cal.displayName : '' })
        : '';
      fields.calendarSeriesHint.style.display = movedSeries ? '' : 'none';
    }
    if (singleTaskCalendar && fields.calendarList && !fields.calendarList.hidden) closeCalendarList();
  }

  function closeCalendarList() {
    if (!fields.calendarList) return;
    fields.calendarList.hidden = true;
    fields.calendarTrigger.setAttribute('aria-expanded', 'false');
    fields.calendarTrigger.removeAttribute('aria-activedescendant');
  }

  function pickCalendar(id) {
    const previousId = calendarId;
    calendarId = id;
    // 0.2.4（真机 P0-5）：切换日历后编辑器颜色跟随该日历色（回到「继承」，
    // 不算事件级手动色）。
    const cal = typeof store.getCalendar === 'function' ? store.getCalendar(id) : null;
    if (cal) {
      color = cal.color;
      colorPicked = false;
      syncSwatches();
    }
    syncCalendarField();
    closeCalendarList();
    fields.calendarTrigger.focus();
    if (previousId === id) return;
    const shared = isSharedCalendar(cal);
    // 1.0.17（用户 2026-12-19）：共享成员的自动预填只在首次打开编辑器时做一次
    // （「只是首次确认时如此」），改选日历不重新预填。
    // - 尚未首次确认的新建事件：改选到非共享日历 → 清空隐藏（普通个人日程）；
    //   改选到另一本共享日历 → 去掉上一本日历的自动预填，用户自己加的人保留。
    // - 首次确认（保存）后的事件：参与者属于事件本身。改选到非共享日历 →
    //   成为该日历里的共享日程（「则为我的日历里的共享日程」），参与者保留
    //   并继续显示，不清空。
    if (mode === 'event' && current === null) {
      if (!shared) {
        // 非共享日历没有参与者入口：新建事件的参与者（含共享日历的自动预填）
        // 不能留在隐藏字段里随保存写进个人日历。
        setGuestInputOpen(false);
        fields.guestInput.value = '';
        fields.guestInput.removeAttribute('aria-invalid');
        guests = [];
        prefilledGuestsJson = null;
        selfRemoved = false;
        sharedEventEditing = false;
        renderGuests();
      } else if (prefilledGuestsJson !== null) {
        // 换到另一本共享日历：首次打开时按原日历预填的成员不再沿用；
        // 用户自己加的参与者保留。不重新预填。
        let prefilled = [];
        try {
          prefilled = JSON.parse(prefilledGuestsJson) || [];
        } catch {
          prefilled = [];
        }
        const keyOf = (g) =>
          `${String((g && g.uid) || '')}\u0000${String((g && g.name) || '')}\u0000${String((g && g.email) || '')}`;
        const prefillKeys = new Set(prefilled.map(keyOf));
        const before = guests.length;
        guests = guests.filter((g) => !prefillKeys.has(keyOf(g)));
        prefilledGuestsJson = null;
        if (guests.length !== before) renderGuests();
      }
    } else if (mode === 'event' && current !== null && !shared && guests.length > 0) {
      // 首次确认后的事件改选到非共享日历：成为该日历里的共享日程。
      sharedEventEditing = true;
    }
    applyMode();
  }

  /** 展开日历列表（role=listbox），当前项带 ✓ 与 accent-soft 底色。 */
  function openCalendarList() {
    if (fields.calendarTrigger.disabled) return;
    const list = fields.calendarList;
    clear(list);
    const options = calendarOptions();
    if (!options.length) return;
    // 手机（≤720）该列表是全屏覆盖，需要一个可见的标题与关闭入口。
    list.append(
      el('div', { class: 'cal-select__mobile-head' }, [
        el('span', { class: 'cal-select__mobile-title', text: t('calendar.field') }),
        el('button', {
          class: 'icon-btn',
          type: 'button',
          'aria-label': t('common.close'),
          html: icon('close'),
          on: {
            click: () => {
              closeCalendarList();
              fields.calendarTrigger.focus();
            },
          },
        }),
      ]),
    );
    options.forEach((cal, i) => {
      const selected = cal.id === calendarId;
      // 1.0.8（用户 2026-12-06）：共享日历的色点画菱形（.cal-select__dot--shared）。
      const row = el('button', {
        class: 'cal-select__item',
        type: 'button',
        role: 'option',
        id: `cal-opt-${i}`,
        'aria-selected': String(selected),
        on: {
          click: () => pickCalendar(cal.id),
        },
      }, [
        el('span', {
          class: `cal-select__dot${isSharedCalendar(cal) ? ' cal-select__dot--shared' : ''}`,
          style: { background: colorHex(cal.color) },
        }),
        el('span', { class: 'cal-select__label', text: cal.displayName }),
        selected ? el('span', { class: 'cal-select__check', html: icon('check', { size: 'sm' }) }) : null,
      ]);
      row.dataset.calendarId = cal.id;
      list.append(row);
    });
    // 事件模式末尾固定一行「新建日历」（任务日历是系统日历，不在这里新建）。
    if (mode !== 'task' && typeof store.createCalendar === 'function') {
      list.append(
        el('button', {
          class: 'cal-select__item cal-select__item--new',
          type: 'button',
          on: {
            click: () => {
              openCalendarName({
                title: t('calendar.new'),
                onSubmit: (name) => {
                  Promise.resolve(store.createCalendar({ displayName: name }))
                    .then((cal) => {
                      if (cal && cal.id) pickCalendar(cal.id);
                    })
                    .catch(() => toast(t('calendar.error.create'), { variant: 'danger' }));
                },
              });
            },
          },
        }, [
          el('span', { class: 'cal-select__new-icon', html: icon('plus', { size: 'sm' }) }),
          el('span', { class: 'cal-select__label', text: t('calendar.new') }),
        ]),
      );
    }
    list.hidden = false;
    fields.calendarTrigger.setAttribute('aria-expanded', 'true');
    const focusTarget =
      list.querySelector('[aria-selected="true"]') || list.querySelector('.cal-select__item');
    if (focusTarget) focusTarget.focus();
  }

  function toggleCalendarList() {
    if (fields.calendarList.hidden) openCalendarList();
    else closeCalendarList();
  }

  function isOpen() {
    return Boolean(scrim);
  }

  function headingFor(m) {
    return m === 'ooo' ? t('editor.newOoo') : m === 'task' ? t('editor.newTask') : t('editor.newEvent');
  }

  /** 选一个日历并把颜色切回「继承该日历色」（0.2.8 模式切换用）。 */
  function applyCalendarAndColor(cal) {
    if (!cal) return;
    calendarId = cal.id;
    color = cal.color || DEFAULT_COLOR;
    colorPicked = false;
    syncSwatches();
  }

  /**
   * 0.2.8（用户）：新建弹窗切「事件 / 任务」时，日历与颜色一起切。
   * - 事件（含外出）→ 任务：记住当前事件日历，切到系统「任务」日历，颜色 = 任务日历色；
   * - 任务 → 事件：回到上次事件模式用的日历（没有则设置的默认日历），颜色跟着回。
   * 手动选过的颜色在切换后按「跟随日历」处理（与 pickCalendar 口径一致），
   * 避免出现「任务挂着事件日历色」这种不一致。
   */
  function syncModeCalendar(nextMode, previousMode) {
    if (!multiCalendar()) return;
    const wasTask = previousMode === 'task';
    if (nextMode === 'task' && !wasTask) {
      lastEventCalendarId = calendarId;
      const options = calendarOptions();
      applyCalendarAndColor(options.find((c) => c.id === 'tasks') || options[0] || null);
      return;
    }
    if (nextMode !== 'task' && wasTask) {
      const options = calendarOptions();
      let target = lastEventCalendarId ? options.find((c) => c.id === lastEventCalendarId) : null;
      if (!target) {
        const wanted = initialCalendarId(null, null);
        target = options.find((c) => c.id === wanted) || options[0] || null;
      }
      applyCalendarAndColor(target);
    }
  }

  /** Switch between Event, Out of office, and Task — all three share this window,
   *  so the user never loses their typing to a different dialog. Only Out of
   *  office *forces* field values (default title, graphite), so it snapshots
   *  the prior config on the way in and restores it on the way out; Event and
   *  Task only change which fields are visible. Shared fields (title, all-day,
   *  color, notes, date, repeat) carry across every switch. */
  function setMode(next) {
    if (next === mode) return applyMode(); // no-op — never re-snapshot OOO-forced state
    const previousMode = mode;
    if (next === 'ooo') {
      // Snapshot only the fields OOO overrides (default title, graphite color)
      // so switching back restores the user's choices. All-day, the date/time
      // and Repeat are shared fields that carry across every mode — OOO does
      // NOT force all-day, so a timed out-of-office block works just like a
      // timed event (and declines only the events it actually overlaps), and a
      // repeating one ("every Friday afternoon") is an ordinary series.
      preOooState = {
        title: fields.title.value,
        color,
        reminders: [...reminders],
      };
      mode = 'ooo';
      if (!fields.title.value.trim()) fields.title.value = t('editor.ooo.defaultTitle');
      color = OOO_COLOR;
      syncSwatches();
    } else {
      const leavingOoo = mode === 'ooo';
      mode = next; // 'event' or 'task'
      // Restore the pre-OOO config captured on the way in.
      if (leavingOoo && preOooState) {
        fields.title.value = preOooState.title;
        color = preOooState.color;
        reminders = [...preOooState.reminders];
        preOooState = null;
        syncSwatches();
      }
    }
    // 0.2.8：事件 ↔ 任务切换时，日历选择与颜色跟着切（mode 已更新）。
    syncModeCalendar(next, previousMode);
    // The toggle only shows while creating, so keep the heading in sync there.
    if (!current) fields.titleHeading.textContent = headingFor(mode);
    applyMode();
  }

  /** Show only the fields each mode uses. Event: everything. Out of office: no
   *  guests / meeting link / notifications (Repeat stays — a recurring away
   *  block is a common need). Task: a single "Due" instant (no end row), a
   *  Completed toggle, Repeat (0.8.36：任务也能重复，没有到期日时不可用) and
   *  notes — no notifications or location. */
  function applyMode() {
    const isOoo = mode === 'ooo';
    const isTask = mode === 'task';
    fields.startLabel.textContent = isTask ? t('editor.label.due') : t('editor.label.start');
    fields.endRow.style.display = isTask ? 'none' : '';
    fields.doneRow.style.display = isTask ? '' : 'none';
    // 0.8.36：任务模式同样显示重复行（任务书 §C）；外出本就有重复，行照旧显示。
    fields.repeatField.style.display = '';
    // 0.8.35：「农历」开关服务事件；0.8.36 起任务也能按农历重复，任务模式同样显示。
    // 外出一律隐藏（与 0.8.35 一致）。
    if (fields.lunarRow) fields.lunarRow.style.display = isOoo ? 'none' : '';
    fields.locationField.style.display = isTask ? 'none' : '';
    // Guests belong to plain events only — an out-of-office block marks you
    // away (it has no invitees) and tasks are personal. Meeting links follow
    // the same rule: you don't video-call your own absence.
    // 参与者：外出一律没有；任务属个人。0.2.0 的个人日历没有共享用户，
    // 整块隐藏（需求收敛）；0.2.1 共享日历才显示（候选=该日历可访问用户）。
    // 1.0.17（用户 2026-12-19）：首次确认后的共享日程（自带参与者，或改选到
    // 个人日历后成为共享日程）即使不在共享日历里也显示参与者字段。
    fields.guestsField.style.display =
      isOoo || isTask || !(calendarShared() || sharedEventEditing) ? 'none' : '';
    syncMeetingVisibility();
    fields.descLabel.textContent = isTask ? t('editor.label.notes') : t('editor.label.description');
    fields.description.placeholder = isTask
      ? t('editor.placeholder.notes')
      : t('editor.placeholder.description');
    fields.modeToggle.querySelectorAll('button').forEach((b) =>
      b.setAttribute('aria-pressed', String(b.dataset.mode === mode)),
    );
    applyAllDayVisibility();
    // The secondary-zone hint depends on the mode (hidden for a task) — refresh
    // it on every mode switch, not just on open / time edits, so it never goes
    // stale (e.g. a task showing a start–end range, or an event missing it).
    syncLunarRow();
    syncCalendarField();
    syncRepeatAvailability();
  }

  /* ---- 0.2.19（D3）：日期字段 + 弹层日历 -------------------------------- */

  /** 日期字段的显示模式（公历 / 农历）——编辑器级共享，开始与结束一起切。 */
  let dateFieldLunar = false;

  /**
   * 日期字段：一个「日期」按钮（点开是日历）+ 隐藏的公历真值。
   *
   * 0.8.35：语种唯一入口是编辑器「全天」行上方的「农历」开关（0.2.20 E6 曾把入口
   * 收进弹层两段式，0.8.35 按用户要求收回开关、弹层不再有切换）。农历态等价于原来的
   * 农历标记：保存仍写 X-FNCAL-LUNAR 与农历月日，「每年 / 每月」在农历态走 lunarRule。
   *
   * 对外返回 `{ node, input, sync }`：`input` 仍是视觉隐藏的
   * `<input type="date">`，是整个编辑器的**公历真值**（校验 / 保存 / .ics /
   * CalDAV 全部沿用旧管线，一行未改）。
   */
  // 0.9.25（R24）：开关外壳仍是 `span.switch`（外层是 `label.inline-field`，
  // 不再套一层 label），结构测试与样式选择器都按这个形状。
  function switchShell(input) {
    const node = switchNode(input);
    return el('span', { class: 'switch' }, [...node.childNodes]);
  }

  function createDateField(label) {
    // 0.9.25（R24）：日期字段统一走 date-field.js，这里只传编辑器类名与农历态。
    const field = createDateFieldButton({
      ariaLabel: label,
      lunar: () => dateFieldLunar,
      subText: 'solar',
      weekStartsOn: () => (store.getSettings() || {}).weekStartsOn,
      classNames: {
        node: 'editor__date-field',
        btn: 'editor__date-btn',
        main: 'editor__date-main',
        sub: 'editor__date-sub',
        native: 'editor__date-native',
      },
    });
    return { node: field.node, input: field.input, sync: field.sync };
  }

  function buildForm() {
    // --- Event / Out of office / Task mode toggle (new events only) ---
    fields.modeToggle = el(
      'div',
      {
        class: 'segmented modal__mode',
        role: 'group',
        'aria-label': t('editor.newType'),
        style: { display: 'none' },
      },
      [
        // 0.2.1（#1）：新建菜单去掉「外出」；已有外出数据按普通事件保留（编辑旧外出仍走 ooo 模式）。
        el('button', { type: 'button', text: t('editor.mode.event'), dataset: { mode: 'event' }, 'aria-pressed': 'true', on: { click: () => setMode('event') } }),
        el('button', { type: 'button', text: t('editor.mode.task'), dataset: { mode: 'task' }, 'aria-pressed': 'false', on: { click: () => setMode('task') } }),
      ],
    );

    // --- Title ---
    // The one field every item has — an underline-style input, visually the
    // form's headline rather than one more boxed row.
    fields.title = el('input', {
      class: 'input input--title',
      type: 'text',
      placeholder: t('editor.placeholder.title'),
      autocomplete: 'off',
      'aria-label': t('editor.title'),
    });
    // --- Tag（0.7.0，用户）-------------------------------------------------
    // 标题左侧一个 32×32 的标签按钮：有标签显 emoji，没有显「+」。点开是单选
    // 下拉（第一项「无标签」），选中立即收起并把焦点送回标题输入框。
    // 标签清单来自 store.getTags()（服务端注册表），这里不缓存第二份。
    fields.tagId = '';
    fields.tagButton = el('button', {
      class: 'editor__tag',
      type: 'button',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-label': t('tags.addAria'),
      text: '+',
    });
    fields.tagList = el('div', {
      class: 'editor__tag-list',
      role: 'listbox',
      'aria-label': t('tags.pickAria'),
      // 0.7.0：下拉里的 Escape 归自己处理，别冒到对话框（见 time-field ownsEscape）。
      'data-esc-owned': 'true',
      hidden: true,
    });

    // 0.7.7（用户「名称要能选之前写过的」）：这一层同时是标题候选弹层的定位
    // 容器（.has-suggest 给 position: relative），候选由 createTextSuggest 挂进来。
    fields.titleField = el('div', { class: 'field field--title editor__title-field' }, [
      fields.tagButton,
      fields.title,
      fields.tagList,
    ]);

    // 0.7.22（m00…，用户「筛选面板里的标签下拉被裁剪」同批排查）：编辑器标签
    // 下拉原来也挂在 `.modal__body` 的滚动容器里，标签多时同样会被裁掉；
    // 这里一并改成浮层（挂 body、fixed、按按钮 rect 定位），键盘与 aria 不动。
    // 最小宽度沿用旧 CSS 的 200px：触发器只有 32×32，按它算宽度会把标签名挤没。
    const tagListFloat = createFloatingLayer(fields.tagList, fields.tagButton, { minUsable: 200, minWidth: 200 });
    // 关窗时才真正销毁（`closeTagList()` 只收起，节点留着下次复用）。
    closeTagListFloat = () => tagListFloat.destroy();

    function tagChoices() {
      return typeof store.getTags === 'function' ? store.getTags() : [];
    }

    function selectedTag() {
      if (!fields.tagId) return null;
      return tagChoices().find((tag) => tag.id === fields.tagId) || null;
    }

    /* 0.7.6（用户「下拉菜单点击旁边失焦的时候也关闭」）：点标签按钮与菜单以外的区域关闭。
       用 pointerdown 捕获（鼠标与触屏都覆盖）；每次打开只挂一个监听，关闭即解绑，
       避免 open/close 多轮后监听堆积。 */
    function onTagListOutside(event) {
      const target = event.target;
      if (target instanceof Node && (fields.tagList.contains(target) || fields.tagButton.contains(target))) return;
      closeTagList();
    }

    function closeTagList({ restoreFocus = false } = {}) {
      // 0.7.22：菜单已挂到 body，收起走浮层（保持 hidden 语义，测试仍查 `.editor__tag-list`）。
      tagListFloat.close();
      fields.tagButton.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', onTagListOutside, true);
      if (restoreFocus) fields.tagButton.focus();
    }

    function syncTagButton() {
      const tag = selectedTag();
      // 没有 emoji 的标签退到名称首字：按钮里只有 32px，放不下整名。
      const glyph = tag ? (tag.emoji || [...(tag.name || '')][0] || '+') : '+';
      fields.tagButton.textContent = glyph;
      fields.tagButton.classList.toggle('editor__tag--set', Boolean(tag));
      fields.tagButton.setAttribute('aria-label', tag
        ? t('tags.currentAria', { name: tag.name })
        : t('tags.addAria'));
    }

    function chooseTag(id) {
      fields.tagId = id || '';
      syncTagButton();
      closeTagList();
      fields.title.focus();
    }

    function tagSections() {
      // 0.7.4（用户）：与管理页、筛选下拉共用同一顺序（未分组在首）。
      if (store && typeof store.getTagsForDisplay === 'function') {
        // 0.7.4（用户「未分组0个的时候隐藏」）：下拉只列有标签的分组，空分组不出现。
        const sections = store.getTagsForDisplay().filter((section) => section.tags.length);
        if (sections.length) return sections;
      }
      const tags = tagChoices();
      return tags.length ? [{ group: null, tags }] : [];
    }

    function openTagList() {
      // 0.7.6（用户「下拉菜单默认都是全展开，不用记忆折叠与否」）：每次打开都从全展开开始。
      // 本次打开期间仍可折叠；关闭即丢弃，不写 localStorage、不同步服务端。
      expandAllGroups();
      const items = [el('button', {
        class: 'tag-select__item',
        type: 'button',
        role: 'option',
        'aria-selected': String(!fields.tagId),
        dataset: { tagId: '' },
        text: t('tags.none'),
        on: { click: () => chooseTag('') },
      })];
      const optionFor = (tag, grouped) => el('button', {
        class: `tag-select__item${grouped ? ' tag-select__item--grouped' : ''}`,
        type: 'button',
        role: 'option',
        'aria-selected': String(tag.id === fields.tagId),
        dataset: { tagId: tag.id },
        text: tag.emoji ? `${tag.emoji} ${tag.name}` : tag.name,
        on: { click: () => chooseTag(tag.id) },
      });
      for (const section of tagSections()) {
        if (section.group) {
          // 0.7.5（用户「下拉菜单的分组也可以折叠」）：分组标题整行可点，右侧 ▸/▾；
          // 标题是 button（Tab 可达、Enter/Space 切换），方向键仍只走标签条目。
          const groupId = section.group.id;
          const bodyId = `tag-list-body-${groupId}`;
          const body = el('div', { class: 'tag-select__group-body', role: 'presentation', id: bodyId });
          for (const tag of section.tags) body.append(optionFor(tag, true));
          const isCollapsed = isGroupCollapsed(groupId);
          const caret = el('span', {
            class: 'tag-select__group-caret',
            'aria-hidden': 'true',
            text: isCollapsed ? '▸' : '▾',
          });
          const label = el('span', {
            class: 'tag-select__group-name',
            text: `${section.group.name} ${t('settings.tags.groupCount', { count: section.tags.length })}`,
          });
          const toggle = el('button', {
            class: 'tag-select__group-toggle',
            type: 'button',
            'aria-expanded': String(!isCollapsed),
            'aria-controls': bodyId,
            on: {
              click: () => {
                // 共用 tag-dropdown-collapse 的状态：筛选面板下拉下次打开即一致。
                const next = toggleGroupCollapsed(groupId);
                body.hidden = next;
                toggle.setAttribute('aria-expanded', String(!next));
                caret.textContent = next ? '▸' : '▾';
              },
            },
          }, [caret, label]);
          body.hidden = isCollapsed;
          items.push(el('div', { class: 'tag-select__group', role: 'presentation' }, [toggle]), body);
        } else {
          for (const tag of section.tags) items.push(optionFor(tag, false));
        }
      }
      fields.tagList.replaceChildren(...items);
      // 0.7.22：打开时挂到 body 并定位（原 `hidden = false` 留在 `.modal__body` 里会被裁）。
      tagListFloat.open();
      fields.tagButton.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', onTagListOutside, true);
      const options = visibleTagItems();
      const active = options.find((item) => item.getAttribute('aria-selected') === 'true') || options[0];
      if (active) active.focus();
    }

    /** 可见的标签条目（折叠组内的不参与方向键遍历）。 */
    function visibleTagItems() {
      return [...fields.tagList.querySelectorAll('.tag-select__item')]
        .filter((item) => !item.closest('[hidden]'));
    }

    fields.tagButton.addEventListener('click', () => {
      if (fields.tagList.hidden) openTagList();
      else closeTagList();
    });
    fields.tagList.addEventListener('keydown', (e) => {
      const items = visibleTagItems();
      const activeEl = document.activeElement;
      const toggle = activeEl && activeEl.closest ? activeEl.closest('.tag-select__group-toggle') : null;
      const i = items.indexOf(activeEl);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeTagList();
        fields.tagButton.focus();
        return;
      }
      // 0.7.5（用户）：分组标题里的切换按钮用 Tab 到达；↓ 进本组第一个标签、↑ 回上一个标签。
      if (toggle && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        const all = [...fields.tagList.querySelectorAll('.tag-select__item')];
        if (e.key === 'ArrowDown') {
          const body = toggle.getAttribute('aria-controls')
            ? fields.tagList.querySelector(`#${toggle.getAttribute('aria-controls')}`)
            : null;
          const first = body && !body.hidden ? body.querySelector('.tag-select__item') : null;
          const next = first || all.find((item) => toggle.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING);
          if (next) next.focus();
        } else {
          const prev = [...all].reverse()
            .find((item) => toggle.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_PRECEDING);
          if (prev) prev.focus();
        }
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!items.length) return;
        const step = e.key === 'ArrowDown' ? 1 : -1;
        const from = i < 0 ? (step > 0 ? -1 : 0) : i;
        const next = items[(from + step + items.length) % items.length];
        if (next) next.focus();
        return;
      }
      if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        if (!items.length) return;
        (e.key === 'Home' ? items[0] : items[items.length - 1]).focus();
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (document.activeElement && document.activeElement.click) document.activeElement.click();
        return;
      }
      // 0.7.5：Tab 要能走到分组标题的切换按钮，所以焦点在标题上时不关闭列表。
      if (e.key === 'Tab' && !toggle) closeTagList();
    });
    /** 回填：优先 tagId；只有 categories 的外部数据按名称匹配注册表（旧形态 `emoji 名称` 也认）。 */
    function applyTagFor(record) {
      fields.tagId = '';
      if (record) {
        const tags = tagChoices();
        if (record.tagId && tags.some((tag) => tag.id === record.tagId)) {
          fields.tagId = record.tagId;
        } else if (Array.isArray(record.categories) && record.categories[0]) {
          const name = categoryTagName(record.categories[0]);
          const byName = tags.find((tag) => tag.name === name);
          if (byName) fields.tagId = byName.id;
        }
      }
      syncTagButton();
    }

    /** 保存时随记录写出的标签字段：标签名进 categories（0.7.1 K：不带 emoji），清空时两者都显式给空。 */
    function tagPayload() {
      const tag = selectedTag();
      return { tagId: tag ? tag.id : '', categories: tag ? [tagCategoryLabel(tag)] : [] };
    }

    // --- Calendar（0.2.0 B2，事件/任务所属日历） ---
    // 触发器：色点 + 日历名 + ▾；展开列表 role=listbox，方向键移动、Enter 选中、
    // Esc 关闭（规范 v0.1.1 §6/§37–§41）。
    fields.calendarDot = el('span', { class: 'cal-select__dot' });
    fields.calendarName = el('span', { class: 'cal-select__name' });
    fields.calendarTrigger = el('button', {
      class: 'cal-select__trigger',
      type: 'button',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-label': t('calendar.field'),
      on: { click: () => toggleCalendarList() },
    }, [
      fields.calendarDot,
      fields.calendarName,
      el('span', { class: 'cal-select__chev', 'aria-hidden': 'true', text: '▾' }),
    ]);
    fields.calendarList = el('div', {
      class: 'cal-select__list',
      role: 'listbox',
      'aria-label': t('calendar.field'),
      hidden: true,
    });
    fields.calendarList.addEventListener('keydown', (e) => {
      const items = [...fields.calendarList.querySelectorAll('.cal-select__item')];
      const i = items.indexOf(document.activeElement);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeCalendarList();
        fields.calendarTrigger.focus();
        return;
      }
      if (i < 0) return;
      let next = -1;
      if (e.key === 'ArrowDown') next = (i + 1) % items.length;
      else if (e.key === 'ArrowUp') next = (i - 1 + items.length) % items.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = items.length - 1;
      if (next < 0) return;
      e.preventDefault();
      items[next].focus();
      fields.calendarTrigger.setAttribute('aria-activedescendant', items[next].id || '');
    });
    fields.calendarTrigger.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
        if (!fields.calendarList.hidden) return;
        e.preventDefault();
        openCalendarList();
      } else if (e.key === 'Escape' && !fields.calendarList.hidden) {
        e.preventDefault();
        e.stopPropagation();
        closeCalendarList();
      }
    });
    fields.calendarDot.style.display = multiCalendar() ? '' : 'none';
    fields.calendarField = el('div', {
      class: 'field modal__calendar',
      style: { display: multiCalendar() ? '' : 'none' },
    }, [
      el('span', { class: 'field__label', text: t('calendar.field') }),
      el('div', { class: 'cal-select' }, [fields.calendarTrigger, fields.calendarList]),
      fields.calendarHint = el('p', {
        class: 'cal-hint',
        style: { display: 'none' },
        text: t('calendar.taskFixed'),
      }),
      // 0.3.9：系列换日历的说明行，只在真的改了目标日历时显示。
      fields.calendarSeriesHint = el('p', {
        class: 'cal-hint cal-hint--series-move',
        // 读屏要听到「整个系列会被移动」：说明行是操作后动态出现的，必须 announce。
        'aria-live': 'polite',
        style: { display: 'none' },
      }),
    ]);

    // --- Lunar switch（0.8.35）---
    // 0.2.20（E6）曾把顶部「农历」整行删掉，只留日期弹层的两段式；0.8.35 用户
    // 要求「在全天按钮上面加一个农历的开关」，这行按新口径恢复：开关与两段式
    // 双向同步（同一个 setLunarMode），农历态下重复下拉换成农历四档。
    // 开关行用 .field 的两列网格（标签列 + 控件列），与上下各行的标签对齐。
    fields.lunarToggle = el('input', {
      type: 'checkbox',
      role: 'switch',
      'aria-label': t('editor.lunar'),
    });
    fields.lunarToggle.addEventListener('change', () => setLunarMode(fields.lunarToggle.checked));
    // 0.9.9（P5-4）：这一行是表单内的 `role="status"` 行内说明，不是气泡；只在开始
    // 日期的农历解析失败时出现（`startLunar()` 为空：日期超出农历年表 1900–2100，
    // 或字段还不完整）。0.9.8 界面验证里看到的「1 次」即属正常出现，不重复弹出。
    fields.lunarStatus = el('p', {
      class: 'cal-hint',
      role: 'status',
      style: { display: 'none' },
      text: t('editor.lunarOutOfRange'),
    });
    // 0.8.42：与「全天」行同构（`label.inline-field` = 标签列 + 控件列）。原先外面套
    // `.field`，窄屏 `.modal--editor .field` 收成一列，标签与开关就上下堆叠了。
    // 提示行不再放在行内，改由表单主体紧跟本行插入，显示切换仍在 syncLunarStatus。
    fields.lunarRow = el('label', { class: 'inline-field', style: { cursor: 'pointer' } }, [
      el('span', { class: 'field__label', text: t('editor.lunar') }),
      el('span', { class: 'switch' }, [...switchNode(fields.lunarToggle).childNodes]),
    ]);

    // --- All-day switch ---
    // Label before switch: the label text sits in the editor's shared label
    // column, so the row lines up with Starts / Ends below it.
    fields.allDay = el('input', { type: 'checkbox', role: 'switch', 'aria-label': t('editor.allDay') });
    const allDayRow = el('label', { class: 'inline-field', style: { cursor: 'pointer' } }, [
      el('span', { class: 'field__label', text: t('editor.allDay') }),
      el('span', { class: 'switch' }, [...switchNode(fields.allDay).childNodes]),
    ]);

    // --- Completed switch (task mode only) ---
    fields.doneToggle = el('input', { type: 'checkbox', role: 'switch', 'aria-label': t('editor.done') });
    fields.doneRow = el('label', { class: 'inline-field', style: { cursor: 'pointer', display: 'none' } }, [
      el('span', { class: 'field__label', text: t('editor.done') }),
      el('span', { class: 'switch' }, [...switchNode(fields.doneToggle).childNodes]),
    ]);

    // --- Start / end ---
    // 0.2.19（D3）：日期字段回到原形态——一个日期按钮（点开是弹层日历）+ 公历/
    // 农历切换。fields.startDate / endDate 仍是那个隐藏的 input[type=date]（公历真值）。
    fields.startDateField = createDateField(t('editor.startDate'));
    fields.startDate = fields.startDateField.input;
    // Time fields open their two-column list (hours × 5-minute rows) on the
    // time they already hold (see time-field.js). Choices, not constraints:
    // typing any minute stays allowed, so an off-grid time (say an imported
    // 9:07 start) is kept as-is and can't be refused at Save.
    const hour12 = () => store.getSettings().hour12;
    fields.startTime = createTimeField({ label: t('editor.startTime'), hour12 });
    fields.endDateField = createDateField(t('editor.endDate'));
    fields.endDate = fields.endDateField.input;
    // 0.7.7（用户「时和分，分成两列选择」）：时间下拉改成两列（小时 × 5 分钟），
    // 原来的「从开始时间轮转到第二天 + 时长标签」随单列一起取消——两列没有可轮转的
    // 行序，也不再有行内时长位置。开始/结束两个字段现在共用同一套两列选择器。
    // 0.7.7（口径「时长提示保留，改成面板底部一行」）：结束时间面板底部显示
    // 「距开始 1 小时 30 分钟」/「次日 · …」，日期与时间完全相同或结束日期早于
    // 开始日期时显示红字错误。开始侧只提供值，跨午夜与跨天的判断在 time-field.js。
    fields.endTime = createTimeField({
      label: t('editor.endTime'),
      hour12,
      spanFrom: () => ({
        start: { date: fields.startDate.value, time: fields.startTime.value },
        endDate: fields.endDate.value,
      }),
    });

    fields.startLabel = el('span', { class: 'field__label', text: t('editor.label.start') });
    const startRow = el('div', { class: 'field' }, [
      fields.startLabel,
      el('div', { class: 'form-row' }, [fields.startDateField.node, fields.startTime.el]),
    ]);
    fields.endRow = el('div', { class: 'field' }, [
      el('span', { class: 'field__label', text: t('editor.label.end') }),
      el('div', { class: 'form-row' }, [fields.endDateField.node, fields.endTime.el]),
    ]);

    // --- Repeat ---
    fields.repeat = el('select', { class: 'select', 'aria-label': t('editor.repeat') });
    fields.repeat.addEventListener('change', onRepeatChange);
    fields.repeatField = el('div', { class: 'field' }, [
      el('span', { class: 'field__label', text: t('editor.repeat') }),
      enhanceSelect(fields.repeat)?.wrapper || fields.repeat,
      // 0.8.36（任务书 §C）：任务没有到期日时重复不可用，原因写在这里。
      (fields.repeatHint = el('span', {
        class: 'field__label settings__hint',
        style: { display: 'none' },
        text: '',
      })),
      // 0.8.38：农历态没有自定义入口，既有系列的间隔 / 结束日期在这行只读说明。
      (fields.lunarKeptHint = el('span', {
        class: 'field__label settings__hint',
        style: { display: 'none' },
        text: '',
      })),
    ]);

    // 0.2.20（E6）：顶部「农历」开关整行删掉——语种唯一入口在弹层日历的两段式，
    // 农历标记语义（X-FNCAL-LUNAR / lunarRule）改由它驱动，见 createDateField。
    fields.error = el('div', {
      class: 'field__label modal__error',
      style: { color: 'var(--danger-ink)', display: 'none' },
      role: 'alert',
    });

    // --- Location ---
    fields.location = el('input', {
      class: 'input input--location',
      type: 'text',
      placeholder: t('editor.placeholder.location'),
      autocomplete: 'off',
      'aria-label': t('editor.label.location'),
    });
    fields.locationField = el('div', { class: 'field' }, [
      el('span', { class: 'field__label', text: t('editor.label.location') }),
      fields.location,
    ]);

    // --- NAS 文件夹（0.9.1，任务书 §三·六 D）---
    // 只读绑定：目录内容当附件显示，FnCal 不在里面写任何文件。
    fields.folderInput = el('input', {
      class: 'input input--folder',
      type: 'text',
      readonly: true,
      placeholder: t('editor.folderNone'),
      'aria-label': t('editor.folder'),
    });
    fields.folderPick = el('button', {
      class: 'btn btn--ghost',
      type: 'button',
      text: t('editor.folderPick'),
      on: {
        click: () => {
          // 已登录用户才能列目录；服务端按会话鉴权，这里不额外判断。
          openFolderBrowser({
            mode: 'pick',
            path: boundFolder,
            title: t('editor.folderPick'),
            onPick: (picked) => {
              boundFolder = picked;
              boundFolderAccess = null;
              // 0.9.17 U2：选完目录后停在「绑定文件夹」态，并清掉上一次的拦截提示；
              // 新建事件尚未保存时补一句说明，避免看起来「没绑上」。
              attachMode = 'folder';
              showAttachSegHint(!current && !isSeriesRecord(current) ? t('editor.folderSaveFirst') : '');
              renderFolderRow();
              renderAttachmentRow();
              // 任务书 §3.2.1：按 fnOS 用户判权；拿不到就显示「未确认」，不默认可写。
              testFolder(picked)
                .then((res) => {
                  // 0.9.18 N1：判定看「是否读到」，不看 degraded。绑定文件夹是只读用途，
                  // degraded 只表示 ACL 写权限判不了，不表示读不了（服务端 folders.mjs 实证）。
                  boundFolderAccess = {
                    ok: !res || res.ok !== false,
                    readable: res ? res.readable : null,
                    writable: Boolean(res && res.writable),
                    degraded: Boolean(res && res.degraded),
                    message: (res && res.message) || '',
                  };
                  renderFolderRow();
                })
                .catch(() => {
                  boundFolderAccess = { ok: false, readable: false, writable: false, degraded: false, message: '' };
                  renderFolderRow();
                });
            },
          });
        },
      },
    });
    fields.folderClear = el('button', {
      // 0.9.17 U9（规格 §6）：解除绑定单独一行、水平居中、危险色（复用 .btn--danger，
      // 不新造颜色档）；路径输入与「更换文件夹」仍同排。
      class: 'btn btn--danger attach__unbind',
      type: 'button',
      text: t('editor.folderClear'),
      on: {
        click: () => {
          boundFolder = '';
          boundFolderAccess = null;
          // 0.9.16 B7（裁定 4）：清除后立即视为未绑定，马上能切回「添加文件」；
          // 真正的解绑随事件保存生效，未保存关掉编辑器仍还原为已绑定。
          showAttachSegHint('');
          renderFolderRow();
          renderAttachmentRow();
        },
      },
    });
    // 0.9.1（F.4C 回归）：文件夹提示不能占用 `.attach__hint`——那是附件区的提示节点，
    // 附件测试与读屏都靠它读「先保存」「上传中」这类状态。
    fields.folderHint = el('p', { class: 'settings__hint folder-field__hint' });
    // 0.9.20 D1（用户 2026-11-25 02:41）：原来这里还有一条常驻只读说明，与下面
    // `editor.folderReadOnly` 同屏重复；合并成一行，由 `folderHint` 承担。
    fields.folderRow = el('div', { class: 'folder-field__row' }, [
      fields.folderInput,
      fields.folderPick,
    ]);
    fields.folderUnbindRow = el('div', { class: 'attach__unbind-row' }, [fields.folderClear]);

    renderFolderRow = () => {
      fields.folderInput.value = boundFolder;
      fields.folderPick.textContent = boundFolder ? t('editor.folderChange') : t('editor.folderPick');
      fields.folderClear.hidden = !boundFolder;
      if (!boundFolder) {
        fields.folderHint.textContent = t('editor.folderHint');
      } else if (boundFolderAccess && (boundFolderAccess.ok === false || boundFolderAccess.readable === false)) {
        fields.folderHint.textContent = t('editor.folderUnreadable');
      } else {
        fields.folderHint.textContent = t('editor.folderReadOnly');
      }
    };
    renderFolderRow();

    // --- Attachments (0.9.0) ---
    // 附件按某一次日程挂：单次事件用它自己的 id，系列某一次用 `<uid>::<recurrenceId>`。
    fields.attachmentInput = el('input', {
      class: 'attach__input',
      type: 'file',
      multiple: true,
      hidden: true,
      accept: '.jpg,.jpeg,.png,.webp,.gif,.pdf,.txt,.mp4,.m4v,.mov,.webm',
      tabindex: '-1',
      'aria-hidden': 'true',
    });
    // 0.9.17 U1（规格 §1.3）：files 态第一行两枚等宽 .btn —— 左 NAS、右设备；
    // 原生 file input 常驻隐藏，只由右按钮触发。
    // 0.9.18 N2（口径 §2 N2）：左按钮改为打开 `mode:'files'` 多选层，确认后由服务端
    // 按路径把 NAS 文件**复制**成普通附件（不移动、不做引用、不写 X-FNCAL-LINKS）。
    fields.attachNas = el(
      'button',
      { class: 'btn attach-action-btn attach-nas', type: 'button', html: icon('plus') },
      [t('editor.attachmentNas')],
    );
    fields.attachDevice = el(
      'button',
      { class: 'btn attach-action-btn attach__add', type: 'button', html: icon('plus') },
      [t('editor.attachmentDevice')],
    );
    // 兼容旧名：既有逻辑与用例用 attachmentAdd 指设备入口。
    fields.attachmentAdd = fields.attachDevice;
    fields.attachActions = el('div', { class: 'attach-actions' }, [
      fields.attachNas,
      fields.attachDevice,
    ]);
    // tabindex=-1：滑块拦下切换时把焦点送到列表（0.9.16 B7 规格 §4），
    // 不进 Tab 序列，读屏仍按列表语义读。
    fields.attachmentList = el('ul', { class: 'attach__list', tabindex: '-1' });
    // 0.9.2 §8.5.2：进度条 + 已传/总字节 + 取消。390 宽时整行换行，不撑破。
    fields.attachmentBarFill = el('span');
    fields.attachmentProgressText = el('span', { class: 'attach__progress-text' });
    fields.attachmentCancel = el('button', {
      class: 'btn btn--ghost attach__cancel',
      type: 'button',
      text: t('editor.attachmentCancel'),
    });
    fields.attachmentProgress = el('div', { class: 'attach__progress', style: { display: 'none' } }, [
      el('div', { class: 'attach__bar' }, [fields.attachmentBarFill]),
      fields.attachmentProgressText,
      fields.attachmentCancel,
    ]);
    fields.attachmentCancel.addEventListener('click', () => {
      if (attachUpload) attachUpload.controller.abort();
    });
    fields.attachmentHint = el('p', { class: 'attach__hint' });
    fields.attachmentFrom = el('p', { class: 'attach__from', hidden: true });
    fields.attachmentQuota = el('p', { class: 'attach__quota' });
    // 0.9.20 A1（用户 2026-11-25 03:05）：附件在编辑器里不再常驻「不随 .ics 导出」，
    // 这句移到设置→附件（`settings.attachmentStorage.exportHint`）。
    // 九条增量第 6 条：一行说清附件在哪儿（应用内 / 库 / 关联）。
    fields.attachmentStorage = el('p', { class: 'attach__note attach__storage' });
    // 0.9.16 B7（用户；规格 §2.1）：附件来源滑块。两段等宽，role=radiogroup，
    // ←/→ 在段间换；原生 button 自带 Tab / Enter / Space。
    const segBtn = (mode, key) =>
      el('button', {
        // 规格 §1/§2 的类名是单数：--file / --folder（数据模式的键仍是 files/folder）。
        class: `segmented__btn attachment-mode__btn--${mode === 'files' ? 'file' : 'folder'}`,
        type: 'button',
        role: 'radio',
        'aria-checked': 'false',
        dataset: { mode },
        text: t(key),
        on: { click: () => switchAttachMode(mode) },
      });
    fields.attachSegFiles = segBtn('files', 'editor.attachmentSegFiles');
    fields.attachSegFolder = segBtn('folder', 'editor.attachmentSegFolder');
    fields.attachSeg = el(
      'div',
      {
        class: 'segmented attachment-mode',
        role: 'radiogroup',
        'aria-label': t('editor.attachmentSource'),
      },
      [fields.attachSegFiles, fields.attachSegFolder],
    );
    fields.attachSeg.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const next = attachMode === 'files' ? 'folder' : 'files';
      switchAttachMode(next);
      (next === 'files' ? fields.attachSegFiles : fields.attachSegFolder).focus();
    });
    // 修订版规格 §5：行内 div[role=alert]，不用 toast、不用 status。
    fields.attachSegHint = el('div', { class: 'attachment-mode__error', role: 'alert', hidden: true });

    fields.attachFilesPane = el('div', { class: 'attach__pane attach__pane--files' }, [
      fields.attachmentInput,
      fields.attachActions,
      fields.attachmentProgress,
      // 0.9.15 任务 C（规格 1 §3）：B 态来源行，列表之前；A 态隐藏。
      fields.attachmentFrom,
      fields.attachmentList,
      fields.attachmentHint,
      fields.attachmentQuota,
      // 0.9.20 A1：`.attach__note` 第一条不再固定是「不随 .ics 导出」，只留附件位置状态行。
      fields.attachmentStorage,
    ]);
    fields.attachFolderPane = el(
      'div',
      { class: 'attach__pane attach__pane--folder', hidden: true },
      [fields.folderRow, fields.folderHint, fields.folderUnbindRow],
    );
    fields.attachmentRow = el('div', { class: 'field' }, [
      el('span', { class: 'field__label', text: t('editor.attachment') }),
      fields.attachSeg,
      fields.attachSegHint,
      fields.attachFilesPane,
      fields.attachFolderPane,
    ]);
    // 编辑整系列时不挂附件（用户 2026-11-19）：只提示去某一次上挂。
    fields.attachmentSeriesHint = el('p', {
      class: 'attach__series',
      text: t('editor.attachmentSeries'),
      style: { display: 'none' },
    });
    // 选择文件只走一个入口：NAS = 多选层（服务端复制），设备 = 原生 file input。
    fields.attachNas.addEventListener('click', () => {
      void pickNasFiles();
    });
    fields.attachDevice.addEventListener('click', () => fields.attachmentInput.click());
    fields.attachmentInput.addEventListener('change', () => {
      void handleAttachmentUpload();
    });

    // 0.7.7（用户「名称和地点能选之前写过的」）：候选只从本地快照里取，不请求接口。
    // 标题取事件与任务的标题（比较时去掉开头的标签 emoji，填入的仍是原样），
    // 地点取带地点的事件；两者都按最近修改优先。任务模式没有地点行，候选也就不会出现。
    const recent = (items) =>
      items
        .filter((item) => item && item.text && item.text.trim())
        .sort((a, b) => (b.at || 0) - (a.at || 0));
    function titleCandidates() {
      const events = typeof store.getAllEvents === 'function' ? store.getAllEvents() : [];
      const tasks = typeof store.getAllTasks === 'function' ? store.getAllTasks() : [];
      return recent([
        ...events.map((ev) => ({ text: ev.title || '', key: stripLeadingEmoji(ev.title), at: ev.updatedAt })),
        ...tasks.map((tk) => ({ text: tk.title || '', key: stripLeadingEmoji(tk.title), at: tk.updatedAt })),
      ]);
    }
    function locationCandidates() {
      const events = typeof store.getAllEvents === 'function' ? store.getAllEvents() : [];
      return recent(
        events
          .filter((ev) => ev.location && ev.location.trim())
          .map((ev) => ({ text: ev.location.trim(), key: ev.location.trim(), at: ev.updatedAt })),
      );
    }
    fields.titleSuggest = createTextSuggest({ input: fields.title, container: fields.titleField, source: titleCandidates });
    fields.locationSuggest = createTextSuggest({
      input: fields.location,
      container: fields.locationField,
      source: locationCandidates,
    });

    // --- Meeting link (只读；生成会议链接的云模块已移除) ---
    fields.meetingBox = el('div', { class: 'meeting' });
    fields.meetingField = el('div', { class: 'field' }, [
      el('span', { class: 'field__label', text: t('editor.meeting') }),
      fields.meetingBox,
    ]);
    renderMeeting();

    // --- Guests (events only) ---
    // 用户 2026-12-06（m00729）：参与者不再是常驻文本框——先是一个「+」按钮，
    // 点一次才出现一行输入；回车加一个胶囊，可接着再加下一个。
    fields.guestInput = el('input', {
      class: 'input guests__chip-input',
      type: 'text',
      inputmode: 'email',
      placeholder: t('editor.placeholder.guest'),
      autocomplete: 'off',
      'aria-label': t('editor.guestAdd'),
      hidden: true,
    });
    fields.guestAddBtn = el('button', {
      class: 'guests__add',
      type: 'button',
      'aria-label': t('editor.guestAdd'),
      title: t('editor.guestAdd'),
      html: icon('plus', { size: 'sm' }),
    });
    fields.guestAddBtn.addEventListener('click', () => setGuestInputOpen(true));
    fields.guestInput.addEventListener('keydown', (e) => {
      // Enter 添加参与者，不提交表单；逗号同样提交。
      // （IME 组字中的 Enter 只是确认候选，不算提交。）
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' || e.key === ',') {
        e.preventDefault();
        // 加成功就清空并留在输入态，方便连续加下一个。
        if (commitGuestInput()) fields.guestInput.focus();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        fields.guestInput.value = '';
        fields.guestInput.removeAttribute('aria-invalid');
        setGuestInputOpen(false);
      }
    });
    fields.guestInput.addEventListener('input', () => {
      fields.guestInput.removeAttribute('aria-invalid');
    });
    // 离开输入框时静默提交合法地址（这样「输入后直接点保存」也会带上）。
    fields.guestInput.addEventListener('blur', () => {
      commitGuestInput({ quiet: true });
      // 没留下文字就收起输入框，回到「+」。
      if (!fields.guestInput.value.trim()) setGuestInputOpen(false);
    });
    // 用户 2026-12-06：参与者改成「胶囊 + 加号」，输入回车多一个胶囊。
    fields.guestList = el('div', { class: 'guests guests__chips' });
    fields.guestsField = el('div', { class: 'field' }, [
      el('span', { class: 'field__label', text: t('editor.guests') }),
      fields.guestList,
    ]);
    // 用户 2026-12-06：输入 `@` 就要出候选（账号列表），选中后按账号加入；
    // 候选统一显示成「@名称」，与胶囊上的 @ 前缀一致。
    fields.guestSuggest = createTextSuggest({
      input: fields.guestInput,
      container: fields.guestsField,
      max: 6,
      source: guestSuggestCandidates,
      emptyText: t('editor.guestNoMatch'),
      onPick: (value) => {
        const key = String(value || '').trim();
        const picked = suggestAccountMap.get(key);
        fields.guestInput.value = '';
        fields.guestInput.removeAttribute('aria-invalid');
        if (picked) addAccountGuest(picked);
        else addLocalGuest(key.replace(/^@/, ''));
      },
    });

    // --- Description / notes ---
    fields.description = el('textarea', {
      class: 'textarea',
      placeholder: t('editor.placeholder.description'),
      rows: '3',
      'aria-label': t('editor.label.description'),
    });
    fields.descLabel = el('span', { class: 'field__label', text: t('editor.label.description') });
    fields.descField = el('div', { class: 'field' }, [fields.descLabel, fields.description]);

    // --- Color swatches ---
    fields.swatches = el('div', { class: 'swatches', role: 'radiogroup', 'aria-label': t('editor.color') });
    EVENT_COLORS.forEach((c) => {
      const sw = el('button', {
        class: 'swatch',
        type: 'button',
        role: 'radio',
        // The palette default, as a floor: syncSwatches replaces both with the
        // user's own category name every time the editor opens.
        title: c.label,
        'aria-label': c.label,
        style: { background: c.hex, '--swatch-color': c.hex },
        on: {
          click: () => {
            color = c.key;
            colorPicked = true;
            syncSwatches();
          },
        },
      });
      sw.dataset.color = c.key;
      fields.swatches.append(sw);
    });
    // 0.2.4（真机 P0-10）：调色板末尾「自定义颜色」彩虹圆，点开现有取色器。
    // 它不是 .swatch（不参与 9 色 roving tabindex），选中自定义色时高亮外环。
    const custom = customColorSwatch(color, (hex) => {
      color = hex;
      colorPicked = true;
      syncSwatches();
    });
    fields.customColorBtn = custom.button;
    fields.customColor = custom;
    fields.swatches.append(custom.button, custom.input);
    // The radio pattern: one tab stop for the group (the checked swatch), and
    // the arrows move both selection and focus. Nine separate tab stops with
    // no arrow handling announced "radio button, 1 of 9" and then ignored
    // the keys that pattern promises.
    fields.swatches.addEventListener('keydown', (e) => {
      const list = [...fields.swatches.querySelectorAll('.swatch')].filter((b) => !b.disabled);
      const i = list.indexOf(document.activeElement);
      if (i < 0) return;
      let j;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % list.length;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + list.length) % list.length;
      else if (e.key === 'Home') j = 0;
      else if (e.key === 'End') j = list.length - 1;
      else return;
      e.preventDefault();
      color = list[j].dataset.color;
      colorPicked = true;
      syncSwatches();
      list[j].focus();
    });

    // --- Buttons ---
    fields.deleteBtn = el('button', {
      class: 'btn btn--danger-outline',
      type: 'button',
      html: icon('trash', { size: 'sm' }) + `<span>${t('common.delete')}</span>`,
      on: { click: handleDelete },
    });
    fields.cancelBtn = el('button', {
      class: 'btn',
      type: 'button',
      text: t('common.cancel'),
      on: { click: close },
    });
    fields.saveBtn = el('button', {
      class: 'btn btn--primary',
      type: 'submit',
      text: t('common.save'),
    });

    const form = el('form', { class: 'modal modal--editor', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'modal-title' }, [
      el('div', { class: 'modal__head' }, [
        el('h2', { class: 'modal__title', id: 'modal-title', text: t('editor.mode.event') }),
        el('button', {
          class: 'icon-btn',
          type: 'button',
          'aria-label': t('common.close'),
          html: icon('close'),
          on: { click: close },
        }),
      ]),
      el('div', { class: 'modal__body' }, [
        // 0.2.16（A4）：会话过期恢复草稿、或冲突后载入服务端版本时的说明条。
        (fields.notice = el('p', {
          class: 'modal__notice',
          role: 'status',
          style: { display: 'none' },
        })),
        fields.modeToggle,
        fields.titleField,
        fields.calendarField,
        fields.lunarRow,
        fields.lunarStatus,
        allDayRow,
        startRow,
        fields.endRow,
        fields.doneRow,
        // The only save errors are about the start/end (or due) instants, so
        // the message belongs right under the time rows it complains about.
        fields.error,
        fields.repeatField,
        // Schedule above, details below.
        el('hr', { class: 'modal__sep' }),
        fields.guestsField,
        fields.meetingField,
        fields.locationField,
        fields.descField,
        el('div', { class: 'field' }, [
          el('span', { class: 'field__label', text: t('editor.colorLabel') }),
          fields.swatches,
        ]),
        // 0.9.13（用户 2026-11-23 第②条）：附件与文件夹移到颜色字段之后。
        // 0.9.16 B7（用户）：两者合并成一块「附件」，用顶部滑块选来源。
        fields.attachmentRow,
        fields.attachmentSeriesHint,
      ]),
      // 0.2.16（A2）：412 的两条出口放在保存按钮上方——就地可操作，不必找别处。
      (fields.conflict = el(
        'div',
        { class: 'modal__conflict', role: 'group', 'aria-label': t('editor.conflict.title'), style: { display: 'none' } },
        [
          (fields.conflictText = el('p', { class: 'modal__conflict-text' })),
          el('div', { class: 'modal__conflict-actions' }, [
            (fields.conflictReloadBtn = el('button', {
              class: 'btn btn--primary',
              type: 'button',
              text: t('editor.conflict.reload'),
              on: { click: () => loadLatestVersion() },
            })),
            (fields.conflictCopyBtn = el('button', {
              class: 'btn',
              type: 'button',
              text: t('editor.conflict.saveAsNew'),
              on: { click: () => saveAsNewCopy() },
            })),
          ]),
        ],
      )),
      el('div', { class: 'modal__foot' }, [
        fields.deleteBtn,
        el('div', { class: 'spacer' }),
        fields.cancelBtn,
        fields.saveBtn,
      ]),
    ]);

    fields.form = form;
    fields.titleHeading = form.querySelector('#modal-title');
    // 点日历下拉以外的任何地方即收起列表（模态自身是焦点陷阱，不会漏到页面外）。
    form.addEventListener('pointerdown', (e) => {
      if (fields.calendarList.hidden) return;
      if (fields.calendarField.contains(e.target)) return;
      closeCalendarList();
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      handleSave();
    });

    // Toggling all-day shows/hides the time inputs.
    fields.allDay.addEventListener('change', () => {
      applyAllDayVisibility();
      // Leaving all-day: re-derive the end from the remembered timed duration so
      // the now-visible time inputs show a sensible span. Without this the end
      // keeps the all-day end-of-day value (≈24h after the start), and the next
      // start-time edit would carry that stale duration and push the end onto the
      // following day.
      if (!fields.allDay.checked) {
        const start = readStart();
        if (!Number.isNaN(start.getTime())) writeEnd(new Date(start.getTime() + lastDuration));
      } else {
        // Entering all-day: preserve the whole-day span. Take the larger of the
        // span the (timed) date inputs currently cover and the remembered all-day
        // span, then rewrite the end date to match. The max is what makes an
        // uncheck→recheck round-trip restore a multi-day event: unchecking shrinks
        // the end to a 1-hour block on the start day, so allDaySpanDays() alone
        // would read back a single day and silently collapse the event. A genuine
        // timed→all-day conversion (a longer or cross-midnight timed event) still
        // wins via allDaySpanDays(), since lastDayCount is only ever 1 there.
        lastDayCount = Math.max(allDaySpanDays(), lastDayCount);
        const start = readStart();
        if (!Number.isNaN(start.getTime())) {
          fields.endDate.value = toDateInputValue(addDays(startOfDay(start), lastDayCount - 1));
        }
      }
      syncLunarRow();
      // 结束日期可能被上面重写过（不派发 change），农历控件要跟着刷新。
      syncDatePickers();
    });

    // Keep the end anchored to the start's duration when start changes.
    fields.startDate.addEventListener('change', shiftEndWithStart);
    fields.startTime.addEventListener('change', shiftEndWithStart);
    // Changing the start date re-labels the repeat presets ("Weekly on <day>")
    // and re-anchors a "Weekly on <day>" rule to the new weekday, so a weekly
    // event's start always stays one of its own occurrences.
    fields.startDate.addEventListener('change', onStartDateChange);

    // When the user edits the end directly, remember the new duration so a
    // later start change preserves it instead of the stale open-time duration.
    fields.endDate.addEventListener('change', rememberDuration);
    fields.endTime.addEventListener('change', rememberDuration);

    // Keep the secondary-zone hint in sync with any time edit — and clear a
    // stale complaint about the instants once they read cleanly again. Every
    // message this editor shows is about the start/end (or due) fields, so a
    // user who has just fixed them should not be left looking at an error they
    // appear unable to clear.
    ['startDate', 'startTime', 'endDate', 'endTime'].forEach((k) =>
      fields[k].addEventListener('change', () => {
        // 0.7.7：结束时间底行时长依赖开始侧与结束日期，任一 change 都要重算。
        fields.endTime.refreshSpan();
        // 0.7.7（「即时行内错误」）：结束与开始完全相同、或结束日期早于开始
        // 日期时立刻报出来，不用等到保存；同一天里早于开始是「次日」，不算错。
        const problem = timeOrderProblem();
        const timeProblem =
          problem === t('editor.error.endTimeBeforeStart') || problem === t('editor.error.endBeforeStart');
        if (problem) showError(problem);
        else if (timesValid()) showError('');
        if (timeProblem) fields.endTime.input.setAttribute('aria-invalid', 'true');
        else fields.endTime.input.removeAttribute('aria-invalid');
        syncLunarRow();
        // 0.2.18（C6④）：任一日期变更后两个农历控件都要重读真值——改开始日期会
        // 连带把结束日期推走（shiftEndWithStart），那次重写不派发 change。
        syncDatePickers();
        syncRepeatAvailability();
      }),
    );

    formApi = { applyTagFor, tagPayload };
    return form;
  }

  /** 开始日期对应的农历（`solarToLunar`），无效日期返回 null。 */
  function startLunar() {
    const start = readStart();
    if (Number.isNaN(start.getTime())) return null;
    return solarToLunar(start.getTime());
  }

  /** 勾「农历」时把农历月/日按当前开始日期定下来（之后保存用它）。 */
  function adoptLunarFromStart() {
    const parts = startLunar();
    if (!parts) return;
    lunarMonth = parts.month;
    lunarDay = parts.day;
    lunarLeap = Boolean(parts.leap);
    lunarYear = parts.year;
  }

  /**
   * 0.8.35：农历态的唯一入口（只有「全天」行上方的开关走这里；弹层两段式已删）。
   *
   * 打开：记下当前开始日期的农历月日；公历重复规则在农历态下看不见（下拉只留
   * 四项），静默保留会变成一条用户改不掉的隐形 RRULE，所以按任务书 B 项回落为
   * 「不重复」。关闭：清掉农历重复与自定义的间隔/结束日期，公历预设恢复原样。
   */
  function setLunarMode(next) {
    const on = Boolean(next);
    if (on === lunar) {
      if (fields.lunarToggle) fields.lunarToggle.checked = lunar;
      return;
    }
    lunar = on;
    dateFieldLunar = on;
    // 0.8.35 §8：弹层开着时切语种，先把弹层关掉——它以构建时的语种渲染，留着会
    // 出现「标题农历、格内公历」的错位（用户要求语种只有一个入口）。
    closeDatePopover();
    if (on) {
      adoptLunarFromStart();
      if (recurrence) recurrence = null;
    } else {
      lunarYearly = false;
      lunarMonthly = false;
      lunarInterval = 1;
      lunarUntil = null;
    }
    if (fields.lunarToggle) fields.lunarToggle.checked = lunar;
    refreshRepeatOptions();
    syncDatePickers();
    syncLunarRow();
  }

  /** 农历重复的可比较形态（规则 + 间隔 + 结束日期），保存时判断是否改过。 */
  function lunarRuleOf() {
    if (!lunar) return 'null';
    const rule = lunarYearly ? LUNAR_RULE_YEARLY : lunarMonthly ? LUNAR_RULE_MONTHLY : null;
    return JSON.stringify({
      rule,
      interval: rule ? lunarInterval || 1 : 1,
      until: rule ? lunarUntil || null : null,
    });
  }

  /**
   * 0.8.38：农历态没有「自定义…」入口（用户 2026-11-18 定：只有每月 / 每年）。
   * 既有系列带着间隔或结束日期时，参数原样保留写回，只在重复下拉下方显示一行
   * **只读**说明，不提供编辑入口：「保留既有设置：每 2 个农历月 · 至 2028-05-01」。
   * 两项都没设时返回空串（说明行不出现）。
   */
  function lunarKeptHintText() {
    const rule = lunarYearly || lunarMonthly;
    if (!lunar || !rule) return '';
    const every = lunarInterval > 1;
    const parts = [];
    if (every) {
      parts.push(
        t(lunarYearly ? 'editor.repeat.lunarEveryYear' : 'editor.repeat.lunarEveryMonth', {
          n: lunarInterval,
        }),
      );
    }
    if (lunarUntil) {
      parts.push(t('editor.repeat.lunarUntil', { date: toDateInputValue(new Date(lunarUntil)) }));
    }
    if (!parts.length) return '';
    return t('editor.repeat.lunarKept', { detail: parts.join(' · ') });
  }

  function syncLunarKeptHint() {
    if (!fields.lunarKeptHint) return;
    const text = lunarKeptHintText();
    fields.lunarKeptHint.textContent = text;
    fields.lunarKeptHint.style.display = text ? '' : 'none';
  }

  /**
   * 0.8.35：「农历」开关行与开始日期同步。
   *
   * - 外出一律隐藏（外出的保存本来就不带农历字段）；
   * - 开始日期超出 1900–2100 年表时开关禁用并显示一行说明（任务书 A 项：不阻塞
   *   保存、不弹错误条）；
   * - 已经处在农历态但日期被改到年表外时，安静地退回公历态，不留一条打不开的
   *   农历记录（保存时 lunar:false，不会写半截标记）。
   */
  function syncLunarRow() {
    if (!fields.lunarRow) return;
    const isOoo = mode === 'ooo';
    fields.lunarRow.style.display = isOoo ? 'none' : '';
    if (isOoo) return;
    const inRange = Boolean(startLunar());
    if (!inRange && lunar) {
      lunar = false;
      lunarYearly = false;
      lunarMonthly = false;
      lunarInterval = 1;
      lunarUntil = null;
      dateFieldLunar = false;
      refreshRepeatOptions();
    }
    fields.lunarToggle.disabled = !inRange;
    fields.lunarToggle.checked = lunar;
    fields.lunarStatus.style.display = inRange ? 'none' : '';
  }

  /**
   * 把两个隐藏的公历真值同步到日期字段（open / writeStart / writeEnd / 任一日期
   * 变更后都会走这里）。事件本身标了农历时，顺带按新开始日期重算农历月日，保存载荷
   * 里的 lunarMonth / lunarDay / lunarLeap 永远和显示的日期一致。
   */
  function syncDatePickers() {
    if (fields.startDateField) fields.startDateField.sync();
    if (fields.endDateField) fields.endDateField.sync();
    if (lunar) adoptLunarFromStart();
  }

  function syncSwatches() {
    // Named here, not at build time: the swatches are built once per modal and
    // a category can be renamed from the sidebar at any point after that. The
    // picker has to say what the sidebar says.
    const names = store.getSettings().categoryNames;
    const swatches = [...fields.swatches.querySelectorAll('.swatch')];
    const checked = swatches.find((sw) => sw.dataset.color === color) || swatches[0];
    swatches.forEach((sw) => {
      // role="radio" → aria-checked (aria-pressed is only valid on toggle buttons).
      sw.setAttribute('aria-checked', String(sw.dataset.color === color));
      // Roving tabindex: Tab reaches the checked swatch; arrows do the rest.
      sw.tabIndex = sw === checked ? 0 : -1;
      const label = categoryLabel(sw.dataset.color, names);
      sw.title = label;
      sw.setAttribute('aria-label', label);
    });
    // 0.2.4：自定义色（合法 hex）时，调色板末尾彩虹圆显示外环并同步取色器值；
    // 9 色选中时也把取色器回填成该颜色。
    // 0.2.8（用户 4）：自定义色选中时圆内显示实际色 + 外环；选 9 色时回到虚线圆。
    if (fields.customColor && typeof fields.customColor.sync === 'function') {
      fields.customColor.sync(color);
    }
  }

  /* ---- Guests --------------------------------------------------------- */

  /** 当前登录用户是不是这条事件的组织者（未指定组织者时视为是）。
   *  用户 2026-12-06：本地账号没有邮箱，组织者可能只带 uid（转让发起人之后）。 */
  function selfIsHost() {
    const org = eventOrganizer();
    if (org) {
      if (org.email) return Boolean(selfEmail) && org.email === selfEmail;
      if (org.uid) return Boolean(selfUid) && org.uid === selfUid;
      return false;
    }
    return Boolean(selfEmail || selfUid);
  }

  /** 这条事件当前的发起人（转让发起人之后以 `hostOverride` 为准）。 */
  function eventOrganizer() {
    return hostOverride || (current && current.organizer) || null;
  }

  /** 这一行是不是当前的发起人（有邮箱按邮箱，本地账号按 uid）。 */
  function guestIsHost(g) {
    const org = eventOrganizer();
    if (!org || !g) return false;
    if (org.email && g.email) return org.email === g.email;
    if (org.uid && g.uid) return org.uid === g.uid;
    return false;
  }

  /** 能不能改参与者。1.0.19 G4/H2：只有事件发起人可以；读写成员不能增删参与人、
   *  不能改参与人权限。共享日历下日历成员是锁定的，发起人只能管理纯文字记录的名字。 */
  function canManageGuests() {
    return selfIsHost();
  }

  /** 1.0.19 §4.2/§5.2：共享日历下本地账号成员（uid）以锁定的 @ 胶囊显示，
   *  不能移除也不能改权限；纯邮箱/仅记录名字的参与者不在锁内，由发起人管理。 */
  function guestLockedByCalendar(g) {
    return calendarShared() && Boolean(g && g.uid);
  }

  /**
   * 能不能在日程里转让发起人（用户 2026-12-06）。
   *
   * 共享日历（整本日历共享给别人）的发起人是日历级的概念，只能整本转让，
   * 日历下的单条日程不提供转让；只有个人日历里单独共享出去的「共享日程」
   * 才允许逐条转让。
   */
  function canTransferHost() {
    // 1.0.19 G7：共享日历下的日程不提供交接入口；共享日程需已保存且有 uid。
    return !isSharedCalendar(currentCalendar())
      && Boolean(current && current.id)
      && Boolean(selfIsHost());
  }


  /** 「+」输入态：点加号才出现输入行，回车加一个后继续留着。 */
  let guestInputOpen = false;

  function setGuestInputOpen(open) {
    // 1.0.19 G4：非发起人不能增删参与人，输入入口不打开。
    if (open && !canManageGuests()) return;
    guestInputOpen = Boolean(open);
    if (!fields.guestInput || !fields.guestAddBtn) return;
    const manage = canManageGuests();
    fields.guestInput.hidden = !manage || !guestInputOpen;
    fields.guestAddBtn.hidden = !manage || guestInputOpen;
    if (guestInputOpen) {
      fields.guestInput.focus();
      // 点「+」就把账号列表拉起来；慢的时候列表回来会按输入框内容重开候选。
      void ensureShareUsers();
    } else {
      fields.guestInput.value = '';
      fields.guestInput.removeAttribute('aria-invalid');
    }
  }

  /** 这一行是不是「我」自己（有邮箱按邮箱，本地账号按 uid）。 */
  function guestIsSelf(g) {
    if (!g) return false;
    if (g.email) return Boolean(selfEmail) && g.email === selfEmail;
    return Boolean(selfUid) && g.uid === selfUid;
  }

  /** 「我」在参与者列表里的那一行（转让发起人后自己会留在列表里）。 */
  function selfGuestRow() {
    if (selfEmail) return { email: selfEmail, status: 'accepted' };
    if (selfUid) {
      return { uid: selfUid, name: (user && user.displayName) || '', status: 'accepted' };
    }
    return null;
  }

  /** 移除一位参与者（原来的 ✕ 行为）。 */
  function removeGuest(index) {
    const g = guests[index];
    if (!g) return;
    if (guestIsSelf(g)) selfRemoved = true;
    guests.splice(index, 1);
    renderGuests();
  }

  /** 单个参与者的权限：读写 / 只读。存在 `role` 上，随事件一起保存。 */
  function setGuestRole(index, role) {
    const g = guests[index];
    if (!g) return;
    g.role = role === 'read' ? 'read' : 'write';
    renderGuests();
    toast(
      t('editor.guestPermSet', {
        name: guestLabel(g),
        perm: role === 'read' ? t('editor.guestPermRead') : t('editor.guestPermWrite'),
      }),
      { variant: 'success' },
    );
  }

  /** 1.0.19 G7：把发起人交接给一位账号参与者——改为发出交接请求，对方在铃铛同意后生效。 */
  function transferHost(index) {
    const g = guests[index];
    if (!g || !g.uid || !current || !current.id) return;
    if (typeof store.createEventShareTransfer !== 'function') return;
    const targetCalId = calendarId || (current && current.calendarId) || lastEventCalendarId || 'default';
    void Promise.resolve(store.createEventShareTransfer(targetCalId, current.id, g.uid))
      .then(
        () => {
          toast(t('share.dialog.transferSent'), { variant: 'success' });
        },
        (err) => {
          toast((err && (err.message || err.code)) || t('share.error.transfer'), { variant: 'error' });
        },
      );
  }

  /** 账号胶囊尾部的三角菜单：转让发起人 / 权限设置 / 删除。 */
  function guestMenuButton(g, index) {
    const name = guestLabel(g);
    const btn = el('button', {
      class: 'guest-chip__menu',
      type: 'button',
      'aria-haspopup': 'menu',
      'aria-label': t('editor.guestMenu', { name }),
      title: t('editor.guestMenu', { name }),
      html: icon('chevron-down', { size: 'sm' }),
    });
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const rect = btn.getBoundingClientRect();
      const items = [];
      if (guestLockedByCalendar(g)) return;
      const isHostRow = guestIsHost(g);
      const manage = canManageGuests();
      // 发起人那一行不提供转让（转给自己没意义）；权限设置两边都留，
      // 转让之后要能改新发起人的权限（用户 m01758）。
      if (manage && !isHostRow && g.uid && canTransferHost()) {
        items.push({ label: t('editor.guestTransfer'), action: () => transferHost(index) });
      }
      if (manage) {
        const role = g.role === 'read' ? 'read' : 'write';
        items.push({
          label: t('editor.guestPerm'),
          submenu: [
            {
              label: t('editor.guestPermWrite'),
              checked: role === 'write',
              action: () => setGuestRole(index, 'write'),
            },
            {
              label: t('editor.guestPermRead'),
              checked: role === 'read',
              action: () => setGuestRole(index, 'read'),
            },
          ],
        });
      }
      // 0.2.x 起：发起人那一行不提供删除；其他行发起人可移除。
      if (manage && !isHostRow) {
        items.push('-');
        items.push({ label: t('editor.guestRemove'), danger: true, action: () => removeGuest(index) });
      }
      if (!items.length) return;
      openContextMenu(
        { clientX: rect.left, clientY: rect.bottom + 4, preventDefault() {} },
        items,
        { source: 'pointer' },
      );
    });
    return btn;
  }

  /** Rebuild the editor's guest rows from the `guests` array. */
  function renderGuests() {
    const host = selfIsHost();
    // 只清胶囊，保留输入行：连输入框一起清掉会把它从 DOM 摘下来，
    // 正在打字时触发 blur，把刚输入的「@」当成提交清空、候选框也没了（m01915）。
    [...fields.guestList.children].forEach((node) => {
      if (node !== fields.guestInput && node !== fields.guestAddBtn) node.remove();
    });
    guests.forEach((g, i) => {
      const label = guestLabel(g);
      // 历史数据里可能留下没有名字的空条目：不渲染空胶囊。
      if (!label) return;
      const isSelfHost = guestIsHost(g) || (host && guestIsSelf(g));
      const isAccount = Boolean(g.email || g.uid);
      const manage = canManageGuests();
      // 1.0.19 §5.1：受邀的本地账号参与者显示「@名字（待确认）/（已接受）」；
      // 发起人显示「发起人」，不显示括号状态（G15）。
      const statusRaw = isSelfHost ? t('editor.organizer') : guestStatusLabel(g.status);
      const statusText = isAccount && !isSelfHost ? `（${statusRaw}）` : statusRaw;
      // 用户 2026-12-06（m01387）：真实账号的名称前加 @，尾部换成三角菜单
      // （转让发起人 / 权限设置 / 删除）；普通名字没有状态、没有菜单，只留 ✕。
      const parts = [
        el('span', {
          class: 'guest-chip__text',
          text: isAccount && !isSelfHost ? `@${label}` : label,
        }),
      ];
      if (isAccount) parts.push(el('span', { class: 'guest-chip__status', text: statusText }));
      parts.push(
        isAccount
          ? (manage && !guestLockedByCalendar(g) ? guestMenuButton(g, i) : document.createTextNode(''))
          : (manage ? el('button', {
              class: 'guest-chip__x',
              type: 'button',
              'aria-label': t('editor.removingGuest', { email: label }),
              title: t('editor.guestRemove'),
              html: icon('close', { size: 'sm' }),
              on: { click: () => removeGuest(i) },
            }) : document.createTextNode('')),
      );
      fields.guestList.append(
        el(
          'span',
          {
            class: isAccount ? 'guest-chip guest-chip--user' : 'guest-chip guest-chip--name',
            title: g.email ? `${statusText} · ${g.email}` : label,
          },
          parts,
        ),
      );
    });
    // 输入行与「+」永远排最后：隐藏的那个不占位，顺手把状态同步一次。
    const manageInputs = canManageGuests();
    fields.guestInput.hidden = !manageInputs || !guestInputOpen;
    fields.guestAddBtn.hidden = !manageInputs || guestInputOpen;
    // 已经在里面就不要重复搬动：搬动聚焦中的输入框会让它 blur，把刚打的
    // 「@」当成提交清掉，候选框也随之消失（用户 m01915「还是没有候选框」）。
    if (fields.guestInput.parentElement !== fields.guestList) {
      fields.guestList.append(fields.guestInput, fields.guestAddBtn);
    } else if (fields.guestAddBtn.parentElement !== fields.guestList) {
      fields.guestList.append(fields.guestAddBtn);
    }
  }

  /** The organizer is implicitly a participant (that's how Google models it):
   *  once my own event has other guests, put me at the top of the list as
   *  accepted — unless the user already took themself off this open. Idempotent;
   *  safe to call any time. */
  function maybeAddSelfGuest() {
    if (!scrim || viewing || mode !== 'event' || !selfIsHost() || selfRemoved) return;
    // 本地账号没有邮箱：发起人不自动进参与者列表（与 1.0.9 之前的观感一致），
    // 否则会渲染出一枚没有名字、只剩 ✕ 的空胶囊。
    if (!selfEmail) return;
    if (!guests.length || guests.some((g) => g.email === selfEmail)) return;
    guests.unshift({ email: selfEmail, status: 'accepted' });
    renderGuests();
  }

  /** 当前账号邮箱在打开编辑器时就已确定（/api/v1/me），无需再弹权限框。 */
  function ensureSelfEmail() {
    return Promise.resolve(selfEmail);
  }

  /** 添加一位参与者（已存在则不重复添加）。 */  function addGuest(email, name = '') {
    if (guests.some((g) => g.email === email)) return;
    guests.push(name ? { email, name, status: 'needs-action' } : { email, status: 'needs-action' });
    renderGuests();
    // 组织者默认也是参与者：把自己加入自己事件的参与者列表。
    ensureSelfEmail().then(maybeAddSelfGuest);
  }

  /**
   * 添加一位「本地账号」参与者：只有名称、没有邮箱（用户 2026-12-06 定的口径）。
   *
   * 共享日历里的成员本来就是本地账号，导出 ICS 时 ics.js 会跳过没有邮箱的项，
   * 所以不会写出 `mailto:undefined`。共享日历内的默认状态是「已同意」。
   */
  function addLocalGuest(name, status = 'accepted') {
    const clean = String(name || '').trim();
    if (!clean) return;
    if (guests.some((g) => !g.email && String(g.name || '').trim() === clean)) return;
    guests.push({ email: '', name: clean, status });
    renderGuests();
  }

  /** 一级缓存：本机账号列表（显示名 + id），给参与者候选框用。 */
  let sharedUsersCache = [];

  /** 候选里「@名称」→ { uid, name } 的对照表，选中后据此建账号参与者。 */
  const suggestAccountMap = new Map();

  /** 载入本机账号列表（只在第一次打开参与者字段时请求一次）。 */
  async function ensureShareUsers() {
    if (sharedUsersCache.length) return sharedUsersCache;
    try {
      const users = typeof store.listShareUsers === 'function' ? await store.listShareUsers() : [];
      sharedUsersCache = Array.isArray(users) ? users : [];
    } catch {
      sharedUsersCache = [];
    }
    // 列表回来时输入框里已经有字：按当前内容重开一次候选。
    if (
      fields.guestInput &&
      fields.guestInput.value.trim() &&
      document.activeElement === fields.guestInput
    ) {
      fields.guestInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return sharedUsersCache;
  }

  /**
   * 参与者候选（用户 2026-12-06）：
   *  - 只列本机账号，显示成「@名称」，与胶囊上的 @ 前缀一致；
   *  - 已经加进参与者的人不再出现；
   *  - 打 `@` 就该出全部账号，所以候选的 key 也带 `@`。
   */
  function guestSuggestCandidates() {
    suggestAccountMap.clear();
    // 1.0.19 §4.2：共享日历的本地账号参与者只能是日历成员（已锁定在胶囊里），不再给账号候选。
    if (calendarShared()) return [];
    const takenUid = new Set(guests.map((g) => String(g.uid || "")).filter(Boolean));
    const takenName = new Set(
      guests.map((g) => String(g.name || "").trim().toLowerCase()).filter(Boolean),
    );
    const out = [];
    for (const u of sharedUsersCache || []) {
      if (!u) continue;
      const name = String(u.displayName || u.username || u.name || "").trim();
      if (!name) continue;
      const uid = String(u.id || u.uid || "");
      if (uid && takenUid.has(uid)) continue;
      if (takenName.has(name.toLowerCase())) continue;
      const text = `@${name}`;
      suggestAccountMap.set(text, { uid, name });
      out.push({ text, key: text });
    }
    return out;
  }

  /** 把一位本机账号加进参与者（只存 uid + 名称，不写邮箱）。 */
  function addAccountGuest({ uid, name }) {
    const clean = String(name || '').trim();
    if (!clean) return;
    if (uid && guests.some((g) => String(g.uid || '') === String(uid))) return;
    if (guests.some((g) => !g.uid && String(g.name || '').trim().toLowerCase() === clean.toLowerCase())) {
      return;
    }
    const status = isSharedCalendar(currentCalendar()) ? 'accepted' : 'needs-action';
    guests.push({ email: '', uid: String(uid || ''), name: clean, status });
    renderGuests();
  }

  /**
   * 1.0.0 P1（用户 2026-12-06）：共享日历的「参与者」默认带上共享成员。
   *
   * 本地账号没有邮箱，成员按 `{ uid, name, status }` 存，导出 ICS 时由 ics.js
   * 的 `if (!g.email) continue` 跳过，不写 ATTENDEE。只在新建事件且参与者为空时
   * 预填一次；用户加过人或已有参与者就不动。
   */
  async function prefillSharedMembers() {
    if (mode !== 'event' || viewing || !multiCalendar() || guests.length) return;
    const cal = currentCalendar();
    if (!isSharedCalendar(cal)) return;
    const targetCalendarId = calendarId;
    // 发起人视角要查名称，参与者视角只知道发起人，不必请求。
    const users = cal.shared === true ? sharedUsersCache : await ensureShareUsers();
    sharedUsersCache = users;
    // 1.0.17（用户 2026-12-19）：等账号列表期间可能已改选日历或关窗。
    // 回来时不是同一本共享日历就不再预填，否则隐藏的参与者会被写进个人日历。
    if (!scrim || guests.length || calendarId !== targetCalendarId) return;
    if (!isSharedCalendar(currentCalendar())) return;
    const rows = sharedMemberRows(cal, users);
    if (!rows.length) return;
    guests = rows;
    openedGuestsJson = JSON.stringify(guests);
    prefilledGuestsJson = JSON.stringify(guests);
    selfRemoved = false;
    renderGuests();
    maybeAddSelfGuest();
  }

  /** 参与者输入框的文本，按邮箱处理。 */
  function typedGuestEmail() {
    return fields.guestInput.value.trim().replace(/,+$/, '').toLowerCase();
  }

  /** Turn the guest input's text into a guest entry. Returns false (and marks
   *  the field, unless quiet) when the text isn't an email. */
  function commitGuestInput({ quiet } = {}) {
    const value = typedGuestEmail();
    if (!value) return true;
    // 用户 2026-12-06：回车一次加一个胶囊。有邮箱的是真实账号；`@名称` 命中
    // 本机账号就按账号加（主题色胶囊），否则 `@` 去掉按普通名字加（灰胶囊）。
    if (GUEST_EMAIL_RE.test(value)) {
      addGuest(value);
    } else if (isSharedCalendar(currentCalendar()) || sharedEventEditing) {
      // 1.0.17（用户 2026-12-19）：我的日历里的共享日程与共享日历一样，
      // 参与者可以按本机账号名称或普通名字添加。
      const name = value.replace(/^@/, '').trim();
      const account = (sharedUsersCache || []).find(
        (u) =>
          String((u && (u.displayName || u.username)) || '')
            .trim()
            .toLowerCase() === name.toLowerCase(),
      );
      if (account) {
        addAccountGuest({
          uid: String(account.id || ''),
          name: String(account.displayName || account.username || '').trim(),
        });
      } else {
        addLocalGuest(name);
      }
    } else {
      if (!quiet) fields.guestInput.setAttribute('aria-invalid', 'true');
      return quiet;
    }
    fields.guestInput.value = '';
    fields.guestInput.removeAttribute('aria-invalid');
    return true;
  }

  /** Moving the start date follows a single-weekday "Weekly on <day>" rule to the
   *  new weekday (the preset shape), so the start never falls on a day the series
   *  doesn't recur — which would leave the start date without an occurrence.
   *  Multi-day, non-weekly, or every-N-weeks rules are treated as custom and left
   *  alone. Runs only on an explicit start-date change, never on open, so a rule
   *  the user deliberately built is not silently rewritten.
   *
   *  Only when the save will honor the picked start date — a new event or a plain
   *  event, both routed through saveEvent. Editing an existing series (updateSeries
   *  / updateFuture) keeps the master/split's original anchor date and carries only
   *  the time of day across, so re-anchoring the weekday there would desync the
   *  weekday from the kept date and clip the first occurrence. */
  function reanchorWeeklyPreset() {
    if (current && current.seriesId) return;
    if (!recurrence || recurrence.freq !== 'weekly') return;
    // Follow ONLY the plain "Weekly on <day>" preset to the new weekday. A custom
    // weekly rule — a different weekday, every-N-weeks, or a count/until end — is
    // shown via the "__current" option, so its last committed <select> value is
    // never 'weekly'. The old shape test (interval 1 + a single weekday) also
    // matched those custom rules and silently overwrote the weekday the user
    // deliberately chose in the custom builder whenever the start date moved.
    if (lastRepeatValue !== 'weekly') return;
    recurrence = { ...recurrence, byWeekday: [readStart().getDay()] };
  }

  function onStartDateChange() {
    reanchorWeeklyPreset();
    refreshRepeatOptions();
  }

  /**
   * 0.8.35：农历态的重复下拉只有三项——不重复 / 每年（农历）/ 每月（农历）。
   *
   * 0.8.38（用户 2026-11-18 定）：农历不再提供「自定义…」，也没有间隔与结束日期
   * 的编辑入口——「重复-农历就不需要自定义了，就只有每月每年的概念」。公历的
   * 每天、每周X、每月第N个周X、每周工作日在农历里同样没有对应语义，全部不出现，
   * 免得「看着是公历、实际按农历跑」。已有系列若带 lunarInterval / lunarUntil，
   * 选中项仍是每年 / 每月，参数原样保留（保存时写回），只多一行只读说明。
   */
  function refreshLunarRepeatOptions() {
    const key = lunarMonthly ? 'monthly' : lunarYearly ? 'yearly' : 'none';
    clear(fields.repeat);
    [
      ['none', t('recurrence.preset.none')],
      ['yearly', t('editor.repeat.yearlyLunar')],
      ['monthly', t('editor.repeat.monthlyLunar')],
    ].forEach(([value, label]) => {
      const opt = el('option', { value, text: label });
      if (value === key) opt.selected = true;
      fields.repeat.append(opt);
    });
    fields.repeat.value = key;
    syncLunarKeptHint();
  }

  /**
   * 0.8.36（任务书 §C）：任务的重复规则以到期日为锚——没有（或非法）到期日就
   * 不能选重复，下拉禁用并在行下写明原因。事件不受影响（它的锚是开始时间，
   * 清空后由 onRepeatChange 自己拦）。
   */
  function syncRepeatAvailability() {
    if (!fields.repeat || !fields.repeatHint) return;
    const unusable = mode === 'task' && Number.isNaN(readStart().getTime());
    fields.repeat.disabled = unusable;
    fields.repeatHint.style.display = unusable ? '' : 'none';
    fields.repeatHint.textContent = unusable ? t('editor.repeatNeedDue') : '';
  }

  /** Rebuild the Repeat <select> options + selection for the current start. */
  function refreshRepeatOptions() {
    const start = readStart();
    if (Number.isNaN(start.getTime())) return;
    const startMs = start.getTime();
    if (lunar) {
      refreshLunarRepeatOptions();
      lastRepeatValue = fields.repeat.value;
      return;
    }
    const presets = buildPresets(startMs);
    // 0.2.12：「每年（农历）」在数据上不是 recurrence（不写 RRULE），选中项由
    // lunarYearly 单独表示；其余情况仍按规则匹配。
    let key = lunarYearly ? 'yearly' : (recurrence ? matchPreset(recurrence, startMs) : 'none');

    // A preset rule follows the start date the user picks ("Weekly on Monday"
    // becomes "Weekly on Tuesday" if they move it), while a custom rule stays.
    if (recurrence && key !== 'custom' && key !== 'none') {
      const p = presets.find((x) => x.key === key);
      if (p && p.rule) recurrence = { ...p.rule };
    }

    clear(fields.repeat);
    presets.forEach((p) => {
      if (p.key === 'custom' && key === 'custom' && recurrence) {
        const cur = el('option', { value: '__current', text: describeRecurrence(recurrence, startMs) });
        cur.selected = true;
        fields.repeat.append(cur);
      }
      // 勾了「农历」时「每年」要写明是按农历循环（否则用户以为还是公历同日）。
      const label = p.key === 'yearly' && lunar ? t('editor.repeat.yearlyLunar') : p.label;
      const opt = el('option', { value: p.key, text: label });
      if (p.key === key && key !== 'custom') opt.selected = true;
      fields.repeat.append(opt);
    });
    lastRepeatValue = fields.repeat.value;
    // 公历态不该出现农历的只读说明（关开关、换到公历预设都要立刻收掉）。
    syncLunarKeptHint();
  }

  function onRepeatChange() {
    const val = fields.repeat.value;
    if (val === '__current') return; // the current custom rule — no change
    // Every repeat rule is written against the start date: the presets are
    // LABELLED from it ("Weekly on Saturday"), and the custom builder derives
    // its whole form from it — the weekday circle, "Monthly on day N", "the
    // Nth <weekday>", and the earliest date "Ends on" may pick. With the date
    // field cleared (a native date input can always be emptied) that start is
    // an Invalid Date, and the builder rendered "Monthly on day NaN" / "the
    // NaNth undefined" over a blank, min-less end date whose "Ends on" then
    // silently resolved to "never". refreshRepeatOptions already refuses to
    // run without a valid start; refuse to change the rule for the same
    // reason, and say why instead of leaving a dead-looking dropdown.
    const start = readStart();
    if (Number.isNaN(start.getTime())) {
      // Snap back and say why, but do NOT move focus to the date field: Chrome
      // fires `change` on every arrow press over a closed <select>, so a
      // keyboard user stepping through Repeat would have the keypress swallowed
      // and be teleported out of the control they were using. The message is
      // role="alert" and sits directly above this row.
      fields.repeat.value = lastRepeatValue;
      showError(t('editor.error.repeatNeedsStart'));
      return;
    }
    // 0.8.35 / 0.8.38：农历态只有三项，规则由 lunarYearly / lunarMonthly 表示
    // （不写 RRULE）。没有「自定义…」入口，也就没有间隔 / 结束日期的改动路径：
    // 已有系列上的 lunarInterval / lunarUntil 原样留着，选「不重复」才随规则一起清空。
    if (lunar) {
      lunarYearly = val === 'yearly';
      lunarMonthly = val === 'monthly';
      if (!lunarYearly && !lunarMonthly) {
        lunarInterval = 1;
        lunarUntil = null;
      }
      refreshRepeatOptions();
      syncLunarRow();
      return;
    }
    if (val === 'custom') {
      // Revert the visible selection until the dialog resolves.
      fields.repeat.value = lastRepeatValue;
      // "Ends on" may not precede the series' first occurrence. For a series
      // occurrence that floor is the MASTER's start (an earlier bound
      // legitimately shortens the series); for a plain/new event it is the
      // displayed start itself.
      const master = current && current.seriesId ? store.getEvent(current.seriesId) : null;
      openCustomRecurrence({
        rule: recurrence,
        startMs: start.getTime(),
        anchorMs: master ? master.start : start.getTime(),
        weekStartsOn: store.getSettings().weekStartsOn,
        onDone: (rule) => {
          recurrence = rule;
          refreshRepeatOptions();
        },
      });
      return;
    }
    const startMs = start.getTime();
    const preset = buildPresets(startMs).find((p) => p.key === val);
    // 0.2.12：勾了「农历」再选「每年」= 按农历同月同日循环（lunarRule 落库，
    // 服务端展开 RDATE），因此这里不能再写 yearly 的 RRULE。
    if (val === 'yearly' && lunar) {
      lunarYearly = true;
      recurrence = null;
    } else {
      lunarYearly = false;
      recurrence = preset && preset.rule ? { ...preset.rule } : null;
    }
    refreshRepeatOptions();
    syncLunarRow();
  }

  function applyAllDayVisibility() {
    const allDay = fields.allDay.checked;
    fields.startTime.hidden = allDay;
    fields.endTime.hidden = allDay;
    // Reminders are minute offsets from the start time — meaningless for an
    // all-day event, and neither out-of-office blocks nor tasks carry them.
  }

  function readStart() {
    return fromDateTimeInputs(fields.startDate.value, fields.allDay.checked ? '00:00' : fields.startTime.value);
  }
  function readEnd() {
    return fromDateTimeInputs(fields.endDate.value, fields.allDay.checked ? '00:00' : fields.endTime.value);
  }

  /** Is a time field the current mode saves sitting empty? readStart/readEnd
   *  read '' as 00:00, which is right for every consumer that only wants the
   *  date — but a save must not turn a cleared time into midnight without a
   *  word. Only a native time input (touch devices) can be emptied; the
   *  combobox keeps its last committed time. */
  function timesMissing() {
    if (fields.allDay.checked) return false;
    if (!fields.startTime.value) return true;
    return mode !== 'task' && !fields.endTime.value;
  }

  /** Why the start and end, as entered, don't describe a span — or '' when
   *  they do. An end time earlier than the start on the SAME date is not a
   *  problem: it means the next morning (a 10 PM – 1 AM party), and readTimes
   *  rolls it over midnight. An end on an earlier date, or equal to the
   *  start, is a mistake to name — the editor used to quietly save a
   *  30-minute event (or a one-day all-day event) instead of what was typed. */
  function timeOrderProblem() {
    if (mode === 'task') return '';
    const start = readStart();
    const end = readEnd();
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return '';
    if (fields.allDay.checked) {
      return startOfDay(end) < startOfDay(start) ? t('editor.error.endDateBeforeStart') : '';
    }
    if (end > start) return '';
    const sameDay = startOfDay(start).getTime() === startOfDay(end).getTime();
    if (sameDay && end < start) return '';
    return sameDay ? t('editor.error.endTimeBeforeStart') : t('editor.error.endBeforeStart');
  }

  /** Do the time fields the current mode actually saves read as real instants
   *  in the right order? A task has only a due instant (the start row); the
   *  end row is hidden and its inputs stay empty while editing one, so it
   *  must not count. */
  function timesValid() {
    if (timesMissing()) return false;
    if (Number.isNaN(readStart().getTime())) return false;
    if (mode === 'task') return true;
    return !Number.isNaN(readEnd().getTime()) && !timeOrderProblem();
  }

  let lastDuration = 60 * 60_000;
  // The whole-day span (in calendar days) to preserve when an *all-day* event's
  // start date moves. Tracked separately from `lastDuration` (a timed, ms span)
  // because an all-day event's 1-hour `lastDuration` — kept sensible for the
  // "uncheck All day" case — would otherwise collapse a multi-day all-day event
  // to a single day the first time its start date is moved.
  let lastDayCount = 1;
  /** Whole-day span currently shown in the (all-day) date inputs, >= 1. */
  function allDaySpanDays() {
    const s = fromDateTimeInputs(fields.startDate.value, '00:00');
    const e = fromDateTimeInputs(fields.endDate.value, '00:00');
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return 1;
    return Math.max(1, diffCalendarDays(s, e) + 1);
  }
  function shiftEndWithStart() {
    const start = readStart();
    if (Number.isNaN(start.getTime())) return;
    if (fields.allDay.checked) {
      // Move the end date by the same number of days as the start, preserving
      // the whole-day span. (The end time input is hidden for all-day events.)
      fields.endDate.value = toDateInputValue(addDays(startOfDay(start), lastDayCount - 1));
      return;
    }
    const newEnd = new Date(start.getTime() + lastDuration);
    fields.endDate.value = toDateInputValue(newEnd);
    fields.endTime.value = toTimeInputValue(newEnd);
  }
  function rememberDuration() {
    const start = readStart();
    const end = readEnd();
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return;
    // For an all-day event, track only the whole-day span. `lastDuration` must
    // stay the timed default (a 1-hour block) so unchecking All day collapses to
    // a sensible short event — deriving it from the ~24h all-day span here would
    // make "uncheck All day" spill the end onto the next calendar day.
    if (fields.allDay.checked) {
      lastDayCount = allDaySpanDays();
    } else {
      let endMs = end.getTime();
      // Same date, earlier clock time: the editor reads that as the next
      // morning (a 10 PM – 1 AM party — see readTimes). Measure the same span
      // here, or the next start edit would re-apply a stale, shorter duration
      // and quietly collapse the party to an hour on the same evening.
      if (endMs < start.getTime() && startOfDay(start).getTime() === startOfDay(end).getTime()) {
        endMs = addDays(end, 1).getTime();
      }
      if (endMs > start.getTime()) lastDuration = endMs - start.getTime();
      // An explicit timed end edit is the user's newest span intent, so it also
      // re-baselines the remembered whole-day count. Otherwise re-checking
      // "All day" would restore a stale, larger span from before the toggle
      // (the max() in the all-day handler exists only to survive the
      // *untouched* uncheck→recheck round-trip, where no end edit happens).
      lastDayCount = allDaySpanDays();
    }
  }

  function writeStart(date) {
    fields.startDate.value = toDateInputValue(date);
    fields.startTime.value = toTimeInputValue(date);
    // 0.2.18（C6④）：隐藏的公历真值变了，农历下拉与折算文案跟着刷新。
    fields.startDateField.sync();
  }
  function writeEnd(date) {
    fields.endDate.value = toDateInputValue(date);
    fields.endTime.value = toTimeInputValue(date);
    if (fields.endDateField) fields.endDateField.sync();
  }

  function showError(msg) {
    fields.error.textContent = msg;
    fields.error.style.display = msg ? 'block' : 'none';
  }

  /* ---- 0.2.16（A1）：保存中状态 ---------------------------------------- */

  /** 保存中：保存/取消/删除都禁用（防重复提交与半途关窗），按钮变「保存中…」，
   *  容器 aria-busy 让读屏与测试都能判断「还在写」。 */
  let saving = false;
  function setSaving(busy) {
    saving = Boolean(busy);
    if (fields.saveBtn) {
      fields.saveBtn.disabled = saving;
      fields.saveBtn.textContent = saving ? t('editor.saving') : t('common.save');
    }
    if (fields.cancelBtn) fields.cancelBtn.disabled = saving;
    if (fields.deleteBtn) fields.deleteBtn.disabled = saving;
    if (fields.form) {
      if (saving) fields.form.setAttribute('aria-busy', 'true');
      else fields.form.removeAttribute('aria-busy');
    }
  }

  /* ---- 0.2.16（A2/A5）：失败分类、412 出口、弹窗内提示条 ---------------- */

  /** 412 归一错误：api-client 的 ConflictError 或 store 重抛的领域冲突。 */
  function isConflictError(err) {
    return Boolean(err && (err.conflict === true || err.code === 'conflict' || err.status === 412));
  }

  /** 把一次保存失败翻成弹窗内文案（A5：401/403/412/离线各说各的，403 不给「刷新重试」）。 */
  function failureMessage(err) {
    if (isConflictError(err)) return t('editor.error.conflict');
    const status = err && err.status;
    if (status === 401) return t('editor.error.unauthorized');
    if (status === 403) return t('editor.error.forbidden');
    if (status === 413 || (err && err.code === 'tooLarge')) return t('error.tooLarge');
    if (status === 429) return t('error.rateLimited');
    if (status >= 500) return t('error.server');
    return t('editor.error.saveFailed');
  }

  function showNotice(message) {
    if (!fields.notice) return;
    fields.notice.textContent = message || '';
    fields.notice.style.display = message ? '' : 'none';
  }

  let conflictState = null;

  /** 412 出口面板：说明「服务端版本更新过」并给两条出路，而不是让用户重试。 */
  function showConflict(err, asNew) {
    conflictState = { err: err || null, asNew: typeof asNew === 'function' ? asNew : null };
    setSaving(false);
    showError('');
    showNotice('');
    if (!fields.conflict) return;
    fields.conflictText.textContent = t('editor.error.conflict');
    fields.conflictCopyBtn.textContent =
      mode === 'task' ? t('editor.conflict.saveAsTask') : t('editor.conflict.saveAsNew');
    fields.conflict.style.display = '';
    if (fields.conflictReloadBtn) fields.conflictReloadBtn.focus();
  }

  function hideConflict() {
    conflictState = null;
    if (fields.conflict) fields.conflict.style.display = 'none';
  }

  /** 出口一：载入服务端最新版本（放弃我的修改），窗口不关。 */
  function loadLatestVersion() {
    const state = conflictState;
    hideConflict();
    const id = current && current.id;
    const isTask = mode === 'task';
    const latest =
      (state && state.err && state.err.latest) ||
      (id ? (isTask ? store.getTask(id) : store.getEvent(id)) : null);
    if (!latest) {
      showError(t('editor.error.conflictGone'));
      return;
    }
    close();
    openEdit(latest);
    showNotice(t('editor.conflict.reloaded'));
  }

  /** 出口二：另存为一条新记录（新 id 提交），成功后关窗。 */
  function saveAsNewCopy() {
    if (!conflictState || typeof conflictState.asNew !== 'function') return;
    const run = conflictState.asNew;
    hideConflict();
    setSaving(true);
    Promise.resolve(run())
      .then(() => {
        setSaving(false);
        onChange && onChange();
        toast(t('editor.toast.savedAsNew'), { variant: 'success' });
        close();
      })
      .catch((err) => {
        setSaving(false);
        if (isOfflineError(err)) return; // 离线提示已由 offline 层给出
        console.error(err);
        if (isConflictError(err)) showConflict(err, run);
        else showError(failureMessage(err));
      });
  }

  /* ---- 会议链接（只读：保留历史数据，不再生成） -------------------------- */

  /** 只有事件本身带着链接时才显示这一行；不提供新建入口（Puter Meetings 已移除）。 */
  function syncMeetingVisibility() {
    if (!fields.meetingField) return;
    const relevant = mode === 'event' && fields.meetingBox.childNodes.length > 0;
    fields.meetingField.style.display = relevant ? '' : 'none';
  }

  function renderMeeting() {
    if (!fields.meetingBox) return;
    clear(fields.meetingBox);
    if (meeting && meeting.url) {
      fields.meetingBox.append(
        el('div', { class: 'meeting__row' }, [
          el('a', {
            class: 'linkified meeting__url',
            href: meeting.url,
            text: meeting.url,
            target: '_blank',
            rel: 'noopener noreferrer',
          }),
          el('button', {
            class: 'icon-btn meeting__action',
            type: 'button',
            'aria-label': t('editor.copyMeetingLink'),
            title: t('editor.copyMeetingLink'),
            html: icon('copy', { size: 'sm' }),
            on: { click: () => copyText(meeting.url, t('editor.toast.copiedLink')) },
          }),
          el('button', {
            class: 'icon-btn meeting__action',
            type: 'button',
            'aria-label': t('editor.removeMeetingLink'),
            title: t('editor.removeMeetingLink'),
            html: icon('close', { size: 'sm' }),
            on: { click: removeMeetingLink },
          }),
        ]),
      );
    }
    syncMeetingVisibility();
  }

  function removeMeetingLink() {
    // 链接只从这条事件上移除，不删除任何远端资源。
    meeting = null;
    renderMeeting();
    fields.guestInput?.focus();
  }

  async function handleSave() {
    if (saving) return; // 0.2.16（A1）：保存中再按一次不重复提交
    if (mode === 'task') return handleSaveTask();
    // Commit any guest email still sitting in the input; refuse to save while
    // it holds text that isn't an email (the field is marked, focus returns).
    if (mode === 'event' && !commitGuestInput()) {
      fields.guestInput.focus();
      return;
    }
    const readTimes = () => {
      const allDay = fields.allDay.checked;
      let start = readStart();
      let end = readEnd();
      if (timesMissing() || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
        showError(t('editor.error.invalidTimes'));
        return null;
      }
      const problem = timeOrderProblem();
      if (problem) {
        showError(problem);
        return null;
      }
      if (allDay) {
        start = startOfDay(start);
        end = endOfDay(end);
      } else if (end < start) {
        // Same date, earlier clock time (timeOrderProblem passed everything
        // else): the end is the next morning. Both typed times are kept.
        end = addDays(end, 1);
      }
      return { allDay, start, end };
    };
    let times = readTimes();
    if (!times) return;

    const { allDay, start, end } = times;
    // Snapshot the guest list as the USER left it before the organizer
    // auto-add below: the scope chooser's "did guests change?" must reflect
    // their edits only, or a title-only edit on a series whose list doesn't
    // carry the host (imported events; a host who removed themself on an
    // earlier open) loses its "This event" scope over a change nobody made.
    // Scope 'one' is safe either way — overrides never carry guests.
    const guestsJsonBeforeAutoAdd = JSON.stringify(guests);
    // The chained add from commitGuestInput is a microtask away — make sure an
    // immediate Save still carries me on my own event's guest list.
    // 参与者字段只在共享日历显示；个人日历不主动改参与者列表（数据原样保留）。
    if (fields.guestsField.style.display !== 'none') maybeAddSelfGuest();

    const isOoo = mode === 'ooo';
    // Out-of-office blocks have no invitees. For your own event the organizer
    // becomes you the moment it has guests (that's what ICS export emits); an
    // imported invitation keeps its original organizer.
    const organizer =
      hostOverride ||
      (current && current.organizer) ||
      (!isOoo && guests.length && selfEmail ? { email: selfEmail } : null);
    // The host is implicitly going: adding yourself to your own event must not
    // leave you "awaiting" your own reply.
    const selfIsOrganizer = Boolean(selfEmail && organizer && organizer.email === selfEmail);
    const fieldsPayload = {
      title: fields.title.value.trim() || (isOoo ? t('editor.ooo.defaultTitle') : ''),
      description: fields.description.value.trim(),
      location: fields.location.value.trim(),
      // 只读绑定的 NAS 文件夹；空 = 不绑定。服务端写 X-FNCAL-FOLDER。
      folder: boundFolder || null,
      start: start.getTime(),
      end: end.getTime(),
      allDay,
      color,
      // 0.2.2（①⑨）：只有手动选过色才标记事件级覆盖，否则跟随日历色。
      colorOverride: colorPicked,
      ooo: isOoo,
      // All-day / out-of-office blocks don't carry reminders.
      reminders: allDay || isOoo ? [] : [...reminders],
      guests: isOoo
        ? []
        : guests.map((g) =>
            selfIsOrganizer && g.email === selfEmail && g.status === 'needs-action'
              ? { ...g, status: 'accepted' }
              : { ...g },
          ),
      organizer,
      // Null removes an existing link (see store.updateSeries); out-of-office
      // blocks never carry one.
      meeting: !isOoo && meeting ? { ...meeting } : null,
      // 0.7.0（用户）：单标签；名称写进 categories 供 iCal 导出/外部匹配。
      ...(isOoo || !formApi ? {} : formApi.tagPayload()),
      // 0.3.9：所属日历。系列编辑也传——store.updateSeries / updateFuture 会校验，
      // 并在真的换日历时重写键空间（新键落地后再删旧键）。
      ...(multiCalendar() && calendarId ? { calendarId } : {}),
      // 0.2.12（C11-3）：农历标记。单次=记下农历月日、公历时间点不变；
      // 「每年（农历）」「每月（农历）」另写 lunarRule，服务端据此展开 RDATE
      // （绝不写 RRULE）。0.8.35 的「自定义」= 规则 + 间隔 + 结束日期（不结束为 null）。
      ...(lunar && !isOoo
        ? {
            lunar: true,
            lunarMonth,
            lunarDay,
            lunarLeap,
            lunarRule: lunarYearly ? LUNAR_RULE_YEARLY : lunarMonthly ? LUNAR_RULE_MONTHLY : null,
            lunarInterval: (lunarYearly || lunarMonthly) && lunarInterval > 1 ? lunarInterval : null,
            lunarUntil: (lunarYearly || lunarMonthly) && lunarUntil ? lunarUntil : null,
          }
        : { lunar: false, lunarRule: null, lunarInterval: null, lunarUntil: null }),
    };

    // Editing one occurrence of a recurring series: ask which occurrences the
    // change applies to, then route to the matching store operation.
    if (current && current.seriesId) {
      const occ = current;
      const rule = recurrence;
      // A per-occurrence override can't carry a recurrence rule, so scope
      // "This event" would silently discard a Repeat change (while still
      // pinning a full override). When the rule changed, offer only the scopes
      // that can honor it — as Google Calendar does. Compare NORMALIZED
      // shapes: the custom dialog rebuilds a sparse object, so a no-op
      // round-trip through it would otherwise read as a change.
      const ruleChanged =
        JSON.stringify(normalizeRecurrence(rule, start.getTime()) ?? null) !== openedRuleJson
        // 0.2.12：切到/切走「每年（农历）」也是一次重复规则变更。
        // 0.8.35：农历态比整组（规则 + 间隔 + 结束日期），每月与自定义同样算改动。
        || lunarRuleOf() !== openedLunarRule;
      // A per-occurrence override can't carry a guest list either (guests live
      // on the series master), so a guest change also rules out "This event".
      const guestsChanged = guestsJsonBeforeAutoAdd !== openedGuestsJson;
      // Nor a meeting link — one room serves the whole series.
      const meetingChanged = JSON.stringify(meeting ?? null) !== openedMeetingJson;
      // 0.3.9：换日历只能选「整个系列」或「此事件及以后」——单次覆盖项带不动
      // 日历（日历挂在系列 master 上）。
      const calendarChanged = calendarId !== seriesCalendarId;
      openScopeDialog({
        mode: 'edit',
        allowOne: !ruleChanged && !guestsChanged && !meetingChanged && !calendarChanged,
        onConfirm: (scope) => {
          // 0.2.12：农历每年重复不写 RRULE，规则在这里显式置空。
          // 0.2.16（A1）：close() 交给 applySeriesSave 在成功后执行——写失败时
          // 范围对话框已关，但编辑窗口必须带着字段留在原地。
          applySeriesSave(occ, fieldsPayload, (lunarYearly || lunarMonthly) ? null : rule, scope);
        },
      });
      return;
    }

    // A plain event, or a new event (which becomes a series when a rule is set).
    const editing = Boolean(current);
    const payload = { id: current ? current.id : undefined, ...fieldsPayload };
    // Here `start` is the series anchor (first occurrence), so an "ends on"
    // bound before it means zero occurrences — the event would vanish from
    // every view. Reachable by picking a valid end date, then moving the start
    // date past it. Clamp to the start's own day (a single occurrence).
    // Series-scope edits (above) are exempt: there the anchor is the master's,
    // not the displayed occurrence, and an earlier `until` legitimately
    // shortens the series.
    const clampedRule =
      recurrence && recurrence.until != null && recurrence.until < start.getTime()
        ? { ...recurrence, until: endOfDay(start).getTime() }
        : recurrence;
    // 0.2.12：「每年（农历）」不写公历 RRULE，重复规则必须显式置空，否则服务端
    // 会按公历同日展开，和农历同月同日对不上。0.8.35：「每月（农历）」同理。
    const effectiveRule = (lunarYearly || lunarMonthly) ? null : clampedRule;
    if (effectiveRule) payload.recurrence = effectiveRule;
    else if ((current && current.recurrence) || lunarYearly || lunarMonthly) payload.recurrence = null;

    setSaving(true);
    showError('');
    hideConflict();
    showNotice('');
    Promise.resolve(store.saveEvent(payload))
      .then((saved) => {
        setSaving(false);
        onChange && onChange();
        // 新建事件后记住所用日历（设置里的「上次使用」默认日历）。
        if (!editing && saved && saved.calendarId && typeof store.saveSettings === 'function') {
          const last = store.getSettings().lastCalendarId;
          if (last !== saved.calendarId) {
            Promise.resolve(store.saveSettings({ lastCalendarId: saved.calendarId })).catch(() => {});
          }
        }
        if (saved && saved.ooo) {
          void applyOooDecline(saved, editing);
          close();
          return;
        }
        toast(t(editing ? 'editor.updated' : 'editor.toast.created'), { variant: 'success' });
        close();
      })
      .catch((err) => {
        // 0.2.16（A1）：写入失败绝不关窗——窗口里的 12 个字段就是用户刚输入的内容，
        // 关掉等于丢掉。离线同样保持窗口（offline 层已经提示过，不重复弹错误条）。
        setSaving(false);
        if (isOfflineError(err)) return;
        console.error(err);
        if (isConflictError(err)) {
          showConflict(err, () => store.saveEvent({ ...payload, id: undefined }));
          return;
        }
        showError(failureMessage(err));
      });
  }

  /** Save the current form as a task. Tasks live in their own store (own KV
   *  prefix), so this never touches event logic — it reuses this window's shared
   *  fields: title, all-day, the start inputs (as the single "Due" instant),
   *  the description textarea (as notes), and color. */
  /** 0.8.36：重复任务的锚点——编辑已有重复任务时保留原锚点，新建用这次到期日。 */
  function taskRepeatAnchor(dueMs) {
    if (current && Number.isFinite(current.repeatAnchor)) return Math.round(current.repeatAnchor);
    return Math.round(dueMs);
  }

  function handleSaveTask() {
    if (saving) return; // 0.2.16（A1）：保存中再按一次不重复提交
    const allDay = fields.allDay.checked;
    const due = readStart();
    if (timesMissing() || Number.isNaN(due.getTime())) {
      showError(timesMissing() ? t('editor.error.dueTimeRequired') : t('editor.error.dueDateInvalid'));
      return;
    }
    const editing = Boolean(current);
    const payload = {
      id: current ? current.id : undefined,
      title: fields.title.value.trim(),
      notes: fields.description.value.trim(),
      due: due.getTime(),
      allDay,
      done: fields.doneToggle.checked,
      color,
      colorOverride: colorPicked,
      // 0.8.36（任务书 §A）：任务重复。公历规则写 recurrence，农历重复写
      // lunarRule（互斥）；锚点只在新建时定一次，编辑沿用原锚点，count 与周几
      // 才不会随每次推进漂移。
      ...(lunar
        ? {
            lunar: true,
            lunarMonth,
            lunarDay,
            lunarLeap,
            lunarRule: lunarYearly ? LUNAR_RULE_YEARLY : lunarMonthly ? LUNAR_RULE_MONTHLY : null,
            lunarInterval: (lunarYearly || lunarMonthly) && lunarInterval > 1 ? lunarInterval : null,
            lunarUntil: (lunarYearly || lunarMonthly) && lunarUntil ? lunarUntil : null,
            repeatAnchor: taskRepeatAnchor(due.getTime()),
          }
        : {
            lunar: false,
            recurrence: recurrence ? normalizeRecurrence(recurrence, due.getTime()) : null,
            repeatAnchor: recurrence ? taskRepeatAnchor(due.getTime()) : null,
          }),
      ...(multiCalendar() && calendarId ? { calendarId } : {}),
      // 0.7.0（用户）：任务同样单标签。
      ...(formApi ? formApi.tagPayload() : {}),
    };
    setSaving(true);
    showError('');
    hideConflict();
    showNotice('');
    Promise.resolve(store.saveTask(payload))
      .then(() => {
        setSaving(false);
        onChange && onChange();
        toast(t(editing ? 'editor.toast.taskUpdated' : 'editor.toast.taskCreated'), { variant: 'success' });
        close();
      })
      .catch((err) => {
        // 0.2.16（A1）：任务同样失败不关窗，字段与备注都留着。
        setSaving(false);
        if (isOfflineError(err)) return; // 离线提示已由 offline 层给出
        console.error(err);
        if (isConflictError(err)) {
          showConflict(err, () => store.saveTask({ ...payload, id: undefined }));
          return;
        }
        showError(failureMessage(err));
      });
  }

  /** After saving an out-of-office block, dim (decline) the plain events it now
   *  overlaps, and surface an Undo for the batch. `quiet` skips the plain
   *  confirmation when nothing was declined — for a caller that already
   *  toasted the save itself (a series-scope edit, whose toast carries the
   *  edit's own Undo). */
  function applyOooDecline(ooo, editing, { quiet = false } = {}) {
    return Promise.resolve(store.applyOutOfOffice(ooo)).then((res) => {
      onChange && onChange();
      const n = res && res.declined ? res.declined.length : 0;
      if (!n) {
        if (!quiet) toast(t(editing ? 'editor.toast.oooUpdated' : 'editor.toast.oooSet'), { variant: 'success' });
        return;
      }
      toast(t('editor.toast.oooDeclined', { count: n }), {
        variant: 'success',
        action: {
          label: t('common.undo'),
          onClick: () => {
            if (isBlocked()) return void toast(t('editor.error.offlineWrite'));
            Promise.resolve(res.undo())
              .then(() => onChange && onChange())
              .catch(reportUndoFailure);
          },
        },
      });
    });
  }

  function applySeriesSave(occ, payload, rule, scope) {
    let op;
    if (scope === 'one') {
      op = store.updateOccurrence(occ.seriesId, occ.recurrenceId, payload);
    } else if (scope === 'future') {
      op = store.updateFuture(occ.seriesId, occ.recurrenceId, { ...payload, recurrence: rule });
    } else {
      op = store.updateSeries(occ.seriesId, { ...payload, recurrence: rule });
    }
    setSaving(true);
    showError('');
    hideConflict();
    showNotice('');
    Promise.resolve(op)
      .then((res) => {
        setSaving(false);
        onChange && onChange();
        const isOoo = Boolean(res && res.event && res.event.ooo);
        toast(t(isOoo ? 'editor.toast.oooUpdated' : 'app.toast.eventUpdated'), { variant: 'success', action: undoAction(res) });
        close();
        if (!isOoo) return;
        // 重复的外出块也要把与它重叠的普通事件标记为已婉拒，与单次外出一致；
        // 仅编辑本次时只扫这一次的窗口。
        const swept = scope === 'one' ? materializeOccurrence(res.event, occ.recurrenceId) : res.event;
        return swept ? applyOooDecline(swept, true, { quiet: true }) : null;
      })
      .catch((err) => {
        // 0.2.16（A1）：系列保存失败同样不关窗（范围对话框已关，编辑窗口留着）。
        setSaving(false);
        if (isOfflineError(err)) return; // 离线提示已由 offline 层给出
        console.error(err);
        if (isConflictError(err)) {
          showConflict(err, () => store.saveEvent({ ...payload, id: undefined, ...(rule ? { recurrence: rule } : {}) }));
          return;
        }
        showError(failureMessage(err));
      });
  }

  /** Build an Undo toast action from a store result exposing `undo`. The undo
   *  closes over raw store internals and bypasses the offline write-gate, so
   *  refuse it while offline (read-only) instead of mutating / hitting the KV. */
  function undoAction(res) {
    if (!res || typeof res.undo !== 'function') return undefined;
    return {
      label: t('common.undo'),
      onClick: () => {
        if (isBlocked()) return void toast(t('editor.error.offlineWrite'));
        Promise.resolve(res.undo())
          .then(() => onChange && onChange())
          .catch(reportUndoFailure);
      },
    };
  }

  /**
   * Rejection handler for an Undo. The store restores memory and re-renders
   * BEFORE it awaits the network, so an undo whose write then fails leaves the
   * event back on screen and silently gone again on the next load — say so,
   * exactly as app.js does for its own Undo actions. Offline rejections stay
   * quiet: the write-gate already showed its notice.
   */
  function reportUndoFailure(err) {
    if (isOfflineError(err)) return;
    console.error(err);
    toast(t('editor.error.undo'), { variant: 'danger' });
  }

  function handleDelete() {
    if (!current) return close();
    if (mode === 'task') return handleDeleteTask();
    const removed = current;

    // Deleting one occurrence of a recurring series: ask the scope first.
    if (removed.seriesId) {
      openScopeDialog({
        mode: 'delete',
        onConfirm: (scope) => {
          applySeriesDelete(removed, scope);
          close();
        },
      });
      return;
    }

    // 已发出的邀请函与撤销逻辑随邮件栈一并移除；删除只影响本机日历数据。
    Promise.resolve(store.deleteEvent(removed.id))
      .then(() => {
        onChange && onChange();
        toast(t('editor.deleted'), {
          variant: 'default',
          action: {
            label: t('common.undo'),
            onClick: () => {
              Promise.resolve(store.saveEvent(removed))
                .then(() => onChange && onChange())
                .catch(reportUndoFailure);
            },
          },
        });
      })
      .catch((err) => {
        if (isOfflineError(err)) return; // the offline notice already showed
        console.error(err);
        toast(t('editor.error.deleteEvent'), { variant: 'danger' });
      });
    close();
  }

  function handleDeleteTask() {
    const removed = current;
    if (!removed) return close();
    Promise.resolve(store.deleteTask(removed.id))
      .then(() => {
        onChange && onChange();
        toast(t('editor.toast.taskDeleted'), {
          variant: 'default',
          action: {
            label: t('common.undo'),
            onClick: () =>
              Promise.resolve(store.saveTask(removed))
                .then(() => onChange && onChange())
                .catch(reportUndoFailure),
          },
        });
      })
      .catch((err) => {
        if (isOfflineError(err)) return; // the offline notice already showed
        console.error(err);
        toast(t('editor.error.deleteTask'), { variant: 'danger' });
      });
    close();
  }

  function applySeriesDelete(occ, scope) {
    let op;
    let fallbackUndo;
    if (scope === 'one') {
      op = store.deleteOccurrence(occ.seriesId, occ.recurrenceId);
    } else if (scope === 'future') {
      op = store.deleteFuture(occ.seriesId, occ.recurrenceId);
    } else {
      // Whole series: deleteEvent returns the removed master to re-save on undo.
      op = Promise.resolve(store.deleteEvent(occ.seriesId)).then((master) => {
        fallbackUndo = master ? () => store.saveEvent(master) : null;
        return null;
      });
    }
    Promise.resolve(op)
      .then((res) => {
        onChange && onChange();
        const action = res && res.undo ? undoAction(res) : undoAction({ undo: fallbackUndo });
        toast(t('editor.deleted'), { variant: 'default', action });
      })
      .catch((err) => {
        if (isOfflineError(err)) return; // the offline notice already showed
        console.error(err);
        toast(t('editor.error.deleteEvent'), { variant: 'danger' });
      });
  }

  function trapFocus(e) {
    if (e.key !== 'Tab' || !scrim) return;
    const focusables = scrim.querySelectorAll(
      'button, input, textarea, select, a[href], [tabindex]:not([tabindex="-1"])',
    );
    if (!focusables.length) return;
    const list = [...focusables].filter((n) => n.offsetParent !== null || n === document.activeElement);
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    if (!scrim.contains(document.activeElement)) {
      // Clicking a non-interactive part of the dialog (a label, padding) blurs
      // focus to <body>; the next Tab would then walk the page BEHIND the
      // aria-modal scrim. Pull it back inside instead.
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function onKeydown(e) {
    // A nested dialog (custom recurrence / scope chooser) handles its own keys.
    if (document.querySelector('.dialog-scrim')) return;
    // Mid-IME composition, Escape belongs to the input method — it cancels the
    // candidate being composed in the title, not the whole editor with
    // everything typed into it. (keyCode 229 covers engines that don't set
    // isComposing on the key that ends a composition.)
    if (e.isComposing || e.keyCode === 229) return;
    // A combobox with its list open (a time field) owns Escape: it closes the
    // list, not the editor. This listener runs in the capture phase, ahead of
    // the field's own handler, so it has to step aside here rather than rely
    // on the field stopping propagation.
    if (e.key === 'Escape' && ownsEscape(e.target)) return;
    // 1.0.19 R2：参与人输入框自己吃掉 Escape——候选开着先收候选，否则清空并收起输入框，
    // 不关闭整个编辑器（捕获阶段必须先让开，光 stopPropagation 来不及）。
    if (e.key === 'Escape' && fields.guestInput && e.target === fields.guestInput) {
      e.preventDefault();
      e.stopPropagation();
      if (fields.guestSuggest && fields.guestSuggest.isOpen && fields.guestSuggest.isOpen()) {
        fields.guestSuggest.close();
        return;
      }
      fields.guestInput.value = '';
      fields.guestInput.removeAttribute('aria-invalid');
      setGuestInputOpen(false);
      return;
    }
    // 0.8.35 §9：日期弹层开着时 Escape 先归它（关年月选择器 → 关弹层），
    // 不能把整个编辑器一起关掉。弹层自己的 capture 监听在它打开时才挂上，
    // 排在本监听之后，所以这里必须主动让开。
    if (e.key === 'Escape' && document.querySelector('.date-pop')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      handleSave();
    } else if (e.key === 'Tab') {
      trapFocus(e);
    }
  }

  /* ----------------------------------------- 0.9.0 附件（挂某一次日程） */

  // 0.9.9（P5）：上限以实例附件设置为准（`listAttachments` 在 NAS 附件库分支会带回
  // `limits`，应用内分支不带，所以另取一次实例设置）。
  // 0.9.34 R63（用户 2026-11-26）：删掉写死的 40 MB / 20 MB 兜底——取不到服务端值就
  // 显示「—」，不再编一个数字；总量开关关掉仍显示「不限」（那是语义，不是兜底）。
  const BYTES_PER_MB = 1024 * 1024;
  let attachLimits = null;

  /** 0.9.30 R56：日程总量上限可以关掉。关掉时服务端把 maxEventBytes 序列化成 null
      （Infinity 进不了 JSON），或直接在 values 里带 attachmentEventLimitEnabled:false。
      两种情况都记成「该维度不限」，不许回落到写死的 40 MB。 */
  function isUnlimitedEventLimit(fromList, values) {
    if (values && values.attachmentEventLimitEnabled === false) return true;
    return Boolean(fromList)
      && Object.prototype.hasOwnProperty.call(fromList, 'maxEventBytes')
      && fromList.maxEventBytes === null;
  }

  /** 把「列表回包的 limits」与「实例设置 values」归一成同一份字节上限。 */
  function mergeAttachLimits(fromList, values) {
    const listEvent = Number(fromList && fromList.maxEventBytes);
    const listFile = Number(fromList && fromList.maxFileBytes);
    const eventMB = Number(values && values.attachmentEventLimitMB);
    const fileMB = Number(values && values.attachmentFileLimitMB);
    const fileLimitOn = !values || values.attachmentFileLimitEnabled !== false;
    const eventUnlimited = isUnlimitedEventLimit(fromList, values);
    const eventBytes = eventUnlimited ? 0 : listEvent > 0 ? listEvent : eventMB > 0 ? eventMB * BYTES_PER_MB : 0;
    const fileBytes = listFile > 0 ? listFile : fileLimitOn && fileMB > 0 ? fileMB * BYTES_PER_MB : 0;
    const merged = {};
    if (eventUnlimited) merged.eventUnlimited = true;
    else if (eventBytes > 0) merged.maxEventBytes = eventBytes;
    if (fileBytes > 0) merged.maxFileBytes = fileBytes;
    // 关掉单文件上限：任何单个文件都不可能超过每条上限，按它显示才不是 0。
    if (fileBytes <= 0 && !fileLimitOn && eventBytes > 0) merged.maxFileBytes = eventBytes;
    return Object.keys(merged).length ? merged : null;
  }

  /** 日程总量上限（字节）：null = 该维度不限；undefined = 取不到服务端值（界面显示「—」）。 */
  function attachTotalLimitBytes() {
    if (attachLimits && attachLimits.eventUnlimited) return null;
    const n = Number(attachLimits && attachLimits.maxEventBytes);
    return n > 0 ? n : undefined;
  }

  /** 单文件上限（字节）：0 = 没有可显示的上限；undefined = 取不到服务端值。 */
  function attachFileLimitBytes() {
    const total = attachTotalLimitBytes();
    const n = Number(attachLimits && attachLimits.maxFileBytes);
    if (n > 0) return total === null || total === undefined ? n : Math.min(n, total);
    if (total === null) return 0;
    if (total === undefined) return undefined;
    // 关掉「单文件上限」时按每条上限理解：任何单个文件都不可能超过总量。
    return total;
  }

  function formatAttachmentBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  // 覆盖实例不带 calendarId（跟随系列），所以这里回落到主事件的日历。
  function attachmentCalendarId(event) {
    if (!event) return '';
    if (event.calendarId) return event.calendarId;
    if (event.seriesId) {
      const master = store.getEvent(event.seriesId);
      if (master && master.calendarId) return master.calendarId;
    }
    return calendarId || '';
  }

  function isSeriesRecord(event) {
    return Boolean(
      event && !String(event.id || '').includes('::') && (event.recurrence || event.lunarRule),
    );
  }

  // 三态键：单次 `<uid>`；系列某一次 `<uid>::<recurrenceId>`；系列主记录返回空串。
  function attachmentKeyOf(event) {
    if (!event || !event.id) return '';
    const id = String(event.id);
    if (id.includes('::')) return id;
    // 0.9.2：任务也挂附件，重复任务同样用 uid（完成时推进到期日，附件不搬）。
    if (event.isTask) return id;
    if (event.recurrence || event.lunarRule) return '';
    return id;
  }

  function attachmentFileName(item) {
    return item && typeof item.name === 'string' && item.name ? item.name : 'file';
  }

  function isImageMime(mime) {
    return typeof mime === 'string' && /^image\//.test(mime);
  }

  function attachmentCountText() {
    const used = formatAttachmentBytes(attachTotalBytes);
    const total = attachTotalLimitBytes();
    if (total === null) {
      return t('editor.attachmentQuotaUnlimited', { used });
    }
    // 0.9.34 R63：取不到服务端限额时不显示假数字，用「—」占位。
    if (total === undefined) {
      return t('editor.attachmentQuotaUnknown', { used });
    }
    return t('editor.attachmentQuota', {
      used,
      total: formatAttachmentBytes(total),
    });
  }

  // 0.9.15 任务 C（规格 1 §3–§5）：B 态递归同屏——来源行、子目录分组、多图网格。
  const ATTACH_GRID_MIN = 10;
  const ATTACH_GRID_FIRST = 12;
  const attachGroupCollator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

  function parentRelOf(item) {
    if (item && typeof item.parentRel === 'string') return item.parentRel;
    const rel = item && typeof item.rel === 'string' ? item.rel : '';
    const cut = rel.lastIndexOf('/');
    return cut > 0 ? rel.slice(0, cut) : '';
  }

  function attachmentGroups(files) {
    const byParent = new Map();
    for (const item of files) {
      const parent = parentRelOf(item);
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(item);
    }
    const parents = Array.from(byParent.keys()).sort((a, b) => {
      if (a === b) return 0;
      if (a === '') return -1;
      if (b === '') return 1;
      return attachGroupCollator.compare(a, b);
    });
    return parents.map((parent) => ({ parent, items: byParent.get(parent) }));
  }

  function attachmentGroupLabel(parent) {
    return parent ? `${parent}/` : t('editor.attachmentRoot');
  }

  /** 遍历序 = 分组顺序 → 组内图片在前、非图片在后；预览层序号与翻页都按这个序。 */
  function attachmentOrderedFiles(groups) {
    const out = [];
    for (const group of groups) {
      out.push(...group.items.filter((item) => isImageMime(item.mime)));
      out.push(...group.items.filter((item) => !isImageMime(item.mime)));
    }
    return out;
  }

  function openViewerAt(files, item) {
    const index = files.indexOf(item);
    // 0.9.15 任务 C（规格 1 §6.3）：B 态（绑定文件夹只读）由调用方标记；API 条目也带 storage。
    openAttachmentViewer({
      items: files,
      index: index < 0 ? 0 : index,
      readOnly: attachStorage === 'linked',
    });
  }

  function attachmentThumb(item, files) {
    const name = attachmentFileName(item);
    return el('button', {
      class: 'attach__thumb',
      type: 'button',
      'data-id': item.id,
      title: item.rel || name,
      'aria-label': name,
      on: { click: () => openViewerAt(files, item) },
    }, [el('img', { src: attachmentUrl(item.id), alt: name, loading: 'lazy' })]);
  }

  function attachmentFileRow(item, linkedRead, files) {
    return el('li', { class: 'attach__item' }, [
      el('span', { class: 'attach__icon', html: icon('download') }),
      el('button', {
        class: 'btn btn--ghost attach__name attach__open',
        type: 'button',
        text: attachmentFileName(item),
        title: item.rel || attachmentFileName(item),
        on: { click: () => openViewerAt(files, item) },
      }),
      el('span', { class: 'attach__size', text: formatAttachmentBytes(item.bytes) }),
      linkedRead
        ? el('span', { class: 'attach__size' })
        : el('button', {
            class: 'btn btn--ghost attach__remove',
            type: 'button',
            'aria-label': t('editor.attachmentDelete'),
            html: icon('trash'),
            on: { click: () => removeAttachmentItem(item) },
          }),
    ]);
  }

  /** 当前记录里是否有应用内附件（A 态条目；B 态的只读链接不算）。 */
  function attachHasAppFiles() {
    if (attachStorage === 'linked') return false;
    return (attachItems || []).some((item) => item && item.type !== 'dir' && item.id);
  }

  function showAttachSegHint(text) {
    fields.attachSegHint.textContent = text || '';
    fields.attachSegHint.hidden = !text;
  }

  /**
   * 0.9.16 B7（用户；规格 §4）：附件来源的互斥切换。
   * 被拦时只提示，不切、不删、不弹确认；焦点送到能解决问题的地方。
   */
  function switchAttachMode(next) {
    if (next === attachMode) return;
    if (next === 'folder' && attachHasAppFiles()) {
      showAttachSegHint(t('editor.attachSegBlockRemove'));
      // 修订版规格 §5：焦点送到「附件列表首个移除按钮」；没有条目时退回列表本体。
      const firstRemove = fields.attachmentList.querySelector('.attach__remove');
      if (firstRemove && typeof firstRemove.focus === 'function') firstRemove.focus();
      else if (typeof fields.attachmentList.focus === 'function') fields.attachmentList.focus();
      return;
    }
    if (next === 'files' && boundFolder) {
      showAttachSegHint(t('editor.attachSegBlockUnbind'));
      fields.folderClear.focus();
      return;
    }
    attachMode = next;
    showAttachSegHint('');
    renderAttachmentRow();
  }

  function renderAttachmentRow() {
    const series = !current || !current.isTask ? isSeriesRecord(current) : false;
    fields.attachmentRow.style.display = series ? 'none' : '';
    fields.attachmentSeriesHint.style.display = series ? '' : 'none';
    // 0.9.16 B7：两段选中态与内容区显隐。切换不改数据，只切显示。
    fields.attachSegFiles.setAttribute('aria-checked', attachMode === 'files' ? 'true' : 'false');
    fields.attachSegFolder.setAttribute('aria-checked', attachMode === 'folder' ? 'true' : 'false');
    fields.attachFilesPane.hidden = attachMode !== 'files';
    fields.attachFolderPane.hidden = attachMode !== 'folder';
    if (attachMode === 'files') {
      // 从 B 态切回来时恢复上传入口（B 态曾把它们藏起来）。
      // 2026-12-06：共享日历的参与者一律不给上传入口，只看已有附件。
      fields.attachActions.hidden = attachViewOnly();
    }
    clear(fields.attachmentList);
    fields.attachmentFrom.hidden = true;
    fields.attachmentFrom.textContent = '';
    fields.attachmentFrom.removeAttribute('title');
    fields.attachmentQuota.textContent = attachmentCountText();
    if (series) return;
    // B 态但还没选目录：只给选择器与提示，来源行/网格/只读说明都先不显示。
    if (attachMode === 'folder' && !boundFolder) {
      fields.attachmentHint.textContent = '';
      fields.attachmentQuota.hidden = true;
      fields.attachmentStorage.textContent = '';
      renderFolderRow();
      return;
    }
    // 新事件还没有 id，保存后才能挂（0.9.18 N2：NAS 复制同样需要已存在的日程）。
    const key = attachmentKeyOf(current);
    fields.attachmentAdd.disabled = attachBusy || !key;
    fields.attachmentInput.disabled = attachBusy || !key;
    fields.attachNas.disabled = attachBusy || !key;
    if (!key) {
      fields.attachmentHint.textContent = t('editor.attachmentSaveFirst');
      return;
    }
    // 0.9.2：任务没有到期日就无法决定 NAS 目录，先让用户设到期日。
    if (current && current.isTask && !Number.isFinite(current.due)) {
      fields.attachmentAdd.disabled = true;
      fields.attachmentInput.disabled = true;
      fields.attachNas.disabled = true;
      fields.attachmentHint.textContent = t('editor.attachmentDueFirst');
      return;
    }
    if (attachBusy) {
      // 0.9.18 N2：复制没有字节进度，只报数量；上传仍走百分比进度条。
      fields.attachmentHint.textContent = attachCopyCount
        ? t('editor.attachmentCopying', { n: attachCopyCount })
        : t('editor.attachmentUploading');
      fields.attachmentProgress.style.display = attachCopyCount ? 'none' : '';
      return;
    }
    fields.attachmentProgress.style.display = 'none';
    // 2026-12-06：共享日历的附件只读展示（无删除按钮）。
    const linkedRead = attachStorage === 'linked' || attachViewOnly();
    const files = attachItems.filter((item) => item && item.type !== 'dir' && item.id);
    // 0.9.15 任务 C（规格 1 §7）：三态文案按存储形态分开——B 态空目录与截断各有话说。
    let hintText = '';
    if (linkedRead) {
      if ((Number(attachTotal) || 0) === 0) hintText = t('editor.attachmentFolderEmpty');
      else if (attachTruncated) hintText = t('editor.attachmentTooMany', { n: files.length });
    } else if (!files.length) {
      const fileLimit = attachFileLimitBytes();
      // 0.9.34 R63：单文件上限未知时只说不限数字的通用句，不编大小。
      if (fileLimit === undefined) hintText = t('editor.attachmentEmptyUnknown');
      else if (fileLimit > 0) hintText = t('editor.attachmentEmpty', { size: formatAttachmentBytes(fileLimit) });
      else hintText = t('editor.attachmentEmptyNoLimit');
    }
    fields.attachmentHint.textContent = hintText;
    if (attachStorage === 'linked') {
      // 0.9.20 D2：绑定态只留文件夹行里的 `editor.folderReadOnly` 合并句，这条同屏重复已删。
      fields.attachmentStorage.hidden = true;
      fields.attachmentStorage.textContent = '';
    } else if (attachStorage === 'library') {
      fields.attachmentStorage.hidden = false;
      // 0.9.20 A1：旧提示误称备份不含库附件（实际已含），只留存放与清理提示。
      fields.attachmentStorage.textContent = t('editor.attachmentNasManaged');
    } else {
      fields.attachmentStorage.hidden = false;
      fields.attachmentStorage.textContent = t('editor.attachmentLibraryManaged');
    }
    fields.attachmentQuota.hidden = attachStorage === 'linked';
    if (linkedRead) {
      fields.attachActions.hidden = true;
      // 来源行：末段 + 递归总数，title 挂完整绑定路径。
      const count = Number.isFinite(Number(attachTotal)) ? Number(attachTotal) : files.length;
      const last = String(attachFolder || '').split(/[\\/]/).filter(Boolean).pop() || '';
      fields.attachmentFrom.textContent = t('editor.attachmentFromFolder', { folder: last, count });
      if (attachFolder) fields.attachmentFrom.setAttribute('title', attachFolder);
      fields.attachmentFrom.hidden = false;
      const groups = attachmentGroups(files);
      const ordered = attachmentOrderedFiles(groups);
      const imageTotal = files.filter((item) => isImageMime(item.mime)).length;
      const useGrid = imageTotal >= ATTACH_GRID_MIN;
      let budget = attachShowAll ? Number.POSITIVE_INFINITY : ATTACH_GRID_FIRST;
      for (const group of groups) {
        const images = group.items.filter((item) => isImageMime(item.mime));
        const others = group.items.filter((item) => !isImageMime(item.mime));
        // 网格首屏预算跨组共用；预算用完、该组只剩被折叠的图片时不渲染空标题。
        const shown = useGrid
          ? (Number.isFinite(budget) ? images.slice(0, Math.max(budget, 0)) : images)
          : images;
        if (!shown.length && !others.length) continue;
        fields.attachmentList.append(el('li', { class: 'attach__group-row' }, [
          el('p', {
            class: 'attach__group',
            text: attachmentGroupLabel(group.parent),
            title: group.parent || t('editor.attachmentRoot'),
          }),
        ]));
        if (useGrid && shown.length) {
          budget -= shown.length;
          fields.attachmentList.append(el('li', { class: 'attach__grid-row' }, [
            el('div', { class: 'attach__grid' }, shown.map((item) => attachmentThumb(item, ordered))),
          ]));
        } else if (!useGrid) {
          for (const item of images) fields.attachmentList.append(attachmentFileRow(item, linkedRead, ordered));
        }
        for (const item of others) fields.attachmentList.append(attachmentFileRow(item, linkedRead, ordered));
      }
      if (useGrid && !attachShowAll && imageTotal > ATTACH_GRID_FIRST) {
        fields.attachmentList.append(el('li', { class: 'attach__grid-row' }, [
          el('button', {
            class: 'btn btn--ghost attach__grid-more',
            type: 'button',
            text: t('editor.attachmentShowAll', { n: imageTotal }),
            on: { click: () => { attachShowAll = true; renderAttachmentRow(); } },
          }),
        ]));
      }
      return;
    }
    // A 态：列表行，带删除按钮（0.9.0 口径不变）。
    for (const item of files) fields.attachmentList.append(attachmentFileRow(item, linkedRead, files));
  }

  async function loadAttachments() {
    const key = attachmentKeyOf(current);
    const cal = attachmentCalendarId(current);
    const seq = ++attachRequestSeq;
    // 0.9.29 R41：实例设置值留一份给失败分支——列表失败时额度仍按设置显示，
    // 不再退回与设置页不一致的默认值。
    let instanceValues = null;
    try {
      // 0.9.9（P5-1）：列表与实例设置并行取；列表在 NAS 附件库分支已带 limits。
      const settingsReq =
        typeof getInstanceAttachmentSettings === 'function'
          ? getInstanceAttachmentSettings().then(
            (value) => {
              instanceValues = value && value.values ? value.values : null;
              return value;
            },
            () => null,
          )
          : Promise.resolve(null);
      // 0.9.29 R41：新建日程还没有 id，取不到列表，但额度仍要读实例限额——
      // 原先把 `attachLimits` 直接置空，额度行退回默认值，用户看到 100.0 MB。
      if (!key || !cal) {
        const settings = await settingsReq;
        if (seq !== attachRequestSeq) return;
        attachItems = [];
        attachTotalBytes = 0;
        attachLimits = mergeAttachLimits(null, settings && settings.values);
        renderAttachmentRow();
        return;
      }
      const [res, settings] = await Promise.all([
        attachRel ? listAttachments(cal, key, attachRel) : listAttachments(cal, key),
        settingsReq,
      ]);
      if (seq !== attachRequestSeq) return; // 弹窗已切到别的实例：丢掉过期结果
      const linkedFirst = res && (res.storage === 'linked' || res.storage === 'folder');
      // 0.9.15 任务 C（规格 1 §5）：B 态不再逐层进入，补一次 recursive=1 把全树取回来。
      const full = linkedFirst && !attachRecursiveDone
        ? await listAttachments(cal, key, '', { recursive: true }).catch(() => res)
        : res;
      if (seq !== attachRequestSeq) return;
      attachRecursiveDone = Boolean(linkedFirst);
      const src = full || res;
      attachItems = Array.isArray(src && src.items) ? src.items : [];
      attachParentRel = src && src.parentRel != null ? src.parentRel : null;
      attachFolder = src && typeof src.folder === 'string' ? src.folder : '';
      attachTotal = Number(src && src.total) || 0;
      attachTruncated = Boolean(src && src.truncated);
      attachStorage = src && (src.storage === 'linked' || src.storage === 'folder') ? 'linked' : src && src.storage === 'library' ? 'library' : 'app';
      attachLimits = mergeAttachLimits(res && res.limits, settings && settings.values);
      attachTotalBytes =
        Number(res && res.totalBytes) ||
        attachItems.reduce((sum, it) => sum + (Number(it.bytes) || 0), 0);
    } catch (err) {
      if (seq !== attachRequestSeq) return;
      attachItems = [];
      attachTotalBytes = 0;
      attachLimits = mergeAttachLimits(null, instanceValues);
      fields.attachmentHint.textContent = err && err.message ? err.message : '';
    }
    renderAttachmentRow();
  }

  // 某一次还没有覆盖实例时先建一条空覆盖：服务端按实例键挂附件（用户 2026-11-19）。
  async function ensureOccurrenceOverride(event) {
    if (!event || !event.seriesId || event.recurrenceId == null) return;
    const master = store.getEvent(event.seriesId);
    const overrides = (master && master.overrides) || {};
    if (overrides[event.recurrenceId]) return;
    if (typeof store.updateOccurrence !== 'function') return;
    try {
      await store.updateOccurrence(event.seriesId, event.recurrenceId, {});
    } catch {
      // 建覆盖失败不挡上传：服务端仍按实例键收，只是这次没有覆盖记录。
    }
  }

  /** 0.9.2 §8.5.2：刷新进度条与字节数；取消按钮只在忙碌时出现。 */
  function updateAttachmentProgress(file, index, count, loaded, total) {
    if (!fields.attachmentProgress) return;
    const safeTotal = Number(total) || Number(file && file.size) || 0;
    const percent = safeTotal ? Math.min(100, Math.round((Number(loaded) / safeTotal) * 100)) : 0;
    fields.attachmentProgress.style.display = '';
    fields.attachmentBarFill.style.width = `${percent}%`;
    fields.attachmentProgressText.textContent = `${t('editor.attachmentProgress', {
      index: index + 1,
      count,
      percent,
      loaded: formatAttachmentBytes(Number(loaded) || 0),
      total: formatAttachmentBytes(safeTotal),
    })}`;
    fields.attachmentCancel.disabled = !attachUpload;
  }

  /**
   * 0.9.18 N2（口径 §2 N2）：打开 NAS 多选层；确认后由服务端按路径复制成普通附件。
   * 复制不移动源文件、不做引用模型；复制出来的附件与设备上传的附件同构。
   */
  function pickNasFiles() {
    if (attachBusy) return;
    const key = attachmentKeyOf(current);
    const cal = attachmentCalendarId(current);
    if (!key || !cal) return;
    openFolderBrowser({
      mode: 'files',
      title: t('folderBrowser.filesTitle'),
      onPickFiles: (paths) => {
        void copyNasFiles(key, cal, paths);
      },
    });
  }

  async function copyNasFiles(key, cal, paths) {
    const list = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p);
    if (!list.length || attachBusy) return;
    attachBusy = true;
    attachCopyCount = list.length;
    renderAttachmentRow();
    try {
      await ensureOccurrenceOverride(current);
      await copyAttachmentsFromFolder(cal, key, list);
      await loadAttachments();
      toast(t('toast.attachmentAdded'));
      // 0.9.6 §一·2：复制也占配额，同样看一次用量（只提示，不拦）。
      await warnIfQuotaAlmostFull();
    } catch (err) {
      toast(err && err.message ? err.message : t('error.network'), { variant: 'danger' });
    } finally {
      attachBusy = false;
      attachCopyCount = 0;
      renderAttachmentRow();
    }
  }

  async function handleAttachmentUpload() {
    if (attachBusy) return;
    // 2026-12-06（用户）：共享日历的附件只能查看。
    if (attachViewOnly()) {
      fields.attachmentHint.textContent = t('editor.attachmentSharedViewOnly');
      return;
    }
    const files = Array.from(fields.attachmentInput.files || []);
    if (!files.length) return;
    const key = attachmentKeyOf(current);
    const cal = attachmentCalendarId(current);
    if (!key || !cal) return;
    attachBusy = true;
    attachUpload = { controller: new AbortController(), cancelled: false };
    renderAttachmentRow();
    let uploaded = 0;
    let cancelled = false;
    try {
      await ensureOccurrenceOverride(current);
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        updateAttachmentProgress(file, i, files.length, 0, Number(file.size) || 0);
        try {
          await uploadAttachment(cal, key, file, {
            signal: attachUpload.controller.signal,
            onProgress: ({ loaded, total }) => updateAttachmentProgress(file, i, files.length, loaded, total),
          });
          uploaded += 1;
        } catch (err) {
          if (err && (err.name === 'AbortError' || err.code === 'upload_cancelled')) {
            cancelled = true;
            break;
          }
          toast(err && err.message ? err.message : t('error.network'), { variant: 'danger' });
        }
      }
      await loadAttachments();
      if (cancelled) toast(t('editor.attachmentCancelled'), { variant: 'danger' });
      else if (uploaded) {
        toast(t('toast.attachmentAdded'));
        // 0.9.6 §一·2：传完看一次用量，到 90% 就提示（只提示，不拦）。
        await warnIfQuotaAlmostFull();
      }
    } finally {
      attachBusy = false;
      attachUpload = null;
      fields.attachmentInput.value = '';
      renderAttachmentRow();
    }
  }

  /** 0.9.6 §一·2：用量到软配额的 90% 时提示一次；关着配额或读不到就不出声。 */
  async function warnIfQuotaAlmostFull() {
    try {
      const result = await getAttachmentUsage();
      const quota = result && result.usage ? result.usage.quota : null;
      if (quota && quota.enabled && quota.warn && quota.warning) toast(quota.warning, { variant: 'danger' });
    } catch {
      // 用量读不到不影响上传结果
    }
  }

  async function removeAttachmentItem(item) {
    if (!item || !item.id) return;
    const name = attachmentFileName(item);
    // 二次确认与回收站同一口径（用户 2026-11-19 第 2 条）。动态取：
    // proposals-panel 是 AI 设置页的分块，静态 import 会把整块并进主包。
    const { confirmAction } = await import('./proposals-panel.js');
    confirmAction({
      title: t('editor.attachmentDelete'),
      text: name,
      confirmLabel: t('common.delete'),
      cancelLabel: t('settings.ai.cancel'),
      danger: true,
      onConfirm: () => {
        void (async () => {
          try {
            await deleteAttachment(item.id);
            toast(t('toast.attachmentRemoved'));
            await loadAttachments();
          } catch (err) {
            toast(err && err.message ? err.message : t('error.network'), { variant: 'danger' });
          }
        })();
      },
    });
  }

  function openWith(event, defaults) {
    attachRel = '';
    attachParentRel = null;
    attachFolder = '';
    attachTotal = 0;
    attachTruncated = false;
    attachRecursiveDone = false;
    attachShowAll = false;
    // A computed, read-only item (a public holiday) has no editor: whatever
    // path asked to edit it gets its details card instead.
    if (event && event.readOnly) return openView(event);
    // Offline is read-only: don't open the editor at all — a single friendly
    // toast beats letting the user type an edit that can't be saved. This one
    // chokepoint covers every open path (new, edit, context menu, search, `n`).
    if (isBlocked()) {
      toast(t('editor.error.offlineWrite'));
      // The editor never opens, so run the caller's cleanup now (otherwise a
      // create preview handed in via defaults.onClose would linger).
      if (defaults && defaults.onClose) defaults.onClose();
      return;
    }
    // 1.0.0 P1：只读共享日历不能新建/编辑——所有打开路径都走这里，
    // 一次拦住（store.saveEvent / deleteEvent 另有兜底）。
    const guardCalendarId = (event && event.calendarId) || initialCalendarId(event, defaults);
    if (multiCalendar() && guardCalendarId && typeof store.isCalendarWritable === 'function'
      && !store.isCalendarWritable(guardCalendarId)) {
      toast(t('share.readOnlyToast'));
      if (defaults && defaults.onClose) defaults.onClose();
      return;
    }
    // 1.0.19 G2/B5：共享日历成员（读写与只读）不能新建日程，入口直接拦住。
    const guardCal = typeof store.getCalendar === 'function' ? store.getCalendar(guardCalendarId) : null;
    if (!event && guardCal && guardCal.shared === true) {
      toast(t('share.error.createForbidden'));
      if (defaults && defaults.onClose) defaults.onClose();
      return;
    }
    // 上一次打开留下的保存态/冲突面板不能带进新窗口。
    setSaving(false);
    hideConflict();
    close();
    hostOverride = null;
    // 每次打开都重新拉本机账号：同一页面里换账号登录后，用户名册不能沿用旧的。
    sharedUsersCache = [];
    current = event;
    onCloseCb = (defaults && defaults.onClose) || null;
    if (event && event.isTask) mode = 'task';
    else if (event && event.ooo) mode = 'ooo';
    else if (defaults && defaults.mode === 'task') mode = 'task';
    else if (defaults && defaults.ooo) mode = 'ooo';
    else mode = 'event';
    preOooState = null; // the modal instance is reused across opens; don't carry state over
    // 0.2.0（B2）：起始日历在 buildForm 之前确定，触发器首次渲染即是正确项。
    calendarId = initialCalendarId(event, defaults);
    // 0.3.9：系列编辑的起点必须是 master 的日历。出现对象（recurrence.js 的
    // buildOccurrence）不带 calendarId，只沿用 initialCalendarId 会退回默认
    // 日历——用户不动下拉也会把整个系列搬走。
    seriesCalendarId = '';
    if (event && event.seriesId) {
      const openedMaster = store.getEvent(event.seriesId);
      if (openedMaster && openedMaster.calendarId) calendarId = openedMaster.calendarId;
      // 记下打开时的日历：「是否真的换了日历」靠它判断（提示行、范围限制）。
      seriesCalendarId = calendarId;
    }
    // 0.2.8：只有从事件模式打开时才有「上次事件日历」可回；任务模式打开时留空，
    // 之后切回事件会退回设置的默认日历。
    lastEventCalendarId = mode === 'task' ? '' : calendarId;
    // 0.2.2（⑨）：新建事件/任务的默认颜色 = 所属日历色；事件级/任务级手动色
    // （colorOverride，来自已有数据或用户本次点选）优先。
    const owningCalendar = (typeof store.getCalendar === 'function' && calendarId)
      ? store.getCalendar(calendarId)
      : null;
    color =
      (event && event.color) ||
      (defaults && defaults.color) ||
      (mode === 'ooo' ? OOO_COLOR : (owningCalendar && owningCalendar.color) || DEFAULT_COLOR);
    colorPicked = Boolean(event && event.colorOverride);
    // Resolve the recurrence rule: from the series master for an occurrence, or
    // directly off a plain/recurring event; none for a brand-new event.
    if (event && event.seriesId) {
      const master = store.getEvent(event.seriesId);
      recurrence = master && master.recurrence ? { ...master.recurrence } : null;
    } else {
      recurrence = event && event.recurrence ? { ...event.recurrence } : null;
    }
    // 0.2.12（C11-3）：农历标记与「按农历每年重复」从记录上回读；农历月日缺失
    // 时按开始日期反推（老数据只有 lunar:true 时也能显示对）。
    // 注意「每年（农历）」不写 RRULE，所以 recurrence 这里仍是 null，由
    // lunarYearly 单独表示，保存时再决定写哪一边。
    // 0.8.35：每月（农历）与「自定义」的间隔/结束日期同样从记录回读。
    lunar = Boolean(event && event.lunar);
    lunarYearly = Boolean(event && event.lunarRule === 'YEARLY-LUNAR');
    lunarMonthly = Boolean(event && event.lunarRule === 'MONTHLY-LUNAR');
    lunarInterval = (event && event.lunarInterval) || 1;
    lunarUntil = (event && event.lunarUntil) || null;
    lunarYear = (event && event.lunarYear) || 0;
    lunarMonth = (event && event.lunarMonth) || 0;
    lunarDay = (event && event.lunarDay) || 0;
    lunarLeap = Boolean(event && event.lunarLeap);
    lastFocused = document.activeElement;

    const form = buildForm();
    setSaving(false);
    showNotice('');
    hideConflict();
    scrim = el('div', { class: 'modal-scrim modal-scrim--anchored' }, [form]);
    closeOnBackdrop(scrim, close);
    document.body.append(scrim);
    document.addEventListener('keydown', onKeydown, true);
    window.addEventListener('resize', onViewportResize);
    // 0.5.13：键盘开合时只重算弹窗锚点与内部滚动，不碰背后的日历。
    scrim.addEventListener('focusin', onScrimFocusIn);
    stopKeyboardWatch = onKeyboardChange(onKeyboardViewportChange);
    // 0.9.0：附件行按当前这一实例加载；新事件/整系列时行内直接提示。
    void loadAttachments();

    reminders = event && Array.isArray(event.reminders) ? [...event.reminders] : [];
    guests = event && Array.isArray(event.guests) ? event.guests.map((g) => ({ ...g })) : [];
    openedGuestsJson = JSON.stringify(guests);
    prefilledGuestsJson = null;
    // 1.0.17（用户 2026-12-19）：已有事件自带参与者时，它本身就是共享日程
    // （包括「我的日历里的共享日程」），本次编辑显示参与者字段。
    sharedEventEditing = Boolean(
      event && !event.isTask && !event.ooo && Array.isArray(event.guests) && event.guests.length > 0,
    );
    meeting = event && event.meeting && event.meeting.url ? { ...event.meeting } : null;
    openedMeetingJson = JSON.stringify(meeting ?? null);
    selfRemoved = false;
    // 1.0.0 P1：共享日历里新建事件时把共享成员预填进参与者（用户 2026-12-06）。
    void prefillSharedMembers();
    // 用户 2026-12-06：参与者输入 `@` 要有账号候选，先把这个列表取回来。
    void ensureShareUsers();

    // The Event / Out of office / Task switch is offered only while creating —
    // you can't convert an existing item between the event and task stores.
    fields.modeToggle.style.display = event ? 'none' : '';
    // 0.9.1：绑定文件夹跟随记录本身；新建默认空。
    boundFolder = event && typeof event.folder === 'string' ? event.folder : '';
    // 0.9.16 B7（规格 §2.3）：有绑定就落在 B 态，否则 A 态。
    attachMode = boundFolder ? 'folder' : 'files';
    showAttachSegHint('');
    renderFolderRow();
    // 0.9.19 O6（口径 §O6）：上面 `loadAttachments()` 在新事件时先同步渲染了附件行，
    // 用的是上一次残留的 attachMode；这里按本条记录重置后再渲染一次，保证新建
    // 事件/任务默认落在「添加文件」，编辑绑定文件夹的记录仍停在「绑定文件夹」。
    renderAttachmentRow();

    // Populate.
    if (event && event.isTask) {
      fields.titleHeading.textContent = t('editor.editTask');
      // 0.7.1 K.3：标题框只显示名称（剥掉标签 emoji，保存时服务端补回）。
      fields.title.value = titleWithoutTagEmoji(tagForRecord(event), event.title || '');
      fields.description.value = event.notes || '';
      fields.allDay.checked = Boolean(event.allDay);
      fields.doneToggle.checked = Boolean(event.done);
      writeStart(new Date(event.due));
      lastDuration = 60 * 60_000;
      fields.deleteBtn.style.display = '';
    } else if (event) {
      fields.titleHeading.textContent = mode === 'ooo' ? t('editor.editOoo') : t('editor.editEvent');
      fields.title.value = mode === 'ooo' ? (event.title || '') : titleWithoutTagEmoji(tagForRecord(event), event.title || '');
      fields.description.value = event.description || '';
      fields.location.value = event.location || '';
      fields.allDay.checked = event.allDay;
      writeStart(new Date(event.start));
      writeEnd(new Date(event.end));
      // An all-day event spans ≈24h — not a sensible *timed* duration to carry if
      // the user unchecks "All day", so remember the 1-hour default instead.
      lastDuration = event.allDay ? 60 * 60_000 : Math.max(event.end - event.start, 5 * 60_000);
      fields.deleteBtn.style.display = '';
    } else if (mode === 'task') {
      fields.titleHeading.textContent = t('editor.newTask');
      const allDay = Boolean(defaults && defaults.allDay);
      const base =
        defaults && defaults.due != null
          ? new Date(defaults.due)
          : roundToNearestMinutes(new Date(), 30);
      fields.allDay.checked = allDay;
      fields.doneToggle.checked = false;
      writeStart(allDay ? startOfDay(base) : base);
      // Tasks have no end row, but seed the hidden end inputs anyway: the mode
      // toggle can switch this window to Event / Out of office, whose save
      // validates the end — left blank it would reject with an error the user
      // can't see the reason for.
      writeEnd(allDay ? startOfDay(base) : addMinutes(base, 60));
      lastDuration = 60 * 60_000;
      fields.deleteBtn.style.display = 'none';
    } else if (mode === 'ooo') {
      fields.titleHeading.textContent = t('editor.newOoo');
      const start = defaults && defaults.start ? new Date(defaults.start) : startOfDay(new Date());
      // Out of office defaults to an all-day block unless a time was supplied.
      const allDay = defaults && defaults.allDay != null ? Boolean(defaults.allDay) : true;
      fields.allDay.checked = allDay;
      fields.title.value = t('editor.ooo.defaultTitle');
      writeStart(start);
      writeEnd(allDay ? start : addMinutes(start, 60));
      lastDuration = 60 * 60_000;
      fields.deleteBtn.style.display = 'none';
    } else {
      fields.titleHeading.textContent = t('editor.newEvent');
      const now = new Date();
      const start =
        defaults && defaults.start ? new Date(defaults.start) : roundToNearestMinutes(now, 30);
      const allDay = Boolean(defaults && defaults.allDay);
      fields.allDay.checked = allDay;
      // A drag-to-create gesture passes an explicit end so the modal opens with
      // the dragged span; otherwise fall back to the usual 1-hour default.
      const hasEnd = defaults && defaults.end != null && Number(defaults.end) > start.getTime();
      const end = hasEnd ? new Date(defaults.end) : allDay ? start : addMinutes(start, 60);
      writeStart(start);
      writeEnd(end);
      lastDuration = hasEnd ? end.getTime() - start.getTime() : 60 * 60_000;
      fields.deleteBtn.style.display = 'none';
    }

    // 0.7.0：标签按钮按当前记录回填；新建、以及「离开办公室」这种没有标签的
    // 形态都显示「+」。
    formApi?.applyTagFor(mode === 'ooo' ? null : event);

    // Seed the all-day span from the now-populated date inputs, so moving the
    // start of a multi-day all-day event preserves its length (the timed
    // `lastDuration` set per-branch above intentionally stays a 1-hour default
    // for all-day events, which is only for the "uncheck All day" path).
    lastDayCount = fields.allDay.checked ? allDaySpanDays() : 1;

    syncSwatches();
    setGuestInputOpen(false);
    renderGuests();
    renderMeeting();
    refreshRepeatOptions();
    // Snapshot the rule as displayed (refreshRepeatOptions may have rebuilt a
    // preset-shaped rule), so save can tell whether the user changed Repeat.
    // Normalized, so shape differences (store's 6-key canonical form vs the
    // custom dialog's sparse rebuild) never read as a change.
    openedRuleJson = JSON.stringify(normalizeRecurrence(recurrence, readStart().getTime()) ?? null);
    openedLunarRule = lunarRuleOf();
    // 0.2.19（D3）：打开时日期字段的显示语种 = 这条事件的农历标记（新建为公历）；
    // 之后仍可由字段右侧的「公历/农历」按钮单独切换。
    dateFieldLunar = lunar;
    applyMode();
    syncLunarRow();
    syncDatePickers();
    showError('');
    anchorTop();

    // 打开后把焦点放到标题；但如果用户已经点到别处（例如参与者输入框）就别抢，
    // 抢焦点会把正在输入的「@」blur 掉、候选框一起消失（用户 m01915）。
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && active !== document.body && scrim && scrim.contains(active) && active !== fields.title) {
        return;
      }
      fields.title.focus();
    });
  }

  /** Freeze the modal's top edge at its opened (centered) position, so that a
   *  later height change — switching Event / Out of office / Task — grows or
   *  shrinks from the bottom instead of re-centering and making the whole dialog
   *  jump. The scrim is top-aligned (.modal-scrim--anchored); we set the margin
   *  that reproduces the centered position once, then leave it fixed across mode
   *  switches. `--modal-anchor-top` also caps max-height so a taller variant
   *  scrolls its body rather than pushing the footer off-screen. */
  let anchoredAvail = 0;

  function anchorTop() {
    if (!scrim) return;
    const form = scrim.firstElementChild;
    if (!form) return;
    // The measurement below un-caps the height for a moment, which lets a
    // scrolled body snap back to the top under the user. Put it back.
    const body = form.querySelector('.modal__body');
    const scrolled = body ? body.scrollTop : 0;
    // Reset first so max-height is a full 100% while we measure natural height.
    form.style.setProperty('--modal-anchor-top', '0px');
    const cs = getComputedStyle(scrim);
    const avail =
      scrim.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
    const top = Math.max(0, Math.round((avail - form.offsetHeight) / 2));
    form.style.setProperty('--modal-anchor-top', top + 'px');
    anchoredAvail = avail;
    if (body && scrolled && body.scrollTop !== scrolled) body.scrollTop = scrolled;
  }

  /** 0.9.31 R64：详情卡顶边只在挂载时定一次。视口轻微变化（手机工具栏伸缩、
   *  可视视口抖动）不再重新居中——那会在卡片已经长高后把顶边往上/下挪，
   *  就是用户看到的「打开后上边缘跳」。只有两种情况动它：
   *  ① 视口明显变矮（键盘、旋转、窗口被压矮，超过 `SHRINK_RECENTER`）：重新居中，
   *     否则弹窗会被挤成只剩标题行（0.5.13 的老 bug）；
   *  ② 当前顶边让卡片连 `MIN_VISIBLE_CARD` 都放不下：把顶边收到刚好放得下。 */
  const MIN_VISIBLE_CARD = 160;
  const SHRINK_RECENTER = 120;
  function keepAnchorOnViewportChange() {
    if (!scrim) return;
    const form = scrim.firstElementChild;
    if (!form) return;
    const cs = getComputedStyle(scrim);
    const avail =
      scrim.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
    if (!anchoredAvail || avail < anchoredAvail - SHRINK_RECENTER) {
      anchorTop();
      return;
    }
    const current = parseFloat(form.style.getPropertyValue('--modal-anchor-top')) || 0;
    // 卡片本身比可用高度还高：贴顶（0）让 body 滚动，否则上下都放不下。
    if (form.offsetHeight > avail) {
      if (current !== 0) form.style.setProperty('--modal-anchor-top', '0px');
      return;
    }
    const maxTop = Math.max(0, avail - Math.min(MIN_VISIBLE_CARD, avail));
    if (current > maxTop) form.style.setProperty('--modal-anchor-top', Math.round(maxTop) + 'px');
  }

  /**
   * Re-anchor when the viewport itself changes — a resized window, a rotated
   * phone, an on-screen keyboard opening.
   *
   * The pin above is measured once against the viewport it opened in, and
   * `--modal-anchor-top` also CAPS the dialog's height (max-height: 100% minus
   * that margin). So a viewport that gets shorter subtracted an anchor computed
   * for the tall one: a details card opened on a full-height window and then
   * resized down was squeezed to its header row, with its body and its actions
   * unreachable. Nothing else re-ran anchorTop (the app's own resize handler
   * re-renders the calendar behind the dialog, never the dialog itself).
   *
   * Coalesced through one rAF: a drag-resize fires `resize` continuously, and
   * anchorTop reads layout.
   */
  let anchorRaf = null;
  function onViewportResize() {
    if (!scrim || anchorRaf) return;
    anchorRaf = requestAnimationFrame(() => {
      anchorRaf = null;
      // 0.9.31 R64：窗口/工具栏变化不再重新居中，只做「放不下就往回收」。
      keepAnchorOnViewportChange();
    });
  }
  function stopViewportWatch() {
    window.removeEventListener('resize', onViewportResize);
    if (anchorRaf) cancelAnimationFrame(anchorRaf);
    anchorRaf = null;
    if (stopKeyboardWatch) {
      stopKeyboardWatch();
      stopKeyboardWatch = null;
    }
  }

  /* ---- 0.5.13：键盘弹出只抬弹窗 --------------------------------------- */

  /** 弹窗内把正在输入的字段滚到可见处——只滚 `.modal__body`，背后日历不动。 */
  function revealFocusedInModal() {
    if (!scrim) return;
    const active = document.activeElement;
    if (!active) return;
    const form = scrim.firstElementChild;
    const body = form && form.querySelector('.modal__body');
    if (!body || !body.contains(active)) return;
    const bodyRect = body.getBoundingClientRect();
    const fieldRect = active.getBoundingClientRect();
    const pad = 12;
    if (fieldRect.top < bodyRect.top + pad) {
      body.scrollTop -= bodyRect.top + pad - fieldRect.top;
    } else if (fieldRect.bottom > bodyRect.bottom - pad) {
      body.scrollTop += fieldRect.bottom - (bodyRect.bottom - pad);
    }
  }

  /** 可视视口变了（键盘开合 / iOS 平移 / 工具栏伸缩）：只保证弹窗还放得下并让正在
   *  输入的字段可见；键盘收起、可见高度回到打开时的水平时再重新居中，回到原位置。 */
  function onKeyboardViewportChange() {
    if (!scrim) return;
    const open = keyboardState().open;
    const form = scrim.firstElementChild;
    if (!open && form) {
      const cs = getComputedStyle(scrim);
      const avail =
        scrim.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
      if (anchoredAvail && avail > anchoredAvail + SHRINK_RECENTER) {
        anchorTop();
        return;
      }
    }
    keepAnchorOnViewportChange();
    if (open) revealFocusedInModal();
  }

  /** 键盘已经打开时切换字段（点另一个输入框 / Tab）：滚进弹窗可见区。 */
  function onScrimFocusIn(e) {
    if (!scrim || !keyboardState().open) return;
    const form = scrim.firstElementChild;
    const body = form && form.querySelector('.modal__body');
    if (body && body.contains(e.target)) revealFocusedInModal();
  }

  /* ---- View mode (read-only details card) ----------------------------- */
  //
  // Clicking an existing item opens this card, not the editor: a compact,
  // read-only summary with Edit / Delete / Close actions (Google Calendar's
  // click-for-details pattern). Editing is an explicit step — the pencil icon
  // or `e`. Unlike the editor, the card opens fine while offline: it writes
  // nothing, and its actions individually refuse offline use. A public
  // holiday (item.holiday, see holidays.js) gets a variant with Close alone.

  // 0.4.3：这里曾有局部 colorHex()，遮蔽了 colors.js 的导入版，导致日历/事件的
  // #RRGGBB 自定义色全被回落成 indigo。统一用导入版（hex 原样透传、key 查表、
  // 未知值回落 DEFAULT_COLOR），不要再在本作用域声明同名函数。

  /** The card's main date/time line for an event, OOO block, or task. */
  function viewWhen(item) {
    const opts = { hour12: store.getSettings().hour12 };
    if (item.isTask) {
      const due = new Date(item.due);
      return item.allDay
        ? t('editor.view.due', { date: formatFullDate(due) })
        : t('editor.view.dueWithTime', {
            date: formatFullDate(due),
            time: formatTime(due, opts),
          });
    }
    const start = new Date(item.start);
    const end = new Date(item.end);
    if (item.allDay) {
      return isSameDay(start, end)
        ? `${formatFullDate(start)} · ${t('editor.allDay')}`
        : `${formatDateRange(start, end)} · ${t('editor.allDay')}`;
    }
    if (isSameDay(start, end)) return `${formatFullDate(start)} · ${formatTimeRange(start, end, opts)}`;
    // 0.7.17：区间分隔符统一为半角 `-`、两侧无空格。
    return `${formatFullDate(start)}, ${formatTime(start, opts)}-${formatFullDate(end)}, ${formatTime(end, opts)}`;
  }

  /** "Weekly on Monday" etc., or '' for a non-repeating item. An occurrence's
   *  rule lives on its series master — and is described against the MASTER's
   *  start, like search and the invitation emails do: the rule's "day 15" /
   *  "third Tuesday" / "March 17" come from the anchor, and an occurrence
   *  moved on its own (a this-event edit) would otherwise relabel the whole
   *  series after the day it was moved to. */
  function viewRepeat(item) {
    // 0.8.36：任务也能重复（任务书 §C）——只写规则说明，不加「第 N 次」。
    if (item.isTask) {
      return item.recurrence ? describeRecurrence(item.recurrence, item.due) : '';
    }
    const master = item.seriesId ? store.getEvent(item.seriesId) || {} : item;
    const text = master.recurrence ? describeRecurrence(master.recurrence, master.start) : '';
    return withOccurrenceIndex(item, text);
  }

  /**
   * 0.8.35 §7（用户「重复事件在这里显示一下是第几次重复」）：在详情卡的重复
   * 说明行末尾补「第 N 次」。第 1 次不显示（避免噪音），算不出来时原样返回。
   *
   * - 公历：槽位序号（`countScheduledBefore`）减去该槽位之前被 EXDATE 排除的
   *   条数——删掉的实例不占号，按现存实例的原始规则时间连续编号；单次覆盖的
   *   实例确实存在，仍按原槽位算。只有 `rule.count` 有值时才补「/ 共 M 次」，
   *   M = count − EXDATE 条数；只给 until 的系列不猜总数。
   * - 农历每年 / 每月：槽位序号（展开结果下标 + 2，起点是第 1 次）减去该实例
   *   之前被 EXDATE 排除的条数——与公历同口径，删掉的实例不占号（0.8.39）。
   */
  function withOccurrenceIndex(item, text) {
    if (!text || !item || item.isTask || item.ooo) return text;
    let n = 0;
    let total = null;
    try {
      if (item.lunarRule === LUNAR_RULE_YEARLY || item.lunarRule === LUNAR_RULE_MONTHLY) {
        // 0.8.39（①）：单次挪过时间的实例 `start` 已变，序号必须
        // 按原始规则槽位算——`recurrenceId` 才是槽位，`start` 只是显示时间。
        const slotMs = Number(item.recurrenceId ?? item.start);
        if (!Number.isFinite(slotMs)) return text;
        const master = item.seriesId ? store.getEvent(item.seriesId) || item : item;
        const month = Number(master.lunarMonth);
        const day = Number(master.lunarDay);
        const anchorMs = Number(master.start);
        const startLunar = solarToLunar(anchorMs);
        const occLunar = solarToLunar(slotMs);
        if (!month || !day || !startLunar || !occLunar) return text;
        const monthsDiff =
          occLunar.year * 12 + occLunar.month - 1 - (startLunar.year * 12 + startLunar.month - 1);
        if (monthsDiff < 0) return text;
        const base = {
          startMs: anchorMs,
          month,
          day,
          leap: Boolean(master.lunarLeap),
          now: slotMs,
          interval: Number(master.lunarInterval) || 1,
          until: master.lunarUntil || null,
        };
        const dates =
          item.lunarRule === LUNAR_RULE_MONTHLY
            ? lunarMonthlyDates({ ...base, months: monthsDiff + 1 }).dates
            : lunarYearlyDates({ ...base, years: occLunar.year - startLunar.year }).dates;
        const occ = new Date(slotMs);
        const idx = dates.findIndex(
          (d) => d.y === occ.getFullYear() && d.m === occ.getMonth() + 1 && d.d === occ.getDate(),
        );
        if (idx < 0) return text;
        // 0.8.39：删掉的农历实例不占号，与公历同一口径——
        // 槽位序号减去该槽位之前被 EXDATE 取消的条数。EXDATE 存的是实例
        // 起始毫秒（全天为本地零点），与展开函数共用 lunarSlotMs。
        const exdates = (Array.isArray(master.exdates) ? master.exdates : [])
          .map(Number)
          .filter(Number.isFinite);
        const excludedBefore = dates
          .slice(0, idx)
          .map((d) => lunarSlotMs(master, d))
          .filter((ms) => exdates.includes(ms)).length;
        n = idx + 2 - excludedBefore;
      } else {
        const master = item.seriesId ? store.getEvent(item.seriesId) || {} : item;
        if (!master.recurrence) return text;
        const rule = normalizeRecurrence(master.recurrence, master.start);
        if (!rule) return text;
        const slot = Number(item.recurrenceId ?? item.start);
        if (!Number.isFinite(slot)) return text;
        const exdates = (Array.isArray(master.exdates) ? master.exdates : [])
          .map(Number)
          .filter(Number.isFinite);
        const excludedBefore = exdates.filter((ms) => ms < slot).length;
        n = countScheduledBefore(rule, Number(master.start), slot) + 1 - excludedBefore;
        total = Number.isInteger(rule.count) ? Math.max(n, rule.count - exdates.length) : null;
      }
    } catch {
      return text;
    }
    if (!(n >= 2)) return text;
    const label =
      total != null ? t('view.occurrenceIndexTotal', { n, m: total }) : t('view.occurrenceIndex', { n });
    return `${text} · ${label}`;
  }

  /** 0.2.12（C11-3）：详情卡里的农历一行——「农历八月十五」，按农历每年
   *  重复时再补「每年重复」。0.8.35 增加「每月（农历）」与自定义的间隔/结束日期。
   *  没有农历标记的条目返回空串（整行不显示）。 */
  function viewLunarHint(item) {
    // 0.8.39：农历文案抽到 `lunar-text.js`，与搜索结果同一套措辞。
    // 日期按实例自己落在哪一天换算，不再只看主事件的规则锚点。
    return withOccurrenceIndex(item, lunarHintText(item, { endsOn: toDateInputValue }));
  }

  function viewRow(iconName, children) {
    return el('div', { class: 'view__row' }, [
      el('span', { class: 'view__row-icon', html: icon(iconName, { size: 'sm' }) }),
      el('div', { class: 'view__row-main' }, children),
    ]);
  }

  /**
   * 0.2.9（用户 17）：详情卡里的「所属日历」一行——**日历色点 + 日历名**。
   *
   * 点色取日历自身的颜色（`cal.colorHex`），不是事件自定义色：这样「归属」和
   * 「这条事件的颜色」不会混淆。任务同理显示它所在的「任务」日历；老任务没有
   * `calendarId` 时退回系统 `tasks` 日历。日历被删/取不到时显示「未知日历」，
   * 不留空白、不报错。
   */
  function viewCalendarRow(item) {
    const isTask = Boolean(item.isTask);
    const id = item.calendarId || (isTask ? 'tasks' : '');
    const cal = id && typeof store.getCalendar === 'function' ? store.getCalendar(id) : null;
    const name = cal && cal.displayName ? cal.displayName : t('event.detail.unknownCalendar');
    return el('div', {
      class: 'view__row view__row--calendar',
      'aria-label': `${t('event.detail.calendar')}：${name}`,
    }, [
      el('span', { class: 'view__row-icon', html: icon('calendar', { size: 'sm' }) }),
      el('div', { class: 'view__row-main' }, [
        el('div', { class: 'view__cal-row' }, [
          // 1.0.8（用户 2026-12-06）：共享日历在详情卡里也画菱形色点。
          el('span', {
            class: `view__cal-dot${isSharedCalendar(cal) ? ' view__cal-dot--shared' : ''}`,
            style: { background: cal ? cal.colorHex : 'var(--text-3)' },
            'aria-hidden': 'true',
          }),
          el('span', { class: 'view__cal-name', text: name, title: name }),
        ]),
        // 0.7.2（用户）：日历被删或没同步到本机时，把「未知日历」说清楚。
        cal ? null : el('div', { class: 'view__cal-hint', text: t('event.detail.unknownCalendarHint') }),
      ]),
    ]);
  }

  /** 参与者状态文案：详情卡的 RSVP 圆点与编辑器参与者行共用一套词条。 */
  function guestStatusLabel(status) {
    if (status === 'accepted') return t('editor.guestStatus.accepted');
    if (status === 'declined') return t('editor.guestStatus.declined');
    if (status === 'tentative') return t('editor.guestStatus.tentative');
    return t('editor.guestStatus.needsAction');
  }
  const MAX_GUEST_ROWS = 8;

  /** 复制文本到剪贴板（会议链接等本地动作使用）。 */
  function copyText(text, what) {
    const write =
      navigator.clipboard && navigator.clipboard.writeText
        ? navigator.clipboard.writeText(text)
        : Promise.reject(new Error('clipboard unavailable'));
    write
      .then(() => toast(what, { variant: 'success' }))
      .catch(() => toast(t('editor.error.copyFailed'), { variant: 'danger' }));
  }

  /** 详情卡的参与者区块：人数、状态汇总与列表（组织者标注、超长截断）。 */
  function viewGuests(item) {
    const guests = item.guests;
    const orgEmail = item.organizer ? item.organizer.email : '';
    // 组织者可能不在参与者列表里（导入的 .ics 常见），仍要单独成行并计入人数。
    const standaloneOrganizer =
      orgEmail && !guests.some((g) => g.email === orgEmail)
        ? { ...item.organizer, status: 'accepted' }
        : null;
    const attendees = standaloneOrganizer ? [standaloneOrganizer, ...guests] : guests;
    const counts = { accepted: 0, declined: 0, tentative: 0, 'needs-action': 0 };
    for (const g of attendees) counts[g.status] != null ? counts[g.status]++ : counts['needs-action']++;
    const bits = [];
    if (counts.accepted) bits.push(t('editor.guestCounts.accepted', { count: counts.accepted }));
    if (counts.declined) bits.push(t('editor.guestCounts.declined', { count: counts.declined }));
    if (counts.tentative) bits.push(t('editor.guestCounts.tentative', { count: counts.tentative }));
    if (counts['needs-action']) bits.push(t('editor.guestCounts.needsAction', { count: counts['needs-action'] }));

    const guestRow = (g, isOrganizer) =>
      el('div', { class: 'view__guest' }, [
        el('span', {
          class: 'view__rsvp-dot',
          dataset: { status: g.status || 'needs-action' },
          role: 'img',
          title: guestStatusLabel(g.status),
          'aria-label': guestStatusLabel(g.status),
        }),
        el('div', { class: 'view__guest-main' }, [
          el('span', { class: 'view__guest-who', text: guestLabel(g) }),
          g.comment
            ? el('span', { class: 'view__muted view__guest-note', text: `“${g.comment}”` })
            : null,
        ]),
        isOrganizer ? el('span', { class: 'view__muted', text: t('editor.organizer') }) : null,
      ]);

    // The organizer leads the list when they aren't already in it (see above).
    const listed = attendees.slice(0, MAX_GUEST_ROWS);
    const list = listed.map((g) => guestRow(g, g.email === orgEmail));
    if (attendees.length > listed.length) {
      list.push(el('div', { class: 'view__muted', text: t('editor.guestMore', { count: attendees.length - listed.length }) }));
    }

    return [
      el('div', { text: t('editor.guestTotal', { count: attendees.length }) }),
      bits.length ? el('div', { class: 'view__muted', text: bits.join('，') }) : null,
      el('div', { class: 'view__guests' }, list),
    ];
  }

  /** 共享日历的成员行：先占位，异步把 uid 换成显示名（发起人视角要查用户表）。 */
  function viewSharedMembersRow(cal) {
    const line = el('div', { class: 'view__muted', text: t('share.info.membersLoading') });
    const row = viewRow('users', [line]);
    void (async () => {
      let users = [];
      if (cal.shared !== true) {
        try {
          users = await store.listShareUsers();
        } catch {
          users = [];
        }
      }
      const names = sharedMemberRows(cal, users).map((g) => g.name).filter(Boolean);
      line.textContent = names.length ? names.join('、') : t('share.info.membersEmpty');
    })();
    return row;
  }
  /** 我在这条事件的参与者列表里的那一项（按账号邮箱匹配）。 */
  function findSelfGuest(item) {
    const guests = (item && item.guests) || [];
    if (!guests.length) return null;
    return (selfEmail && guests.find((g) => g.email === selfEmail)) || null;
  }

  /** Record the signed-in user's Yes / No / Maybe on an invitation. A series
   *  occurrence responds series-wide (the reply covers the whole invitation). */
  function respondToInvite(status) {
    if (isBlocked()) return void toast(t('editor.error.offlineWrite'));
    const targetId = current.seriesId || current.id;
    // Answer as whichever address is on the guest list — store.rsvpEvent only
    // updates a guest it can find.
    const asEmail = (findSelfGuest(current) || {}).email || selfEmail;
    Promise.resolve(store.rsvpEvent(targetId, status, asEmail))
      .then((saved) => {
        if (!saved) return;
        refreshView({ ...current, guests: saved.guests, declined: saved.declined });
      })
      .catch((err) => {
        if (isOfflineError(err)) return;
        console.error(err);
        toast(t('editor.error.updateAttendance'), { variant: 'danger' });
      });
  }

  /**
   * 0.8.36（任务书 §B）：勾完成后 3 秒提示——推进到下一次，或说明这就是最后一次。
   * 只在「这条任务本来带重复、且这次是勾上完成」时提示；取消勾选与普通任务不提示。
   */
  function announceTaskRepeat(task, before) {
    if (!task || !before || before.done || !taskRepeats(before)) return;
    if (!task.done && task.due !== before.due) {
      const due = new Date(task.due);
      const opts = { hour12: store.getSettings().hour12 };
      const date = task.allDay ? formatFullDate(due) : `${formatFullDate(due)} ${formatTime(due, opts)}`;
      toast(t('view.taskNext', { date }), { duration: 3000 });
    } else if (task.done) {
      toast(t('view.taskLast'), { duration: 3000 });
    }
  }

  function toggleTaskDone() {
    if (isBlocked()) return void toast(t('editor.error.offlineWrite'));
    const id = current.id;
    const before = store.getTask(id) || null;
    Promise.resolve(store.toggleTask(id))
      .then((updated) => {
        const task = updated || store.getTask(id);
        announceTaskRepeat(task, before);
        refreshView(task);
      })
      .catch((err) => {
        if (isOfflineError(err)) return;
        console.error(err);
        toast(t('editor.error.updateTask'), { variant: 'danger' });
      });
  }

  function restoreDeclined() {
    if (isBlocked()) return void toast(t('editor.error.offlineWrite'));
    const id = current.id;
    Promise.resolve(store.setDeclined(id, false))
      .then(() => refreshView(store.getEvent(id)))
      .catch((err) => {
        if (isOfflineError(err)) return;
        console.error(err);
        toast(t('editor.error.restoreFailed'), { variant: 'danger' });
      });
  }

  /**
   * The card for a public holiday (see holidays.js): the same shape as an
   * event's, so a click on any chip lands somewhere familiar, but with nothing
   * to edit or delete — a holiday is computed from the country setting, not
   * stored — so the head holds Close alone and the one action changes country.
   */
  function buildHolidayCard(item) {
    // 0.6.6：二十四节气与节日共用同一张只读卡（同款外壳），只换类别名、图标行
    // 与来源说明；来源是本地计算，所以没有「更改国家」这一步。
    const isTerm = Boolean(item.term);
    const head = el('div', { class: 'modal__head modal__head--view' }, [
      el('span', { class: 'view__kind', text: t(isTerm ? 'editor.solarTerm' : 'editor.holiday') }),
      el('button', {
        class: 'icon-btn',
        type: 'button',
        'aria-label': t('common.close'),
        title: t('common.closeEsc'),
        html: icon('close'),
        on: { click: close },
      }),
    ]);

    // Always one day, and the end is the exclusive next midnight (not an
    // event's 23:59:59.999), which viewWhen would misread as a two-day range.
    const rows = [viewRow('clock', [el('div', { text: `${formatFullDate(new Date(item.start))} · ${t('editor.allDay')}` })])];
    // Why this particular day is a holiday, when it is not self-evident from
    // the name: a substitute day off, or Japan's bridge between two holidays.
    const note = item.bridged
      ? t('editor.holidayBridged')
      : item.observed
        ? t('editor.holidayObserved')
        : '';
    // The calendar glyph, not a second flag: this row names the source list,
    // the way an event's card would name its calendar.
    rows.push(
      viewRow('calendar', isTerm
        ? [el('div', { text: t('editor.solarTermSource') })]
        : [
            el('div', { text: t('editor.holidaySource') }),
            note ? el('div', { class: 'view__muted', text: note }) : null,
            el('div', { class: 'view__muted', text: t('editor.holidayBuiltin') }),
          ]),
    );

    const foot = !isTerm && onHolidaySettings
      ? el('div', { class: 'modal__foot modal__foot--view' }, [
          el('button', {
            class: 'btn btn--ghost',
            type: 'button',
            html: icon('settings', { size: 'sm' }) + `<span>${t('editor.holidaySettings')}</span>`,
            on: {
              click: () => {
                close();
                onHolidaySettings();
              },
            },
          }),
        ])
      : null;

    return el('div', {
      class: 'modal modal--view modal--holiday',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'view-title',
      tabindex: '-1',
    }, [
      head,
      el('div', { class: 'modal__body view__body' }, [
        el('div', { class: 'view__title-row' }, [
          // 0.6.6：节气与节日共用标题行，但图标不同——节气是 sun，旗帜只属法定节日。
          el('span', {
            class: isTerm ? 'view__color view__color--term' : 'view__color view__color--holiday',
            html: icon(isTerm ? 'sun' : 'flag', { size: 'sm' }),
          }),
          el('div', { class: 'view__title-main' }, [
            el('h2', { class: 'view__title', id: 'view-title', text: item.title }),
          ]),
        ]),
        ...rows,
      ]),
      foot,
    ]);
  }

  /** 0.7.1（用户，最终口径）：详情卡保留独立标签行（emoji + 标签名），整行在
   *  标题行之前；色块只和标题行首行对齐。事件显示（月格 / 周 / 日 / 列表）不显示
   *  标签名，两处口径分开。无标签时不输出节点。 */
  function buildViewTag(item) {
    const tag = tagForRecord(item);
    if (!tag) return null;
    return el('div', { class: 'view__tag-row' }, [
      el('span', { class: 'view__tag', text: tagDisplayName(tag) }),
    ]);
  }

  /** 0.7.2（用户，Bug B）：详情卡标题拆成 emoji 节点 + 名称节点；两者之间只放
   *  一个真实空格字符（独立节点），不用 CSS margin。无标签或无 emoji 时只有名称节点。 */
  function buildViewTitle(item, fallback) {
    const parts = splitTagTitle(tagForRecord(item), item.title || fallback);
    const children = [];
    if (parts.emoji) {
      children.push(el('span', { class: 'view__title-tag', text: parts.emoji, 'aria-hidden': 'true' }));
      children.push(el('span', { class: 'tag-gap', text: ' ', 'aria-hidden': 'true' }));
    }
    children.push(el('span', { class: 'view__title-text', text: parts.label }));
    return el('h2', { class: 'view__title', id: 'view-title' }, children);
  }

  /* 0.9.0：详情卡按这一实例显示它自己的附件；系列主记录不显示附件区。
     0.9.24（R13）：打开时不插空附件行，插入附件行后不再重算锚点，顶边不动、卡片向下生长。
     0.9.29（R41，用户 2026-11-26 真机复验「有附件的情况下详情卡还是会跳一下」）：
     向下生长本身就是那一下跳动，先改成挂载前取到列表、第一次绘制即最终高度。
     0.9.29（R42，用户 2026-11-26：取平均值，一行预览的上边缘固定，最少 0 行、最多 2 行）：
     改为**固定槽位**——卡片立刻挂载，附件行从一开始就占「一行预览」的高度（64px），
     列表到达后按 0/1/2 行填入；只有下边缘可动，附件区上边缘与卡片顶边不动。
     代价是 0 条附件时那 64px 留白，这是明确取舍（不再有 250ms 兜底，也不再等列表）。
     id 行沿用 0.9.18 N8：只在有附件时显示，插到 `view__kind` 之后（同一行内的小字，
     头部高度由 44px icon 按钮决定，不随它变，故不推动下方内容）。 */

  /** 画卡片之前要的附件数据；不取时返回 null（无附件键 / 假期 / 只读订阅 / 全天不在）。 */
  function loadViewAttachments(item) {
    if (!item || item.holiday || item.term || item.ooo || item.readOnly) return null;
    const key = attachmentKeyOf(item);
    const cal = attachmentCalendarId(item);
    if (!key || !cal) return null;
    return (async () => {
      let res = null;
      try {
        res = await listAttachments(cal, key);
      } catch {
        // 取不到列表时整块不出现，详情卡其它部分照常。
        return { items: [], readOnly: false };
      }
      const items = (Array.isArray(res && res.items) ? res.items : []).filter((it) => it.type !== 'dir');
      return { items, readOnly: Boolean(res && (res.storage === 'linked' || res.storage === 'folder')) };
    })();
  }

  /** 0.9.30 R54：附件槽位从第一次绘制就在，列表在后台取。
   *  返回 null 表示这条实例没有附件区（无附件键 / 假期 / 只读订阅 / 全天不在），不占位。 */
  function beginViewAttachments(item) {
    const pending = loadViewAttachments(item);
    if (!pending) return null;
    return { key: attachmentKeyOf(item), pending };
  }

  function viewStorageIdNode(key) {
    return el('span', {
      class: 'view__storage-id',
      text: `id：${key}`,
      title: `id：${key}`,
    });
  }

  /** 有附件才露出 id 行；无附件保持 R13 的无 id 状态。
   *  0.9.31 R64：节点在挂载时就建好（hidden 空文本），这里只填文本、解开 hidden，
   *  不再往 head 里 append——head 的子节点数与高度在打开后不变。 */
  function showViewStorageId(head, key) {
    if (!head || !key) return;
    let node = head.querySelector('.view__storage-id');
    if (!node) {
      node = viewStorageIdNode(key);
      const kind = head.querySelector('.view__kind');
      if (kind) kind.after(node); else head.append(node);
    }
    const text = `id：${key}`;
    if (node.textContent !== text) node.textContent = text;
    if (node.getAttribute('title') !== text) node.setAttribute('title', text);
    node.hidden = false;
    head.classList.add('modal__head--with-id');
  }

  /** 0.9.31 R64（用户 2026-11-26 20:52 更正）：挂载时附件区按「一行预览」占位，
   *  让 `anchorTop()` 用「含一行附件」的卡片高度算居中——不能用 0 高、也不能用最终内容高。
   *  锚点写定后再按实际条数：0 条隐藏（卡片变矮、顶边仍在锚点），≥1 条显示并只向下长。
   *  `.view__attach--slot` 的最小高度就是这一行预览，超过两行由 CSS 封顶。 */
  function buildViewAttachmentSection(item, plan) {
    if (!plan) return null;
    const body = el('div', { class: 'view__attach view__attach--slot' });
    const row = viewRow('upload', [
      el('div', { class: 'view__muted', text: t('view.attachments') }),
      body,
    ]);
    return { key: plan.key, body, row };
  }

  /** 列表到达后填进槽位：≥1 条只向下长；0 条把占位的一行收掉（隐藏），
   *  锚点已经写定，不重算。卡片已被换掉（refresh / 关闭）时不再动 DOM。 */
  function hydrateViewAttachments(card, plan, section, head) {
    if (!plan || !section) return;
    void plan.pending
      .then((att) => {
        const items = att && Array.isArray(att.items) ? att.items : [];
        if (!items.length) {
          if (card.isConnected && section.row.isConnected) section.row.hidden = true;
          return;
        }
        if (!card.isConnected || !section.body.isConnected) return;
        section.body.replaceChildren();
        renderViewAttachments(section.body, items, Boolean(att.readOnly));
        section.row.hidden = false;
        showViewStorageId(head, section.key);
      })
      .catch(() => {});
  }

  /** 0.9.16（B1）：详情卡附件十个格子封顶。≤10 条全部显示；>10 条只放前 9 条，
   *  第 10 格是「+X」按钮，X = 总数 − 9（该格代表第 10 条及其后所有条数）。
   *  390 宽一行放不下 5 格时自然换行，照常显示，不做动态测量。
   *  0.9.18 N3：图片与非图片走同一条格子序列——图片格缩略图，非图片格类型图标
   *  + 文件名（过长省略，title 给全文）；原 `.view__attach-file` 文件行分支删除。 */
  const VIEW_THUMB_CELLS = 10;

  /** 0.9.18 N3：非图片附件的类型小图标（与预览层 N4 同一套）。 */
  function attachmentTypeIcon(mime) {
    return typeof mime === 'string' && /^video\//.test(mime) ? 'video' : 'file';
  }

  function renderViewAttachments(body, items, readOnly = false) {
    const overflow = items.length > VIEW_THUMB_CELLS;
    const shown = overflow ? items.slice(0, VIEW_THUMB_CELLS - 1) : items;
    const strip = el('div', { class: 'view__attach-thumbs' });
    for (const it of shown) {
      const name = attachmentFileName(it);
      const picture = isImageMime(it.mime);
      const cell = el('button', {
        class: `view__attach-thumb${picture ? '' : ' view__attach-thumb--file'}`,
        type: 'button',
        'aria-label': name,
        title: name,
        on: {
          click: () => openAttachmentViewer({ items, index: items.indexOf(it), readOnly }),
        },
      });
      if (picture) {
        cell.append(el('img', {
          src: attachmentUrl(it.id),
          alt: name,
          loading: 'lazy',
        }));
      } else {
        cell.append(
          el('span', { class: 'view__attach-thumb-icon', html: icon(attachmentTypeIcon(it.mime)) }),
          el('span', { class: 'view__attach-thumb-name', text: name }),
        );
      }
      strip.append(cell);
    }
    const hidden = items.length - shown.length;
    if (hidden > 0) {
      // 第 10 格：「+X」是按钮不是文字，键盘可 Tab、Enter/Space 可开；
      // 点开从第 10 条开始，序号按全部附件算，+X 格本身不进预览序列。
      const moreLabel = t('view.attachmentMoreLabel', { n: hidden });
      strip.append(
        el('button', {
          class: 'view__attach-thumb view__attach-thumb--more',
          type: 'button',
          'aria-label': moreLabel,
          title: moreLabel,
          text: t('view.attachmentMore', { n: hidden }),
          on: {
            click: () =>
              openAttachmentViewer({
                items,
                index: items.indexOf(items[VIEW_THUMB_CELLS - 1]),
                readOnly,
              }),
          },
        }),
      );
    }
    body.append(strip);
  }

  /** 0.9.30 R54：`plan` 是 beginViewAttachments 的结果（null = 无附件区）；
   *  `ctx` 把 head / 附件槽位交回调用方，挂载后再 hydrate。 */
  /** 1.0.0 P1：只读共享日历里的对象不给写入口（后端对写请求也会回 403）。 */
  function canWriteItem(item) {
    if (!item || !item.calendarId) return true;
    if (typeof store.isCalendarWritable !== 'function') return true;
    return store.isCalendarWritable(item.calendarId);
  }

  function buildViewCard(item, plan = null, ctx = null) {
    if (item.holiday || item.term) return buildHolidayCard(item);
    const isTask = Boolean(item.isTask);
    // 1.0.0 P1（用户 2026-12-06）：共享日历里的日程在详情卡标成「事件（共享）」，
    // 并且即使事件本身没存参与者，也要列出共享成员。
    const viewCal = store.getCalendar ? store.getCalendar(item.calendarId) : null;
    const sharedEvent = !isTask && !item.ooo && isSharedCalendar(viewCal);
    const kind = isTask
      ? t('editor.mode.task')
      : item.ooo
        ? t('editor.kind.ooo')
        : sharedEvent
          ? t('editor.kind.eventShared')
          : t('editor.mode.event');

    // 0.9.24（R13）：附件回调不再改头部结构，事件 id 的显示位置改到 R14 单独处理。
    // 0.9.31 R64：id 行在挂载时就占位（空文本 + hidden），hydrate 只填文本、不往 head
    // 里新增节点——头部结构与高度不再随列表到达变化，卡片顶边不会因此动。
    const head = el('div', { class: 'modal__head modal__head--view' }, [
      el('span', { class: 'view__kind', text: kind }),
      plan ? el('span', { class: 'view__storage-id', hidden: true }) : null,
      // 1.0.0 P1：只读共享日历的日程不给改/删按钮（后端也会 403），只留关闭。
      canWriteItem(item)
        ? el('button', {
          class: 'icon-btn',
          type: 'button',
          'aria-label': t('editor.editKind', { kind }),
          title: t('editor.editHint'),
          html: icon('edit', { size: 'sm' }),
          on: { click: () => openWith(item, null) },
        })
        : null,
      canWriteItem(item)
        ? el('button', {
          class: 'icon-btn',
          type: 'button',
          'aria-label': t('editor.deleteKind', { kind }),
          title: t('common.delete'),
          html: icon('trash', { size: 'sm' }),
          on: { click: handleDelete },
        })
        : null,
      el('button', {
        class: 'icon-btn',
        type: 'button',
        'aria-label': t('common.close'),
        title: t('common.closeEsc'),
        html: icon('close'),
        on: { click: close },
      }),
    ]);

    if (ctx) ctx.head = head;

    const badges = [];
    if (isTask && item.done) badges.push(el('span', { class: 'view__badge', text: t('editor.done') }));
    if (!isTask && item.declined) badges.push(el('span', { class: 'view__badge', text: t('editor.guestStatus.declined') }));

    // 0.2.9（用户 17）：标题下方、时间上方先表明「归属」——所属日历。
    const rows = [viewCalendarRow(item)];
    const whenExtras = [viewRepeat(item), viewLunarHint(item)].filter(Boolean);
    rows.push(viewRow(!isTask && item.ooo ? 'plane' : 'clock', [
      el('div', { text: viewWhen(item) }),
      ...whenExtras.map((t) => el('div', { class: 'view__muted', text: t })),
    ]));
    // 0.2.1（#16）：提醒行已移除（由客户端执行，服务端只存储 VALARM），
    // 其余行与 0.2.0 保持一致：地点、会议链接、参与者、描述。
    if (!isTask && !item.ooo && item.location) {
      rows.push(viewRow('map-pin', [el('div', {}, linkify(item.location))]));
    }
    // 0.9.0：附件区在地点之后。0.9.2：任务也显示附件区。
    // 0.9.29（R42）：附件行无条件进 rows、按固定槽位占位（一行预览高）——上边缘从第一次
    // 绘制就定住，列表到达后只在槽内填 0/1/2 行，卡片只向下长。`plan` 为 null 才不占位。
    let attachSection = null;
    if (!item.ooo) {
      attachSection = buildViewAttachmentSection(item, plan);
      if (attachSection) {
        rows.push(attachSection.row);
        if (ctx) ctx.attachSection = attachSection;
      }
    }
    if (!isTask && !item.ooo && item.meeting && item.meeting.url) {
      const href = item.meeting.url;
      rows.push(
        viewRow('video', [
          el('div', {}, [
            el('a', {
              class: 'linkified view__join',
              href,
              text: t('editor.joinMeeting'),
              target: '_blank',
              rel: 'noopener noreferrer',
            }),
          ]),
          el('div', { class: 'view__muted view__join-url', text: href }),
        ]),
      );
    }
    // 参与者区块：有参与者就显示（无则不占位）；编辑器入口在个人日历里整块隐藏。
    if (!isTask && Array.isArray(item.guests) && item.guests.length) {
      rows.push(viewRow('users', viewGuests(item)));
    }
    // 共享日历里的日程默认就带共享成员：旧日程没存 guests 也补一行「参与人」。
    if (sharedEvent && !(Array.isArray(item.guests) && item.guests.length)) {
      rows.push(viewSharedMembersRow(viewCal));
    }
    const desc = isTask ? item.notes : item.description;
    if (desc) rows.push(viewRow('align-left', [el('div', { class: 'view__desc' }, linkify(desc))]));

    // 只有「别人组织、我在参与者列表里」时才显示 Yes / No / Maybe 回复条。
    const myGuest = !isTask ? findSelfGuest(item) : null;
    const isInvite = Boolean(myGuest && item.organizer && item.organizer.email !== myGuest.email);

    const footActions = [];
    if (isTask) {
      footActions.push(el('button', {
        class: 'btn btn--ghost',
        type: 'button',
        dataset: { focusKey: 'view:done' },
        html: icon('check', { size: 'sm' }) + `<span>${item.done ? t('editor.markNotDone') : t('editor.markDone')}</span>`,
        on: { click: toggleTaskDone },
      }));
    } else if (isInvite) {
      const chip = (label, status) =>
        el('button', {
          class: 'view__going-chip',
          type: 'button',
          text: label,
          dataset: { focusKey: `view:going:${status}` },
          'aria-pressed': String(myGuest.status === status),
          on: { click: () => respondToInvite(status) },
        });
      footActions.push(
        el('span', { class: 'view__going-label', id: 'view-going-label', text: t('editor.goingLabel') }),
        el('div', { class: 'segmented view__going', role: 'group', 'aria-labelledby': 'view-going-label' }, [
          chip(t('editor.accept'), 'accepted'),
          chip(t('editor.decline'), 'declined'),
          chip(t('editor.tentative'), 'tentative'),
        ]),
      );
    } else if (item.declined && !item.seriesId) {
      footActions.push(el('button', {
        class: 'btn btn--ghost',
        type: 'button',
        text: t('editor.restoreAttendance'),
        on: { click: restoreDeclined },
      }));
    }

    const card = el('div', {
      class: 'modal modal--view',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'view-title',
      tabindex: '-1',
    }, [
      head,
      el('div', { class: 'modal__body view__body' }, [
        // 0.7.1：标签行整行在标题行之前，色块按标题首行光学对齐。
        buildViewTag(item),
        el('div', { class: 'view__title-row' }, [
          el('span', { class: 'view__color', style: { background: colorHex(item.color) } }),
          el('div', { class: 'view__title-main' }, [
            buildViewTitle(item, t('agenda.event.untitled')),
            badges.length ? el('div', { class: 'view__badges' }, badges) : null,
          ]),
        ]),
        ...rows,
      ]),
      footActions.length ? el('div', { class: 'modal__foot modal__foot--view' }, footActions) : null,
    ]);
    return card;
  }

  /** Rebuild the open card in place after a store mutation (task toggled,
   *  decline restored, participant status changed), keeping the dialog and
   *  focus where they are. */
  function refreshView(item) {
    if (!viewing || !scrim) return;
    if (!item) return close();
    const active = document.activeElement;
    const hadFocus = scrim.contains(active);
    // The control that was just pressed (Yes / No / Maybe, Mark as done) is
    // about to be rebuilt; remember which so focus can land on its
    // counterpart, where its new pressed state is announced — not on the
    // dialog root, from where a keyboard user had to Tab back through the card.
    const focusKey = hadFocus && active ? active.getAttribute('data-focus-key') : null;
    current = item;
    const token = viewOpenSeq;
    // 0.9.30 R54：同步重建，新卡一开始就带着固定槽位；列表到达后只填槽内。
    const plan = beginViewAttachments(item);
    const ctx = {};
    const card = buildViewCard(item, plan, ctx);
    // The dialog is already open — the fresh card must not replay the modal-in
    // entrance animation, which reads as the dialog collapsing and reopening.
    card.classList.add('modal--settled');
    // 0.9.31 R64：重建沿用原来的顶边，不重量（新卡是全新元素，变量要接手）。
    const keepAnchor = scrim.firstElementChild
      ? scrim.firstElementChild.style.getPropertyValue('--modal-anchor-top')
      : '';
    clear(scrim).append(card);
    if (keepAnchor) card.style.setProperty('--modal-anchor-top', keepAnchor);
    else anchorTop();
    if (token !== viewOpenSeq) return;
    hydrateViewAttachments(card, plan, ctx.attachSection, ctx.head);
    if (!hadFocus) return;
    const target = focusKey
      ? [...card.querySelectorAll('[data-focus-key]')].find((n) => n.dataset.focusKey === focusKey)
      : null;
    // 0.9.31 R64：卡片可能比视口高，focus() 默认会把滚动容器（页面）滚到元素处，
    // 视觉上就是上边缘跳一下——这里禁止滚动。
    (target || card).focus({ preventScroll: true });
  }

  function onViewKeydown(e) {
    // A nested dialog (delete-scope chooser) handles its own keys.
    if (document.querySelector('.dialog-scrim')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Tab') {
      trapFocus(e);
    } else if (current && current.readOnly) {
      // A public holiday's card: nothing to edit or delete, so the shortcuts
      // below must not reach a handler that assumes a stored item.
      return;
    } else if ((e.key === 'e' || e.key === 'E') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (current) openWith(current, null);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      handleDelete();
    }
  }

  function openView(item) {
    if (!item) return Promise.resolve();
    close();
    // 0.9.30 R54：立刻挂卡片，附件行按固定槽位占位；列表在后台取，回来只填槽内。
    // 打开是同步的（DOM 当场就在），返回的 Promise 只为兼容既有调用方/用例。
    const token = ++viewOpenSeq;
    current = item;
    mode = item.isTask ? 'task' : item.ooo ? 'ooo' : 'event';
    viewing = true;
    lastFocused = document.activeElement;
    mountViewCard(item, token);
    return Promise.resolve();
  }

  /** 把详情卡挂上去（也是唯一一处建 scrim 的地方）。0.9.30 R54：同步挂载 + 后台 hydrate。 */
  function mountViewCard(item, token = viewOpenSeq) {
    const plan = beginViewAttachments(item);
    const ctx = {};
    const card = buildViewCard(item, plan, ctx);
    scrim = el('div', { class: 'modal-scrim modal-scrim--anchored' }, [card]);
    closeOnBackdrop(scrim, close);
    document.body.append(scrim);
    document.addEventListener('keydown', onViewKeydown, true);
    window.addEventListener('resize', onViewportResize);
    // 0.5.13：详情卡本身没有输入框，但键盘可能因别的控件弹出；保持同一套
    // 「只抬弹窗」定位，避免它跟着布局视口一起动。
    scrim.addEventListener('focusin', onScrimFocusIn);
    stopKeyboardWatch = onKeyboardChange(onKeyboardViewportChange);
    anchorTop();
    if (token === viewOpenSeq) hydrateViewAttachments(card, plan, ctx.attachSection, ctx.head);
    // 0.9.31 R64：同上，聚焦卡片不得滚动页面。
    requestAnimationFrame(() => card.focus({ preventScroll: true }));
  }

  function openNew(defaults) {
    openWith(null, defaults);
  }
  function openEdit(event) {
    openWith(event, null);
  }

  /* ---- 0.2.16（A4）：会话过期时保留现场 -------------------------------- */

  /** 把当前编辑窗口里的内容抓成内存草稿（401 时由 main.js 调用）。 */
  function captureDraft() {
    if (!scrim || viewing || !fields.title) return null;
    return {
      mode,
      target: current
        ? {
            id: current.id,
            isTask: Boolean(current.isTask),
            seriesId: current.seriesId || null,
            recurrenceId: current.recurrenceId ?? null,
          }
        : null,
      values: {
        title: fields.title.value,
        description: fields.description.value,
        location: fields.location.value,
        allDay: fields.allDay.checked,
        done: fields.doneToggle.checked,
        startDate: fields.startDate.value,
        startTime: fields.startTime.value,
        endDate: fields.endDate.value,
        endTime: fields.endTime.value,
        color,
        colorPicked,
        calendarId,
        lunar,
        lunarYearly,
        lunarMonthly,
        lunarInterval,
        lunarUntil,
        lunarYear,
        lunarMonth,
        lunarDay,
        lunarLeap,
        recurrence: recurrence ? JSON.parse(JSON.stringify(recurrence)) : null,
        reminders: [...reminders],
        guests: guests.map((g) => ({ ...g })),
        meeting: meeting ? { ...meeting } : null,
        folder: boundFolder || null,
      },
    };
  }

  /** 把草稿写回一个已打开的表单，并重建依赖这些状态的界面。 */
  function applyDraft(draft) {
    const v = draft && draft.values;
    if (!v) return;
    if (typeof v.title === 'string') fields.title.value = v.title;
    if (typeof v.description === 'string') fields.description.value = v.description;
    if (typeof v.location === 'string') fields.location.value = v.location;
    if (v.folder === null || typeof v.folder === 'string') {
      boundFolder = v.folder || '';
      // 0.9.16 B7：草稿恢复也要落在正确的来源段。
      attachMode = boundFolder ? 'folder' : 'files';
      renderFolderRow();
      renderAttachmentRow();
    }
    if (typeof v.allDay === 'boolean') fields.allDay.checked = v.allDay;
    if (typeof v.done === 'boolean') fields.doneToggle.checked = v.done;
    if (v.startDate) fields.startDate.value = v.startDate;
    if (v.startTime) fields.startTime.value = v.startTime;
    if (v.endDate) fields.endDate.value = v.endDate;
    if (v.endTime) fields.endTime.value = v.endTime;
    if (v.color) {
      color = v.color;
      colorPicked = Boolean(v.colorPicked);
    }
    if (v.calendarId) calendarId = v.calendarId;
    lunar = Boolean(v.lunar);
    lunarYearly = Boolean(v.lunarYearly);
    lunarMonthly = Boolean(v.lunarMonthly);
    lunarInterval = v.lunarInterval || 1;
    lunarUntil = v.lunarUntil || null;
    lunarYear = v.lunarYear || 0;
    lunarMonth = v.lunarMonth || 0;
    lunarDay = v.lunarDay || 0;
    lunarLeap = Boolean(v.lunarLeap);
    recurrence = v.recurrence ? JSON.parse(JSON.stringify(v.recurrence)) : null;
    if (Array.isArray(v.reminders)) reminders = [...v.reminders];
    if (Array.isArray(v.guests)) guests = v.guests.map((g) => ({ ...g }));
    meeting = v.meeting ? { ...v.meeting } : null;
    lastDayCount = fields.allDay.checked ? allDaySpanDays() : 1;
    // 0.2.19（D3）：草稿里的农历标记同样决定日期字段的显示语种。
    dateFieldLunar = lunar;
    syncSwatches();
    syncCalendarField();
    renderGuests();
    renderMeeting();
    refreshRepeatOptions();
    applyMode();
    syncLunarRow();
    syncDatePickers();
    showNotice(t('editor.restoredDraft'));
  }

  /**
   * 重新登录后恢复草稿：原对象还在就重新打开它并回填修改；对象已被删则
   * 明确告知（不静默丢），新建的草稿直接重开新建窗口。
   */
  function restoreDraft(draft) {
    if (!draft || !draft.values) return false;
    const target = draft.target;
    let event = null;
    if (target && target.id) {
      event = target.isTask ? store.getTask(target.id) : store.getEvent(target.id);
      if (!event) {
        toast(t('editor.error.restoreFailed'), { variant: 'danger' });
        return false;
      }
      openWith(event, null);
    } else {
      openWith(null, { mode: draft.mode === 'ooo' ? 'ooo' : draft.mode === 'task' ? 'task' : 'event' });
    }
    applyDraft(draft);
    return true;
  }

  /**
   * 关窗。0.2.16（A1）：保存中默认拒绝关闭（按钮已禁用，这里兜住 Esc/遮罩）；
   * `force` 供会话失效时由 app.destroy 拆场用——此时草稿已被 captureDraft 抓走。
   */
  function close(force = false) {
    // 0.2.20（E8）：日期弹层是单例，编辑器关掉时一并收起，不留孤儿节点。
    closeDatePopover();
    // 0.8.52（任务书 F.8 D3）：编辑器里的自绘下拉菜单挂在 body 上，同样随窗关闭，
    // 否则提交/切页后菜单会孤零零留在屏幕上。
    closeAllOpenMenus();
    // 0.7.22（m00…）：标签下拉改浮层后挂在 body 上，关窗时要一并销毁。
    if (closeTagListFloat) {
      closeTagListFloat();
      closeTagListFloat = null;
    }
    // 0.2.16（A1）：保存中的窗口不允许被关掉（按钮已禁用，这里兜住 Esc/遮罩）。
    if (saving && !force) return;
    // 0.9.29 R41：详情卡在等附件列表时还没挂载（scrim 仍为空）。这时关窗也要
    // 作废这次挂载，否则列表回来会凭空弹出一张卡片。
    viewOpenSeq += 1;
    if (!scrim) {
      viewing = false;
      lastFocused = null;
      return;
    }
    document.removeEventListener('keydown', onKeydown, true);
    document.removeEventListener('keydown', onViewKeydown, true);
    stopViewportWatch();
    viewing = false;
    scrim.remove();
    scrim = null;
    current = null;
    // Run any caller cleanup registered for this open (e.g. remove the drag-to-
    // create preview left on the calendar) exactly once.
    const cb = onCloseCb;
    onCloseCb = null;
    if (cb) cb();
    restoreFocus();
    lastFocused = null;
  }

  /** Return focus to whatever opened the modal. A save/delete re-renders the
   *  active view synchronously (store emit -> app render), detaching the event
   *  element that was `lastFocused`; focusing it then would silently drop focus to
   *  <body>. Fall back to its re-rendered replacement via the shared data-focus-key. */
  function restoreFocus() {
    if (!lastFocused) return;
    if (lastFocused.isConnected && lastFocused.focus) {
      lastFocused.focus();
      return;
    }
    const key = lastFocused.dataset && lastFocused.dataset.focusKey;
    if (key && typeof CSS !== 'undefined' && CSS.escape) {
      const repl = document.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
      if (repl && repl.focus) repl.focus();
    }
  }

  return { openNew, openEdit, openView, close, isOpen, captureDraft, restoreDraft };
}
