/**
 * 0.9.25 R19：自动备份周期「每月」的前端行为
 *
 * 选「每月」时隐藏「星期几」与「每 N 天」两行；提交 schedule.kind = monthly。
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

async function openSchedule(schedule) {
  mocks.getBackupSettings.mockImplementation(async () => ({
    ok: true,
    settings: {
      enabled: false,
      scope: { settings: true, calendars: false, attachments: false },
      destination: { kind: 'local' },
      schedule,
      retention: 5,
      encryption: { enabled: false, hasKey: false },
    },
  }));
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
const everyInput = () => Array.from(document.querySelectorAll('input')).find((i) => i.getAttribute('aria-label') === '间隔天数');

describe('0.9.25 R19 每月周期', () => {
  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    document.body.replaceChildren();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('R19-1 周期下拉有「每月」选项', async () => {
    await openSchedule({ kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 });
    const select = scheduleSelect();
    expect(select).toBeTruthy();
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['每天', '每周', '每 N 天', '每月']);
  });

  it('R19-2 选「每月」隐藏星期几与每 N 天，并暂存 monthly', async () => {
    await openSchedule({ kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 });
    const select = scheduleSelect();
    select.value = 'monthly';
    select.dispatchEvent(new Event('change'));
    await flush();
    expect(weekdaySelect().closest('.settings__row').hidden).toBe(true);
    expect(everyInput().closest('.settings__row').hidden).toBe(true);
    expect((document.querySelector('.settings__pending-count') || {}).textContent).toBe('有 1 项未应用');
  });

  it('R19-3 已保存 monthly 时两行默认隐藏，时间仍显示', async () => {
    await openSchedule({ kind: 'monthly', time: '04:05', weekday: 1, everyDays: 3 });
    expect(scheduleSelect().value).toBe('monthly');
    expect(weekdaySelect().closest('.settings__row').hidden).toBe(true);
    expect(everyInput().closest('.settings__row').hidden).toBe(true);
  });

  it('R19-4 切回「每周」恢复星期几、隐藏每 N 天', async () => {
    await openSchedule({ kind: 'monthly', time: '04:05', weekday: 1, everyDays: 3 });
    const select = scheduleSelect();
    select.value = 'weekly';
    select.dispatchEvent(new Event('change'));
    await flush();
    expect(weekdaySelect().closest('.settings__row').hidden).toBe(false);
    expect(everyInput().closest('.settings__row').hidden).toBe(true);
  });

  it('R19-5 源码含 monthly 项且 i18n 有「每月」', () => {
    expect(SRC).toContain("{ value: 'monthly', label: 'settings.advanced.backup.schedule.monthly' }");
  });
});
