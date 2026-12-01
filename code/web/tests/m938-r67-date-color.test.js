/**
 * 0.9.38 R67：用户真机三处界面问题。
 *
 * 1. 导出弹窗日期是浏览器原生控件 —— 共享日期组件 `date-field__*` 没有任何样式，
 *    `__native`（`<input type=date>`）也没有隐藏规则。
 * 2. CalDAV 表格名称列色点不可见 —— `.cal-select__dot` 没有 `display`，作为行内
 *    元素宽高被忽略，父级 `.cal-table__cell--name` 又是普通 block。
 * 3. 日历下拉（默认日历、合并到的日历）没有色点 —— 自绘 listbox 用
 *    `option.textContent` 建条目，不认颜色。
 *
 * 手法：样式断言读 CSS 文本（jsdom 不计算外部样式表），DOM 断言用真实组件挂载。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  changePassword: vi.fn(),
  logoutAll: vi.fn(async () => ({ ok: true })),
  updateProfile: vi.fn(async () => ({ ok: true })),
  listAdminUsers: vi.fn(async () => []),
  createAdminUser: vi.fn(),
  updateAdminUser: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    changePassword: mocks.changePassword,
    logoutAll: mocks.logoutAll,
    updateProfile: mocks.updateProfile,
    listAdminUsers: mocks.listAdminUsers,
    createAdminUser: mocks.createAdminUser,
    updateAdminUser: mocks.updateAdminUser,
  };
});

vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const { createDateFieldButton } = await import('../src/js/date-field.js');
const { enhanceSelect } = await import('../src/js/select-listbox.js');
const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');
const { t } = await import('../src/i18n/index.js');

const calendarCss = fs.readFileSync(path.join(process.cwd(), 'src/styles/calendar.css'), 'utf8');
const layoutCss = fs.readFileSync(path.join(process.cwd(), 'src/styles/layout.css'), 'utf8');

/** 取一条简单规则的声明块文本（选择器必须完整匹配 `<selector> {`）。 */
function rule(css, selector) {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) return '';
  return css.slice(start, css.indexOf('}', start) + 1);
}

function makeStore() {
  const state = { ...DEFAULT_SETTINGS };
  const calendars = [
    { id: 'default', displayName: '我的日历', type: 'vevent', color: '#3272d9', davAccess: 'rw' },
    { id: 'travel', displayName: '我的旅行', type: 'vevent', color: '#d9822b', davAccess: 'rw' },
    { id: 'tasks', displayName: '任务', type: 'vtodo', color: '#8a94a6', davAccess: 'rw' },
  ];
  return {
    getSettings: () => ({ ...state }),
    saveSettings: async (patch) => Object.assign(state, patch),
    getCalendars: () => calendars.map((c) => ({ ...c })),
    getCalendar: (id) => calendars.find((c) => c.id === id) || null,
    isCalendarVisible: () => true,
    updateCalendar: vi.fn(async () => ({ ok: true })),
    refreshCalendars: async () => calendars.map((c) => ({ ...c })),
  };
}

function openTab(store, tabId) {
  const opened = openAccountDialog({ user: { username: 'alice', role: 'admin' }, store });
  opened.dialog.querySelector(`#settings-tab-${tabId}`).click();
  return { opened, page: opened.dialog.querySelector(`#settings-page-${tabId}`) };
}

function menuOptions() {
  return [...document.querySelectorAll('.select-listbox__menu:not([hidden]) .select-listbox__option')];
}

describe('R67 共享日期控件（导出 / 重复弹层 / 编辑器 / 搜索同一套）', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it('`date-field__*` 五个类都有样式，原生真值被视觉隐藏且不参与布局', () => {
    const node = rule(layoutCss, '.date-field');
    expect(node).toContain('display: flex');
    const btn = rule(layoutCss, '.date-field__btn');
    expect(btn).toContain('height: 38px');
    expect(btn).toContain('border-radius: var(--r-sm)');
    expect(btn).toContain('border: 1px solid var(--border)');
    expect(rule(layoutCss, '.date-field__text')).toContain('font-size: var(--fs-md)');
    // 副行与主行共用一条截断规则，字号在单独那条里，用正则定位避免取到合并选择器。
    expect(layoutCss).toMatch(/\.date-field__sub \{[^}]*font-size: var\(--fs-xs\)/);
    const native = rule(layoutCss, '.date-field__native');
    expect(native).toContain('position: absolute');
    expect(native).toContain('opacity: 0');
    expect(native).toContain('pointer-events: none');
    // 空态占位与输入框 placeholder 同色。
    expect(layoutCss).toContain('.date-field__text[data-placeholder]');
  });

  it('默认类名的日期组件：按钮可见、原生 input type=date 只是隐藏真值', () => {
    const field = createDateFieldButton({ name: 'export-from', ariaLabel: '起始日期', placeholder: '选择日期' });
    document.body.append(field.node);

    expect(field.node.classList.contains('date-field')).toBe(true);
    const btn = field.node.querySelector('.date-field__btn');
    expect(btn.tagName).toBe('BUTTON');
    expect(btn.querySelector('.date-field__text').textContent).toBe('选择日期');
    const input = field.node.querySelector('input');
    expect(input.type).toBe('date');
    expect(input.classList.contains('date-field__native')).toBe(true);
    expect(input.getAttribute('tabindex')).toBe('-1');
    expect(input.getAttribute('aria-hidden')).toBe('true');
    // 编辑器 / 重复弹层用同一套类名（`.editor__date-*`），导出用默认类；两者样式同令牌。
    const editorBtn = rule(layoutCss, '.editor__date-btn');
    expect(editorBtn).toContain('height: 38px');
    expect(editorBtn).toContain('border-radius: var(--r-sm)');
  });
});

describe('R67 自绘 listbox 的日历色点', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it('有 data-color 的选项渲染色点，没有的不渲染、不多留白', () => {
    const select = document.createElement('select');
    select.setAttribute('aria-label', '默认日历');
    const plain = document.createElement('option');
    plain.value = '';
    plain.textContent = '上次使用';
    const colored = document.createElement('option');
    colored.value = 'default';
    colored.textContent = '我的日历';
    colored.dataset.color = '#3272d9';
    select.append(plain, colored);
    document.body.append(select);

    const api = enhanceSelect(select);
    api.trigger.click();
    const [first, second] = menuOptions();

    expect(first.querySelector('.cal-select__dot')).toBe(null);
    expect(first.classList.contains('select-listbox__option--with-dot')).toBe(false);
    const dot = second.querySelector('.cal-select__dot');
    expect(dot).toBeTruthy();
    expect(dot.style.background).toBe('rgb(50, 114, 217)');
    expect(second.classList.contains('select-listbox__option--with-dot')).toBe(true);
    // 条目文字与 title 不受影响。
    expect(second.textContent).toBe('我的日历');
    expect(second.title).toBe('我的日历');
    expect(second.getAttribute('aria-selected')).toBe('false');
  });

  it('色点自带 display，且选项容器是 flex（宽度才生效）', () => {
    expect(rule(calendarCss, '.cal-select__dot')).toContain('display: inline-block');
    const withDot = rule(calendarCss, '.select-listbox__option--with-dot');
    expect(withDot).toContain('display: flex');
    expect(withDot).toContain('gap: 8px');
  });
});

describe('R67 设置页三处真机路径', () => {
  let opened = null;
  let store = null;

  beforeEach(() => {
    document.body.replaceChildren();
    store = makeStore();
  });

  afterEach(() => {
    if (opened) opened.close();
    opened = null;
    document.body.replaceChildren();
  });

  it('一般页「默认日历」下拉：日历项带 data-color 且展开后有色点', () => {
    const { opened: account, page } = openTab(store, 'general');
    opened = account;

    const select = page.querySelector(`select[aria-label="${t('settings.defaultCalendar')}"]`);
    expect(select).toBeTruthy();
    const options = [...select.options];
    expect(options[0].dataset.color).toBeUndefined(); // 「上次使用」不渲染色点
    const calendarOptions = options.slice(1);
    expect(calendarOptions.length).toBe(2);
    for (const option of calendarOptions) expect(option.dataset.color).toMatch(/^#[0-9a-f]{6}$/i);

    select.closest('.select-listbox').querySelector('.select-listbox__trigger').click();
    const rows = menuOptions();
    expect(rows.length).toBe(options.length);
    expect(rows[0].querySelector('.cal-select__dot')).toBe(null);
    expect(rows.slice(1).every((row) => row.querySelector('.cal-select__dot'))).toBe(true);
  });

  it('CalDAV 页表格行名称前有色点，名称列是 flex（不再把色点压成 0）', () => {
    const { opened: account, page } = openTab(store, 'account');
    opened = account;

    const rows = [...page.querySelectorAll('.cal-table__row:not(.cal-table__row--head)')]
      .filter((row) => !row.classList.contains('cal-table__row--warn'));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const cell = row.querySelector('.cal-table__cell--name');
      expect(cell).toBeTruthy();
      const dot = cell.querySelector('.cal-select__dot');
      expect(dot).toBeTruthy();
      expect(dot.getAttribute('style') || '').toContain('background');
      expect(cell.querySelector('.cal-table__name')).toBeTruthy();
    }
    expect(rule(calendarCss, '.cal-table__cell--name')).toContain('display: flex');
  });

  it('CalDAV 页「合并到的日历」下拉的选项带 data-color', () => {
    const { opened: account, page } = openTab(store, 'account');
    opened = account;

    const select = page.querySelector(`select[aria-label="${t('settings.caldav.merge.calendar')}"]`);
    expect(select).toBeTruthy();
    const options = [...select.options];
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) expect(option.dataset.color).toMatch(/^#[0-9a-f]{6}$/i);
  });
});
