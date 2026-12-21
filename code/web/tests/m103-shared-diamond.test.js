/**
 * 1.0.8（用户 2026-12-06）：
 *   「左侧迷你日历下，共享日历的菱形符号和菱形点线也没有」
 *   「共享日历和共享日程的色点都改成菱形的点」
 *   「日程视图下，共享的底色斜线纹理浅一点」
 *
 * 口径：形状只用来区分「共享」，自己的日历仍是圆点；颜色继续跟日历色走，
 * 不叠加第二个语义。菱形 = 旋转 45° 的方点（clip-path / SVG 遮罩）。
 *
 * 断言取向：迷你月历看**真实 renderSidebar 的 DOM**（单日菱形、跨天菱形点线、
 * 自有日历不带）；色点看 CSS 规则里的菱形与来源文件里的判定；
 * 日程视图斜线看 agenda 的条纹强度从 24% 降到 14%。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { renderSidebar } from '../src/js/sidebar.js';
import { isSharedCalendar } from '../src/js/store.js';
import { MINI_LINE_DIAMOND, MINI_LINE_DOT } from '../src/js/lib/segment.js';
import { DEFAULT_SETTINGS as SETTINGS } from '../src/js/store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const READ = (rel) => readFileSync(path.join(HERE, '..', rel), 'utf8');
const layoutCss = READ('src/styles/layout.css');
const calendarCss = READ('src/styles/calendar.css');
const viewsCss = READ('src/styles/views.css');
const searchJs = READ('src/js/search.js');
const modalJs = READ('src/js/modal.js');
const calendarDialogJs = READ('src/js/calendar-dialog.js');
const dataIoJs = READ('src/js/data-io.js');
const accountDialogJs = READ('src/js/account-dialog.js');
const sidebarJs = READ('src/js/sidebar.js');

/** 取一条选择器的规则体（选择器第一次出现处到闭合大括号）。 */
function ruleBody(css, selector) {
  const at = css.indexOf(selector);
  expect(at).toBeGreaterThan(-1);
  return css.slice(at, css.indexOf('}', at) + 1);
}

const DIAMOND = 'polygon(50% 0, 100% 50%, 50% 100%, 0 50%)';
const DIAMOND_MASK = "%3Cpath d='M5 0 10 5 5 10 0 5Z'/%3E";

const OWN = { id: 'mine', name: '我的日历', color: 'blue' };
const SHARED = {
  id: 'proj',
  name: '项目排期',
  color: 'violet',
  shared: true,
  sharedBy: '管理员',
  role: 'read',
};
const OWNER_SIDE = { id: 'given', name: '共享', color: 'teal', shares: [{ userId: 'u2', role: 'read' }] };

const evAt = (id, calendarId, day, fromHour = 9, toHour = 10) => ({
  id,
  calendarId,
  title: `事件${id}`,
  start: new Date(2026, 11, day, fromHour).getTime(),
  end: new Date(2026, 11, day, toHour).getTime(),
  allDay: false,
  color: 'blue',
});

const ev = (id, calendarId, fromDay, toDay) => ({
  id,
  calendarId,
  title: `事件${id}`,
  start: new Date(2026, 11, fromDay, 9).getTime(),
  end: new Date(2026, 11, toDay, 9).getTime(),
  allDay: false,
  color: 'blue',
});

function storeOf(events, calendars) {
  return {
    getEventsInRange: (from, to) => events.filter((e) => e.start < to && e.end > from),
    getTasksInRange: () => [],
    getEvent: (id) => events.find((e) => e.id === id) || null,
    getCalendars: () => calendars,
    getCalendar: (id) => calendars.find((c) => c.id === id) || null,
    isCalendarVisible: () => true,
    getSettings: () => ({ hour12: true }),
  };
}

const ACTIONS = {
  createAt() {},
  miniShift() {},
  selectDate() {},
  toggleColor() {},
  renameCategory() {},
  toggleCategories() {},
  calendarAddMenu() {},
  calendarMenu() {},
  calendarSettings() {},
  toggleCalendarVisible() {},
};

function renderMini(events, calendars, selected = 15) {
  return renderSidebar({
    store: storeOf(events, calendars),
    settings: { ...SETTINGS },
    cursor: new Date(2026, 11, selected),
    miniCursor: new Date(2026, 11, 1),
    now: new Date(2026, 11, selected),
    actions: ACTIONS,
  });
}

const cellOf = (node, day) =>
  [...node.querySelectorAll('.mini__cell')].find(
    (cell) => cell.querySelector('.mini__num')?.textContent === String(day),
  );

describe('1.0.8 共享日历 / 共享日程的色点改成菱形', () => {
  it('判定口径：shared:true 与「自己发起且已有人接受」都算共享，普通日历不算', () => {
    expect(isSharedCalendar(SHARED)).toBe(true);
    expect(isSharedCalendar(OWNER_SIDE)).toBe(true);
    expect(isSharedCalendar(OWN)).toBe(false);
    expect(isSharedCalendar(null)).toBe(false);
    // 只有待接受的邀请（没人接受）不算共享：shares 为空数组
    expect(isSharedCalendar({ ...OWNER_SIDE, shares: [] })).toBe(false);
  });

  it('尺寸常量：菱形 4px；必须小于圆点直径以外还要小于点距，否则点线连成实心带', () => {
    expect(MINI_LINE_DIAMOND).toEqual({ width: 4 });
    expect(MINI_LINE_DIAMOND.width).toBeGreaterThan(MINI_LINE_DOT.diameter);
    // 点距 = (格宽 + gap) / 6，真实侧栏格宽约 34px → 约 5.8px，4px 留 1.8px 空隙
    expect(MINI_LINE_DIAMOND.width).toBeLessThan(6);
  });

  it('迷你月历：共享日历的单日事件是菱形，自有日历的单日事件仍是圆点', () => {
    const node = renderMini(
      [evAt('shared-day', 'proj', 8), evAt('own-day', 'mine', 17)],
      [OWN, SHARED],
    );
    const sharedCell = cellOf(node, 8);

    expect(sharedCell.classList.contains('has-events')).toBe(true);
    expect(sharedCell.classList.contains('is-shared-event')).toBe(true);

    const ownCell = cellOf(node, 17);
    expect(ownCell.classList.contains('has-events')).toBe(true);
    expect(ownCell.classList.contains('is-shared-event')).toBe(false);
  });

  it('迷你月历：共享日历的跨天事件挂 .mini__run--shared 并带上 4px 线宽变量', () => {
    const node = renderMini([ev('shared-run', 'proj', 9, 13)], [OWN, SHARED]);
    const run = node.querySelector('.mini__run');
    expect(run).toBeTruthy();
    expect(run.classList.contains('mini__run--shared')).toBe(true);
    expect(run.classList.contains('mini__run--dot')).toBe(false);
    expect(run.getAttribute('style')).toContain('--mini-run-width: 4px');
    // 首格挂 run，其余格不重复画
    expect(cellOf(node, 9).querySelector('.mini__run')).toBe(run);
    expect(cellOf(node, 10).querySelector('.mini__run')).toBeNull();
  });

  it('迷你月历：自有日历的跨天事件不带 --shared，仍是圆点线', () => {
    const node = renderMini([ev('own-run', 'mine', 16, 20)], [OWN, SHARED]);
    const run = node.querySelector('.mini__run');
    expect(run.classList.contains('mini__run--shared')).toBe(false);
  });

  it('迷你月历：选中日叠的白色点线仍是菱形（白色变体继承 --shared）', () => {
    const node = renderMini([ev('shared-run', 'proj', 9, 13)], [OWN, SHARED], 10);
    const white = node.querySelector('.mini__run--white');
    expect(white).toBeTruthy();
    expect(white.classList.contains('mini__run--shared')).toBe(true);
    // 源码层核对白色 run 的类名复制逻辑（DOM 里白色层挂在选中格的裁切层内）
    expect(sidebarJs).toContain("run.className.includes('mini__run--shared')");
  });

  it('CSS：共享单日点是 4px 菱形，覆盖自由圆点的 3px 圆形', () => {
    const rule = ruleBody(layoutCss, '.mini__cell.is-shared-event.has-events::after {');
    expect(rule).toContain('width: 4px');
    expect(rule).toContain('height: 4px');
    expect(rule).toContain('border-radius: 0');
    expect(rule).toContain(DIAMOND);
  });

  it('CSS：共享点线用 SVG 菱形遮罩开孔，周期与圆点版同一个表达式', () => {
    const rule = ruleBody(layoutCss, '.mini__run--shared {');
    expect(rule).toContain('height: 4px');
    expect(rule).toContain('background-image: none');
    expect(rule).toContain('background-color: var(--mini-line-color');
    expect(rule).toContain(DIAMOND_MASK);
    expect(rule).toContain(
      'mask-size: calc((100% - var(--mini-run-width, 4px)) / var(--mini-run-tiles, 1)) 100%',
    );
    expect(rule).toContain('mask-repeat: repeat-x');
    // 圆点版基础规则不许被改：既有测试钉住 3px / radial-gradient
    const base = ruleBody(layoutCss, '.mini__run {');
    expect(base).toContain('radial-gradient');
    expect(base).toContain('height: 3px');
  });

  it('CSS：单点与白色的共享变体收口', () => {
    const dot = ruleBody(layoutCss, '.mini__run--shared.mini__run--dot {');
    expect(dot).toContain(DIAMOND);
    expect(dot).toContain('mask-image: none');
    const white = ruleBody(layoutCss, '.mini__run--white.mini__run--shared {');
    expect(white).toContain('background-color: var(--text-on-accent)');
    expect(white).toContain('background-image: none');
  });

  it('CSS：筛选面板 / 搜索结果 / 详情卡的共享色点都是菱形', () => {
    expect(ruleBody(calendarCss, '.cal-select__dot--shared {')).toContain(DIAMOND);
    expect(ruleBody(calendarCss, '.cal-select__dot--shared {')).toContain('border-radius: 0');
    expect(ruleBody(viewsCss, '.search__dot--shared {')).toContain(DIAMOND);
    expect(ruleBody(layoutCss, '.view__cal-dot--shared {')).toContain(DIAMOND);
  });

  it('来源：所有渲染色点的入口都按 isSharedCalendar 加 --shared，不留圆形', () => {
    for (const src of [searchJs, modalJs, calendarDialogJs, dataIoJs, accountDialogJs]) {
      expect(src).toMatch(/cal-select__dot\$\{\s*isSharedCalendar/);
    }
    // 搜索结果用的是 search__dot
    expect(searchJs).toMatch(/search__dot\$\{\s*isSharedCalendar/);
    // 详情卡
    expect(modalJs).toMatch(/view__cal-dot\$\{\s*isSharedCalendar/);
    // 编辑器顶部触发器随字段切换
    expect(modalJs).toContain(
      "classList.toggle('cal-select__dot--shared', isSharedCalendar(cal))",
    );
  });

  it('日程视图：共享斜线比月/周视图浅（24% → 14%）', () => {
    expect(viewsCss).toContain('color-mix(in srgb, var(--chip-color, var(--accent)) 14%, transparent)');
    expect(viewsCss).not.toContain('var(--accent)) 24%, transparent)');
  });
});
