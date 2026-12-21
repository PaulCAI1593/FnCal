/**
 * 1.0.22：搜索筛选「来源」（全部 / 个人 / 共享）。
 * 判定口径与 1.0.19 规则表 §3 一致；来源与其它筛选 AND。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createSearch, isSharedSearchItem } from '../src/js/search.js';
import {
  DEFAULT_SETTINGS, normalizeEvent, normalizeTask, setTagRegistry,
} from '../src/js/store.js';

const TAGS = [
  { id: 'tag_a', emoji: '🔖', name: '甲', groupId: 'grp_default', order: 0, count: 0 },
  { id: 'tag_b', emoji: '📌', name: '乙', groupId: 'grp_default', order: 1, count: 0 },
];
const GROUPS = [{ id: 'grp_default', name: '未分组', order: 0 }];

const CALENDARS = [
  { id: 'cal-personal', displayName: '个人', color: '#3272d9', type: 'vevent', visible: true },
  { id: 'cal-shared', displayName: '共享日历', color: '#2fa66b', type: 'vevent', visible: true, shared: true },
  { id: 'cal-owner', displayName: '我发起的', color: '#e0a000', type: 'vevent', visible: true, shares: [{ uid: 'u2' }] },
  { id: 'tasks', displayName: '任务', color: '#8a94a6', type: 'vtodo', visible: true },
];

const base = new Date(2026, 10, 10, 9, 0).getTime();
const asEvent = (o) => normalizeEvent({ start: base, end: base + 3600e3, ...o });

const EVENTS = [
  // 个人日历：纯个人
  asEvent({ id: 'p1', title: '个人篮球', color: 'blue', calendarId: 'cal-personal', tagId: 'tag_a' }),
  asEvent({ id: 'p2', title: '个人旅行', color: 'pink', calendarId: 'cal-personal', tagId: 'tag_a' }),
  // 个人日历 + 其他本地账号参与人
  asEvent({
    id: 's1', title: '已接受篮球', color: 'pink', calendarId: 'cal-personal', tagId: 'tag_a',
    organizer: { uid: 'u1' }, guests: [{ uid: 'u2', name: '小李', email: '', status: 'accepted' }],
  }),
  asEvent({
    id: 's2', title: '待确认旅行', color: 'blue', calendarId: 'cal-personal', tagId: 'tag_b',
    organizer: { uid: 'u1' }, guests: [{ uid: 'u3', name: '小王', email: '', status: 'needs-action' }],
  }),
  // 不算共享：declined / 外部邮箱 / 无 uid 灰名 / 只有自己 uid
  asEvent({
    id: 'x1', title: '已拒绝', color: 'green', calendarId: 'cal-personal',
    organizer: { uid: 'u1' }, guests: [{ uid: 'u2', name: '小李', email: '', status: 'declined' }],
  }),
  asEvent({
    id: 'x2', title: '外部邮箱', color: 'green', calendarId: 'cal-personal',
    guests: [{ email: 'guest@example.com', name: '外部', status: 'accepted' }],
  }),
  asEvent({
    id: 'x3', title: '灰色名字', color: 'green', calendarId: 'cal-personal',
    guests: [{ name: '访客', status: 'accepted' }],
  }),
  asEvent({
    id: 'x4', title: '只有自己', color: 'green', calendarId: 'cal-personal',
    organizer: { uid: 'u1' }, guests: [{ uid: 'u1', name: '我', email: '', status: 'accepted' }],
  }),
  // 共享日历（成员侧 shared:true / 发起人侧 shares 非空）
  asEvent({ id: 'c1', title: '共享日历成员', color: 'pink', calendarId: 'cal-shared', tagId: 'tag_a' }),
  asEvent({ id: 'c2', title: '发起人共享日历', color: 'blue', calendarId: 'cal-owner', tagId: 'tag_b' }),
  normalizeTask({ id: 't1', title: '任务条目', due: base, color: 'blue', calendarId: 'tasks', isTask: true }),
];

function makeStore() {
  return {
    getAllEvents: () => EVENTS.filter((ev) => !ev.isTask),
    getAllTasks: () => EVENTS.filter((ev) => ev.isTask),
    getEventsInRange: () => [],
    getEvent: () => null,
    getSettings: () => ({ ...DEFAULT_SETTINGS }),
    getCalendars: () => CALENDARS.map((c) => ({ ...c })),
    isCalendarVisible: () => true,
    getCalendar: (id) => CALENDARS.find((c) => c.id === id) || null,
    getTags: () => TAGS.map((tag) => ({ ...tag })),
    getTagGroups: () => GROUPS.map((group) => ({ ...group })),
    getTagsForDisplay: () => GROUPS.map((group) => ({
      group: { ...group },
      tags: TAGS.filter((tag) => tag.groupId === group.id).map((tag) => ({ ...tag })),
    })),
  };
}

let search;

afterEach(() => {
  if (search) search.close();
  search = null;
  setTagRegistry([]);
  document.body.replaceChildren();
});

function open() {
  setTagRegistry(TAGS);
  search = createSearch({ store: makeStore(), onPick: vi.fn() });
  search.open();
  document.querySelector('.search__filter-btn').click();
}

const titles = () => [...document.querySelectorAll('.search__result .search__title')].map((n) => n.textContent);
const has = (name) => titles().some((text) => text.includes(name));
const sourceChip = (value) => document.querySelector(`.search__chip[data-source="${value}"]`);

describe('1.0.22 isSharedSearchItem 判定口径', () => {
  const cal = (extra = {}) => ({ id: 'c', ...extra });

  it('共享日历（shared:true 或 shares 非空）→ 共享', () => {
    expect(isSharedSearchItem({ title: 'a' }, cal({ shared: true }))).toBe(true);
    expect(isSharedSearchItem({ title: 'a' }, cal({ shares: [{ uid: 'u2' }] }))).toBe(true);
  });

  it('个人日历 + pending/accepted 其他本地账号参与人 → 共享', () => {
    expect(isSharedSearchItem(
      { organizer: { uid: 'u1' }, guests: [{ uid: 'u2', status: 'accepted' }] }, cal(),
    )).toBe(true);
    expect(isSharedSearchItem(
      { organizer: { uid: 'u1' }, guests: [{ uid: 'u2', status: 'needs-action' }] }, cal(),
    )).toBe(true);
  });

  it('declined / 外部邮箱 / 无 uid 灰名 / 只有自己 → 个人', () => {
    expect(isSharedSearchItem(
      { organizer: { uid: 'u1' }, guests: [{ uid: 'u2', status: 'declined' }] }, cal(),
    )).toBe(false);
    expect(isSharedSearchItem(
      { guests: [{ email: 'x@example.com', uid: 'u2', status: 'accepted' }] }, cal(),
    )).toBe(false);
    expect(isSharedSearchItem(
      { guests: [{ name: '灰名', status: 'accepted' }] }, cal(),
    )).toBe(false);
    expect(isSharedSearchItem(
      { organizer: { uid: 'u1' }, guests: [{ uid: 'u1', status: 'accepted' }] }, cal(),
    )).toBe(false);
  });
});

describe('1.0.22 搜索筛选「来源」行', () => {
  it('默认「全部」选中，三项单选，aria-pressed 正确', () => {
    open();
    expect(sourceChip('all')).toBeTruthy();
    expect(sourceChip('all').getAttribute('aria-pressed')).toBe('true');
    expect(sourceChip('personal').getAttribute('aria-pressed')).toBe('false');
    expect(sourceChip('shared').getAttribute('aria-pressed')).toBe('false');
    expect(sourceChip('all').textContent).toBe('全部');
    expect(sourceChip('personal').textContent).toBe('个人');
    expect(sourceChip('shared').textContent).toBe('共享');
    expect(document.querySelector('.search__filter-btn').classList.contains('has-filter')).toBe(false);
  });

  it('共享：共享日历两侧 + 个人日历本地账号参与人（accepted/pending）', () => {
    open();
    sourceChip('shared').click();
    expect(has('共享日历成员')).toBe(true);
    expect(has('发起人共享日历')).toBe(true);
    expect(has('已接受篮球')).toBe(true);
    expect(has('待确认旅行')).toBe(true);
    expect(has('个人篮球')).toBe(false);
    expect(has('已拒绝')).toBe(false);
    expect(has('外部邮箱')).toBe(false);
    expect(has('灰色名字')).toBe(false);
    expect(has('只有自己')).toBe(false);
    expect(sourceChip('shared').getAttribute('aria-pressed')).toBe('true');
    expect(sourceChip('all').getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelector('.search__filter-btn').classList.contains('has-filter')).toBe(true);
  });

  it('个人：排除共享日历与共享日程；任务保持个人', () => {
    open();
    sourceChip('personal').click();
    expect(has('个人篮球')).toBe(true);
    expect(has('已拒绝')).toBe(true);
    expect(has('外部邮箱')).toBe(true);
    expect(has('灰色名字')).toBe(true);
    expect(has('只有自己')).toBe(true);
    expect(has('任务条目')).toBe(true);
    expect(has('共享日历成员')).toBe(false);
    expect(has('发起人共享日历')).toBe(false);
    expect(has('已接受篮球')).toBe(false);
  });

  it('来源与颜色、标签、日历、关键词取交集（AND）', () => {
    open();
    sourceChip('shared').click();
    // 共享 + 关键词「篮球」
    const input = document.querySelector('.search__input');
    input.value = '篮球';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(has('已接受篮球')).toBe(true);
    expect(has('共享日历成员')).toBe(false);
    expect(has('待确认旅行')).toBe(false);
    // 再取交集：颜色「粉色」
    [...document.querySelectorAll('.search__swatch')]
      .find((s) => s.getAttribute('aria-label') === '粉色').click();
    expect(has('已接受篮球')).toBe(true);
    // 再取交集：标签「甲」
    document.querySelector('.search__tag-trigger').click();
    const menu = document.querySelector('.search__tag-menu');
    [...menu.querySelectorAll('.search__tag-option')]
      .find((opt) => opt.querySelector('.search__tag-option-name')?.textContent === '🔖 甲').click();
    expect(has('已接受篮球')).toBe(true);
    expect(has('共享日历成员')).toBe(false);
    // 再取交集：取消「共享日历」日历只留个人日历；「个人篮球」颜色/标签/关键词都不满足
    document.querySelector('.search__chip[data-calendar-id="cal-shared"]').click();
    expect(has('已接受篮球')).toBe(true);
    expect(has('共享日历成员')).toBe(false);
    expect(has('个人篮球')).toBe(false);
    // 取消日历「个人」→ 已接受篮球也消失
    document.querySelector('.search__chip[data-calendar-id="cal-personal"]').click();
    expect(has('已接受篮球')).toBe(false);
  });

  it('清除筛选恢复「全部」并去掉生效指示', () => {
    open();
    sourceChip('shared').click();
    expect(document.querySelector('.search__filter-btn').classList.contains('has-filter')).toBe(true);
    document.querySelector('.search__filter-clear').click();
    expect(sourceChip('all').getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('.search__filter-btn').classList.contains('has-filter')).toBe(false);
    expect(has('个人篮球')).toBe(true);
    expect(has('共享日历成员')).toBe(true);
    expect(has('任务条目')).toBe(true);
  });
});
