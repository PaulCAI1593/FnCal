/**
 * 0.9.26 R25：自动备份「每月」可指定日期
 *
 * 选「每月」时显示「日期」数字框（1–31），默认用已有值或保存当天的日号；
 * 切到其它周期只隐藏，值保留在暂存里；越界输入夹到 1–31。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(here, '../src/js/backup-settings.js'), 'utf8');
const I18N = readFileSync(join(here, '../src/i18n/zh-CN.js'), 'utf8');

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

async function openSchedule(schedule, updatedAt) {
  mocks.getBackupSettings.mockImplementation(async () => ({
    ok: true,
    settings: {
      enabled: false,
      scope: { settings: true, calendars: false, attachments: false },
      destination: { kind: 'local' },
      schedule,
      retention: 5,
      encryption: { enabled: false, hasKey: false },
      updatedAt: updatedAt || null,
    },
  }));
  openAccountDialog({
    user: { username: 'admin', role: 'admin' },
    store: makeStore(),
    tab: 'advanced',
    version: '0.9.26',
  });
  await flush();
}

const scheduleSelect = () => Array.from(document.querySelectorAll('select'))
  .find((s) => Array.from(s.options).some((o) => o.textContent === '每月'));
const dayInput = () => Array.from(document.querySelectorAll('input'))
  .find((i) => i.getAttribute('aria-label') === '日期');
const dayRow = () => dayInput().closest('.settings__row');
const applyButton = () => Array.from(document.querySelectorAll('button'))
  .find((b) => b.textContent === '应用');

// 锚日按浏览器本地时区取日号；用本地时间构造，避免测试时区影响预期。
const at = (y, m, d) => new Date(y, m - 1, d, 10, 0).toISOString();

const pick = (select, value) => {
  select.value = value;
  select.dispatchEvent(new Event('change'));
};

describe('0.9.26 R25 每月日期', () => {
  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    mocks.putBackupSettings.mockClear();
    document.body.replaceChildren();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('R25-1 已保存 monthly + dayOfMonth 时显示该日期', async () => {
    await openSchedule({ kind: 'monthly', time: '03:30', weekday: 1, everyDays: 3, dayOfMonth: 5 });
    expect(dayRow().hidden).toBe(false);
    expect(dayInput().value).toBe('5');
  });

  it('R25-2 日期框是 .input--number，min=1 max=31 step=1', async () => {
    await openSchedule({ kind: 'monthly', time: '03:30', weekday: 1, everyDays: 3, dayOfMonth: 5 });
    const input = dayInput();
    expect(input.classList.contains('input--number')).toBe(true);
    expect(input.getAttribute('min')).toBe('1');
    expect(input.getAttribute('max')).toBe('31');
    expect(input.getAttribute('step')).toBe('1');
  });

  it('R25-3 老配置（无 dayOfMonth）回显锚日：updatedAt 的日号', async () => {
    await openSchedule({ kind: 'monthly', time: '03:30', weekday: 1, everyDays: 3 }, at(2026, 1, 31));
    expect(dayRow().hidden).toBe(false);
    expect(dayInput().value).toBe('31');
  });

  it('R25-4 其它周期隐藏日期行', async () => {
    await openSchedule({ kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 });
    expect(dayRow().hidden).toBe(true);
    expect(dayInput().value).toBeTruthy();
  });

  it('R25-5 切到「每月」显示日期并暂存 dayOfMonth', async () => {
    await openSchedule({ kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 }, at(2026, 1, 12));
    pick(scheduleSelect(), 'monthly');
    await flush();
    expect(dayRow().hidden).toBe(false);
    expect(dayInput().value).toBe('12');
    await applyButton().click();
    await flush();
    const patch = mocks.putBackupSettings.mock.calls.at(-1)[0];
    expect(patch.schedule.dayOfMonth).toBe(12);
  });

  it('R25-6 切回其它周期隐藏，但值保留', async () => {
    await openSchedule({ kind: 'monthly', time: '03:30', weekday: 1, everyDays: 3, dayOfMonth: 5 });
    pick(scheduleSelect(), 'daily');
    await flush();
    expect(dayRow().hidden).toBe(true);
    expect(dayInput().value).toBe('5');
  });

  it('R25-7 越界输入夹到 1–31', async () => {
    await openSchedule({ kind: 'monthly', time: '03:30', weekday: 1, everyDays: 3, dayOfMonth: 5 });
    const input = dayInput();
    input.value = '45';
    input.dispatchEvent(new Event('change'));
    await flush();
    expect(input.value).toBe('31');
    input.value = '0';
    input.dispatchEvent(new Event('change'));
    await flush();
    expect(input.value).toBe('1');
  });

  it('R25-8 文案键与实现存在', () => {
    expect(SRC).toContain('settings.advanced.backup.schedule.dayLabel');
    expect(SRC).toContain('dayOfMonth');
    expect(I18N).toContain("'settings.advanced.backup.schedule.dayLabel': '日期'");
  });
});
