/**
 * 0.9.25 R21：自动备份页的下拉统一走自绘 listbox（select-listbox.js）
 *
 * 覆盖：周期下拉与恢复文件下拉都是自绘触发器；键盘可完成一次选择；
 * 菜单内滚轮不关闭（R10 口径）；原生 select 仍作为取值与 change 源。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(here, '../src/js/backup-settings.js'), 'utf8');

const mocks = vi.hoisted(() => ({
  openFolderBrowser: vi.fn(),
  getBackupSettings: vi.fn(),
  putBackupSettings: vi.fn(async (patch) => ({ ok: true, settings: patch })),
  getBackupStatus: vi.fn(async () => ({ ok: true, status: {} })),
  listBackupFiles: vi.fn(async () => ({ ok: true, items: [] })),
  runBackup: vi.fn(async () => ({ ok: true })),
  testBackupDestination: vi.fn(async () => ({ ok: true })),
  restoreBackupFile: vi.fn(async () => ({ ok: true })),
  restoreBackupUpload: vi.fn(async () => ({ ok: true })),
  getInstanceAttachmentSettings: vi.fn(async () => ({
    ok: true,
    canEdit: true,
    values: {
      attachmentStorage: 'app',
      attachmentRoot: '',
      attachmentEventLimitMB: 40,
      attachmentFileLimitMB: 20,
      attachmentFileLimitEnabled: true,
      attachmentUserQuotaEnabled: false,
      attachmentUserQuotaGB: 5,
      attachmentUserQuotaMinGB: 0.001,
      attachmentUserQuotaMaxGB: 10240,
      minMB: 1,
      maxMB: 10240,
    },
  })),
  putInstanceAttachmentSettings: vi.fn(async (patch) => ({ ok: true, canEdit: true, values: patch })),
  getAttachmentUsage: vi.fn(async () => ({
    ok: true,
    usage: {
      attachmentBytes: 0,
      thumbnailBytes: 0,
      totalBytes: 0,
      count: 0,
      quota: { enabled: false, gb: 5, bytes: 0, percent: 0, warn: false, warning: '' },
    },
  })),
  toast: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getBackupSettings: mocks.getBackupSettings,
    putBackupSettings: mocks.putBackupSettings,
    getBackupStatus: mocks.getBackupStatus,
    listBackupFiles: mocks.listBackupFiles,
    runBackup: mocks.runBackup,
    testBackupDestination: mocks.testBackupDestination,
    restoreBackupFile: mocks.restoreBackupFile,
    restoreBackupUpload: mocks.restoreBackupUpload,
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
    getAttachmentUsage: mocks.getAttachmentUsage,
  };
});

vi.mock('../src/js/folder-browser.js', () => ({ openFolderBrowser: mocks.openFolderBrowser }));
vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = async (times = 8) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function makeStore() {
  const state = { ...DEFAULT_SETTINGS };
  return {
    getSettings: () => ({ ...state }),
    saveSettings: async (patch) => Object.assign(state, patch),
    getCalendars: () => [],
    getCalendar: () => null,
    isCalendarVisible: () => true,
    updateCalendar: vi.fn(async () => ({ ok: true })),
    refreshCalendars: async () => [],
  };
}

const scheduleSettings = (schedule) => ({
  ok: true,
  settings: {
    enabled: false,
    scope: { settings: true, calendars: false, attachments: false },
    destination: { kind: 'local' },
    schedule,
    retention: 5,
    encryption: { enabled: false, hasKey: false },
  },
});

async function openSchedule(schedule) {
  mocks.getBackupSettings.mockImplementation(async () => scheduleSettings(schedule));
  openAccountDialog({
    user: { username: 'admin', role: 'admin' },
    store: makeStore(),
    tab: 'advanced',
    version: '0.9.25',
  });
  await flush();
}

const scheduleSelect = () => Array.from(document.querySelectorAll('select'))
  .find((s) => Array.from(s.options).some((o) => o.textContent === '每月'));
const weekdaySelect = () => Array.from(document.querySelectorAll('select'))
  .find((s) => Array.from(s.options).some((o) => o.textContent === '周一'));
const everyInput = () => Array.from(document.querySelectorAll('input'))
  .find((i) => i.getAttribute('aria-label') === '间隔天数');
const triggerOf = (select) => select.closest('.select-listbox').querySelector('.select-listbox__trigger');
const valueTextOf = (select) => select.closest('.select-listbox').querySelector('.select-listbox__value').textContent;
const menuOf = (select) => document.querySelector(`[id="${select.closest('.select-listbox').querySelector('.select-listbox__trigger').getAttribute('aria-controls')}"]`);
const fileSelect = () => Array.from(document.querySelectorAll('select'))
  .find((s) => (s.getAttribute('aria-label') || '') === '选择备份文件');

describe('0.9.25 R21 备份页下拉自绘', () => {
  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    mocks.listBackupFiles.mockReset();
    mocks.listBackupFiles.mockImplementation(async () => ({ ok: true, items: [] }));
    document.body.replaceChildren();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('R21-1 周期下拉是自绘触发器，原生 select 隐藏且仍带值', async () => {
    await openSchedule({ kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 });
    const select = scheduleSelect();
    const wrapper = select.closest('.select-listbox');
    expect(wrapper).toBeTruthy();
    expect(select.style.display).toBe('none');
    expect(select.tabIndex).toBe(-1);
    expect(valueTextOf(select)).toBe('每天');
    expect(triggerOf(select).getAttribute('aria-expanded')).toBe('false');
  });

  it('R21-2 键盘可完成一次选择：ArrowDown 打开、ArrowDown 移动、Enter 选中', async () => {
    await openSchedule({ kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 });
    const select = scheduleSelect();
    const trigger = triggerOf(select);
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    const menu = menuOf(select);
    expect(menu.hidden).toBe(false);
    const options = [...menu.querySelectorAll('.select-listbox__option')];
    expect(options.length).toBe(4);
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(select.value).toBe('weekly');
    expect(valueTextOf(select)).toBe('每周');
    expect(weekdaySelect().closest('.settings__row').hidden).toBe(false);
    expect(everyInput().closest('.settings__row').hidden).toBe(true);
  });

  it('R21-3 点选项「每月」写入原生 select 并暂存', async () => {
    await openSchedule({ kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 });
    const select = scheduleSelect();
    triggerOf(select).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const menu = menuOf(select);
    const monthly = [...menu.querySelectorAll('.select-listbox__option')]
      .find((row) => row.textContent === '每月');
    monthly.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush();
    expect(select.value).toBe('monthly');
    expect(valueTextOf(select)).toBe('每月');
    expect(everyInput().closest('.settings__row').hidden).toBe(true);
    expect(document.querySelector('.settings__pending-count').textContent).toBe('有 1 项未应用');
  });

  it('R21-4 恢复文件下拉也是自绘，选项异步填好后触发器文字同步', async () => {
    mocks.listBackupFiles.mockImplementation(async () => ({
      ok: true,
      items: [{ name: 'fncal-2026-11-25.tar.gz', size: 2048 }],
    }));
    await openSchedule({ kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 });
    const select = fileSelect();
    expect(select).toBeTruthy();
    expect(select.closest('.select-listbox')).toBeTruthy();
    expect(valueTextOf(select)).toBe('fncal-2026-11-25.tar.gz');
  });

  it('R21-5 菜单内滚轮不关闭（R10 口径保留）', async () => {
    await openSchedule({ kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 });
    const select = scheduleSelect();
    triggerOf(select).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const menu = menuOf(select);
    expect(menu.hidden).toBe(false);
    menu.dispatchEvent(new Event('scroll'));
    await flush(2);
    expect(menu.hidden).toBe(false);
    window.dispatchEvent(new Event('scroll'));
    await flush(2);
    expect(menu.hidden).toBe(true);
  });

  it('R21-6 源码：两处下拉都走 enhanceSelect，不再直接返回原生 select', () => {
    expect(SRC).toContain("import { enhanceSelect } from './select-listbox.js';");
    expect(SRC.match(/enhanceSelect\(/g).length).toBeGreaterThanOrEqual(2);
    expect(SRC).toContain('scheduleKind.select.value');
    expect(SRC).toContain('fileSelectApi?.sync()');
  });
});
