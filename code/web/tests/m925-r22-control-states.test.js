/**
 * 0.9.25 R22：控件状态矩阵的三个必测场景
 *
 * 1) 空下拉：显示「无可选项」并禁用；选项填好后恢复可点。
 * 2) 禁用点击无效：禁用按钮点击不触发处理器（备份运行中不重复提交）。
 * 3) 键盘完成一次选择：自绘 listbox 的 ArrowDown/Enter 路径。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { el } from '../src/js/dom.js';
import { enhanceSelect } from '../src/js/select-listbox.js';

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

describe('0.9.25 R22 控件状态', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    mocks.getBackupSettings.mockReset();
  });

  it('R22-1 空下拉显示「无可选项」并禁用，填好选项后恢复', () => {
    const select = el('select', { class: 'input', 'aria-label': '测试空下拉' });
    const api = enhanceSelect(select);
    document.body.append(api.wrapper);
    const trigger = api.wrapper.querySelector('.select-listbox__trigger');
    expect(api.wrapper.querySelector('.select-listbox__value').textContent).toBe('无可选项');
    expect(trigger.disabled).toBe(true);
    expect(trigger.getAttribute('aria-disabled')).toBe('true');

    select.append(el('option', { value: 'a', text: '甲' }));
    select.value = 'a';
    api.sync();
    expect(api.wrapper.querySelector('.select-listbox__value').textContent).toBe('甲');
    expect(trigger.disabled).toBe(false);
    expect(trigger.getAttribute('aria-disabled')).toBe('false');
  });

  it('R22-2 禁用按钮点击不触发处理器（备份运行中不重复提交）', async () => {
    mocks.getBackupSettings.mockImplementation(async () => ({
      ok: true,
      settings: {
        enabled: true,
        scope: { settings: true, calendars: false, attachments: false },
        destination: { kind: 'local' },
        schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
        retention: 5,
        encryption: { enabled: false, hasKey: false },
      },
    }));
    mocks.getBackupStatus.mockImplementation(async () => ({ ok: true, status: { running: true } }));
    openAccountDialog({
      user: { username: 'admin', role: 'admin' },
      store: {
        getSettings: () => ({ ...DEFAULT_SETTINGS }),
        saveSettings: async () => {},
        getCalendars: () => [],
        getCalendar: () => null,
        isCalendarVisible: () => true,
        updateCalendar: vi.fn(async () => ({ ok: true })),
        refreshCalendars: async () => [],
      },
      tab: 'advanced',
      version: '0.9.25',
    });
    await flush();
    const runButton = [...document.querySelectorAll('button')]
      .find((b) => b.textContent === '立即备份');
    expect(runButton).toBeTruthy();
    expect(runButton.disabled).toBe(true);
    runButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush(2);
    expect(mocks.runBackup).not.toHaveBeenCalled();
  });

  it('R22-3 键盘完成一次选择：ArrowDown 打开、ArrowDown 移动、Enter 选中', () => {
    const select = el('select', { class: 'input', 'aria-label': '键盘下拉' });
    select.append(el('option', { value: 'a', text: '甲', selected: true }));
    select.append(el('option', { value: 'b', text: '乙' }));
    let changes = 0;
    select.addEventListener('change', () => { changes += 1; });
    const api = enhanceSelect(select);
    document.body.append(api.wrapper);
    const trigger = api.wrapper.querySelector('.select-listbox__trigger');
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    const menu = document.querySelector(`[id="${trigger.getAttribute('aria-controls')}"]`);
    expect(menu.hidden).toBe(false);
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(select.value).toBe('b');
    expect(changes).toBe(1);
    expect(api.wrapper.querySelector('.select-listbox__value').textContent).toBe('乙');
  });

  it('R22-4 数字框都有 min/max/step（备份行与重复规则）', () => {
    expect(SRC).toContain('min: 2,\n    max: 365,\n    step: 1,');
    expect(SRC).toContain('min: 1,\n    max: 100,\n    step: 1,');
    const recur = readFileSync(join(here, '../src/js/recurrence-dialog.js'), 'utf8');
    expect(recur.match(/min: '1',\n    max: '999',\n    step: '1'/g).length).toBe(2);
  });
});
