/**
 * 0.9.10（G3）：搜索「标签」下拉首次打开是空白框（只有标题「标签」），再点一次正常。
 *
 * 定位结论：菜单内容在筛选面板构建时按当时的标签注册表一次性生成；首次打开时
 * 标签数据还没取到（`getTagsForDisplay()` 为空），菜单只画出「无标签」与空态，
 * 数据到位后**不会重绘**，于是首开看着像空白框。
 *
 * 验收（派单 G3）：
 *   ① 数据未就绪时先显示占位行（「正在加载标签…」），不是空白框。
 *   ② 数据到位后重绘一次：分组与标签条目出现，占位行消失。
 *   ③ 重绘走数据回调，不用定时器兜底（源码里不出现 `setTimeout` 兜底重绘）。
 *   ④ 数据已在时打开不发请求、菜单直接有内容。
 *
 * 本文件在旧实现上会红：旧代码首开不调 `loadTags()`，菜单里没有分组。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { createSearch } from '../src/js/search.js';
import { DEFAULT_SETTINGS, orderTagSections } from '../src/js/store.js';
import { t } from '../src/i18n/index.js';

const GROUPS = [
  { id: 'grp_default', name: '未分组', order: 0 },
  { id: 'grp_work01', name: '工作', order: 1 },
];
const TAGS = [
  { id: 'tag_aaaaaaaa', emoji: '📌', name: '会议', groupId: 'grp_work01', order: 0, count: 0 },
  { id: 'tag_bbbbbbbb', emoji: '🍎', name: '水果', groupId: 'grp_default', order: 0, count: 0 },
];

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await flush();
};

/** 标签数据在 loadTags() 之后才就绪的 store；其余接口按 search 的最小需求给桩。 */
function makeLazyTagStore() {
  let sections = [];
  const store = {
    getTags: () => sections.flatMap((section) => section.tags.map((tag) => ({ ...tag }))),
    getTagGroups: () => sections.map((section) => ({ ...section.group })),
    getTagsForDisplay: () => sections.map((section) => ({
      group: { ...section.group },
      tags: section.tags.map((tag) => ({ ...tag })),
    })),
    loadTags: vi.fn(async () => {
      sections = orderTagSections(GROUPS, TAGS);
      return sections;
    }),
    getSettings: () => ({ ...DEFAULT_SETTINGS }),
    getAllEvents: () => [],
    getAllTasks: () => [],
    getEventsInRange: () => [],
  };
  return store;
}

function makeReadyTagStore() {
  const sections = orderTagSections(GROUPS, TAGS);
  const store = {
    getTags: () => sections.flatMap((section) => section.tags.map((tag) => ({ ...tag }))),
    getTagGroups: () => sections.map((section) => ({ ...section.group })),
    getTagsForDisplay: () => sections.map((section) => ({
      group: { ...section.group },
      tags: section.tags.map((tag) => ({ ...tag })),
    })),
    loadTags: vi.fn(async () => sections),
    getSettings: () => ({ ...DEFAULT_SETTINGS }),
    getAllEvents: () => [],
    getAllTasks: () => [],
    getEventsInRange: () => [],
  };
  return store;
}

function openTagMenu(store) {
  const search = createSearch({ store, onPick: vi.fn() });
  search.open();
  document.querySelector('.search__filter-btn').click();
  document.querySelector('.search__tag-trigger').click();
  return { search, menu: document.querySelector('.search__tag-menu') };
}

describe('0.9.10 G3：标签下拉首开不留空白框', () => {
  let search = null;

  beforeEach(() => {
    document.body.replaceChildren();
  });

  afterEach(() => {
    if (search) search.close();
    search = null;
    document.body.replaceChildren();
    document.querySelectorAll('.search__tag-menu').forEach((node) => node.remove());
  });

  it('① 数据未就绪：先给占位行，并触发一次 loadTags', async () => {
    const store = makeLazyTagStore();
    const opened = openTagMenu(store);
    search = opened.search;
    expect(opened.menu.textContent).toContain(t('search.tagLoading'));
    expect(opened.menu.querySelectorAll('.search__tag-group').length).toBe(0);
    await flush();
    expect(store.loadTags).toHaveBeenCalledTimes(1);
  });

  it('② 数据到位后重绘一次：分组与条目出现、占位行消失', async () => {
    const store = makeLazyTagStore();
    const opened = openTagMenu(store);
    search = opened.search;
    await settle();
    expect(opened.menu.querySelectorAll('.search__tag-group').length).toBe(2);
    expect(opened.menu.textContent).toContain('会议');
    expect(opened.menu.textContent).toContain('水果');
    expect(opened.menu.textContent).not.toContain(t('search.tagLoading'));
    expect(opened.menu.textContent).not.toContain(t('settings.tags.empty'));
  });

  it('③ 重绘不是定时器兜底：源码里 loadTags 回调后直接重建', () => {
    const source = readFileSync(path.join(process.cwd(), 'src/js/search.js'), 'utf8');
    const start = source.indexOf('function loadTagsForMenu(');
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, start + 1200);
    expect(block).not.toContain('setTimeout');
    expect(block).toContain('menu.replaceChildren');
  });

  it('④ 数据已在：打开不请求，菜单直接有内容', async () => {
    const store = makeReadyTagStore();
    const opened = openTagMenu(store);
    search = opened.search;
    expect(store.loadTags).not.toHaveBeenCalled();
    expect(opened.menu.querySelectorAll('.search__tag-group').length).toBe(2);
    expect(opened.menu.textContent).toContain('会议');
    await settle();
  });
});
