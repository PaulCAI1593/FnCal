/**
 * 0.4.3：日历色点必须跟随日历自定义 hex。
 *
 * 根因回归：`modal.js` 在 createEventModal 作用域里声明过局部 `colorHex()`，
 * 遮蔽了从 `colors.js` 导入的同名函数；局部版只认调色板 key，收到 `#RRGGBB`
 * 时回落 indigo，导致三处色点都不跟日历色：
 *   1. 编辑器「日历」触发器色点
 *   2. 日历下拉 chip 色点
 *   3. 事件详情卡标题旁的大色块
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createEventModal } from '../src/js/modal.js';
import { DEFAULT_SETTINGS } from '../src/js/store.js';
import { colorHex } from '../src/js/colors.js';
import { flushView } from './view-flush.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const appJs = readFileSync(path.join(HERE, '../src/js/app.js'), 'utf8');

const HEX = '#d73b3c';
const CUSTOM = {
  id: 'cal-custom',
  displayName: '自定义色日历',
  color: HEX,
  colorHex: HEX,
  type: 'vevent',
  visible: true,
  order: 0,
};
const BLUE = {
  id: 'cal-blue',
  displayName: '蓝色日历',
  color: 'blue',
  colorHex: colorHex('blue'),
  type: 'vevent',
  visible: true,
  order: 1,
};

function makeStore({ settings = {} } = {}) {
  const list = [CUSTOM, BLUE];
  const state = { ...DEFAULT_SETTINGS, defaultCalendarId: 'cal-custom', ...settings };
  return {
    getSettings: () => ({ ...state }),
    getCalendars: () => list.map((c) => ({ ...c })),
    getCalendar: (id) => list.find((c) => c.id === id) || null,
    isCalendarVisible: () => true,
    getEvent: () => null,
    getTask: () => null,
    saveEvent: async (e) => e,
    saveTask: async (t) => t,
    deleteTask: async () => {},
    applyOutOfOffice: async () => ({ declined: [], undo() {} }),
  };
}

const bg = (node) => node.style.getPropertyValue('background') || node.style.background;
const HEX_RE = /#d73b3c|215,\s*59,\s*60/i;
const BLUE_RE = /#3171e0|49,\s*113,\s*224/i;
const INDIGO_RE = /#5b5ef4|91,\s*94,\s*244/i;

describe('0.4.3 日历色点跟随日历自定义色', () => {
  let modal;

  afterEach(() => {
    modal && modal.close();
    document.body.replaceChildren();
  });

  it('编辑器「日历」触发器色点 = 日历自定义 hex', () => {
    modal = createEventModal({ store: makeStore() });
    modal.openNew();
    const dot = document.querySelector('.cal-select__trigger .cal-select__dot');
    expect(dot).toBeTruthy();
    expect(bg(dot)).toMatch(HEX_RE);
  });

  it('日历下拉 chip 色点 = 日历自定义 hex', () => {
    modal = createEventModal({ store: makeStore() });
    modal.openNew();
    document.querySelector('.cal-select__trigger').click();
    const rows = [...document.querySelectorAll('.cal-select__list .cal-select__item')];
    const row = rows.find((r) => r.textContent.includes('自定义色日历'));
    expect(row).toBeTruthy();
    expect(bg(row.querySelector('.cal-select__dot'))).toMatch(HEX_RE);
  });

  it('事件详情卡大色块 = 事件自定义 hex', async () => {
    modal = createEventModal({ store: makeStore() });
    const start = new Date(2026, 10, 3, 9).getTime();
    await modal.openView({
      id: 'e1',
      title: '评审',
      start,
      end: start + 3_600_000,
      calendarId: 'cal-custom',
      color: HEX,
      reminders: [],
    });
    await flushView();
    const block = document.querySelector('.modal-scrim .view__color');
    expect(block).toBeTruthy();
    expect(bg(block)).toMatch(HEX_RE);
  });

  it('调色板 key 仍映射到对应 hex（key 路径不退化）', () => {
    modal = createEventModal({ store: makeStore({ settings: { defaultCalendarId: 'cal-blue' } }) });
    modal.openNew();
    expect(bg(document.querySelector('.cal-select__trigger .cal-select__dot'))).toMatch(BLUE_RE);
  });

  it('无法识别的颜色值回退默认 indigo（与导入版 colorHex 一致）', async () => {
    modal = createEventModal({ store: makeStore() });
    const start = new Date(2026, 10, 3, 10).getTime();
    await modal.openView({
      id: 'e2',
      title: '无颜色',
      start,
      end: start + 600_000,
      calendarId: 'cal-custom',
      color: 'not-a-color',
      reminders: [],
    });
    await flushView();
    expect(bg(document.querySelector('.modal-scrim .view__color'))).toMatch(INDIGO_RE);
  });

  it('日历色点不复用 .chip__dot（月视图全局 display:none 会把它一起藏掉）', () => {
    const calendarCss = readFileSync(path.join(HERE, '../src/styles/calendar.css'), 'utf8');
    const viewsCss = readFileSync(path.join(HERE, '../src/styles/views.css'), 'utf8');
    const modalJs = readFileSync(path.join(HERE, '../src/js/modal.js'), 'utf8');
    // calendar.css 必须有 .cal-select__dot 的可见定义
    expect(calendarCss).toMatch(/\.cal-select__dot \{[\s\S]{0,200}width: 8px;[\s\S]{0,200}border-radius: 50%;/);
    // 月视图红线不动：.chip__dot 仍为 display:none
    expect(viewsCss).toMatch(/\.chip__dot \{[\s\S]{0,150}display: none;/);
    // 编辑器日历选择框不得再用 .chip__dot 作色点
    expect(modalJs).not.toMatch(/class: 'chip__dot'/);
  });

  it('所有「日历色点」调用点都用 .cal-select__dot（筛选面板、设置表格、日历选择弹层、导入日历列表）', () => {
    // 0.9.35：筛选面板实测色点不可见——根因与 R66 同一处（views.css 的 .chip__dot display:none）。
    // 这四个调用点原本都写 class: 'chip__dot' 当色点用，一律改 .cal-select__dot；
    // 任何一处回退到 .chip__dot 都会重新变成空白，所以在这里锁住。
    const SRC = {
      searchJs: readFileSync(path.join(HERE, '../src/js/search.js'), 'utf8'),
      accountDialogJs: readFileSync(path.join(HERE, '../src/js/account-dialog.js'), 'utf8'),
      calendarDialogJs: readFileSync(path.join(HERE, '../src/js/calendar-dialog.js'), 'utf8'),
      dataIoJs: readFileSync(path.join(HERE, '../src/js/data-io.js'), 'utf8'),
    };
    for (const [name, text] of Object.entries(SRC)) {
      expect(name, text).not.toMatch(/class: 'chip__dot'/);
    }
    // 四处都得真的带上色点类，不能只是删掉。
    // 1.0.8（用户 2026-12-06）：共享日历的色点改菱形，类名改成模板串
    // `cal-select__dot${isSharedCalendar(cal) ? ' cal-select__dot--shared' : ''}`，
    // 所以这里认「class: `cal-select__dot」这个开头（仍是同一个色点元素）。
    expect(SRC.searchJs).toMatch(/class: `cal-select__dot/);
    expect(SRC.accountDialogJs).toMatch(/class: `cal-select__dot/);
    expect(SRC.calendarDialogJs).toMatch(/class: `cal-select__dot/);
    expect(SRC.dataIoJs).toMatch(/class: `cal-select__dot/);
  });

  it('侧栏日历菜单的勾选按 hex 判定（app.js 不再比较 key）', () => {
    expect(appJs).toContain('checked: colorHex(cal.color) === c.hex');
    expect(appJs).not.toContain('checked: cal.color === c.key');
  });
});
