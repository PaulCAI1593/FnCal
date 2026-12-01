/**
 * 0.9.25 R17：NAS 文件夹选择器
 *
 * 口径：NAS 路径不再手打。只读输入框 + 「选择 NAS 文件夹」按钮，
 * 复用站点自绘 openFolderBrowser；选中写暂存 destination.root，取消不改原值。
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
  putBackupSettings: vi.fn(async (patch) => ({ ok: true, settings: { destination: patch.destination || {} } })),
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

async function openNas(destination) {
  mocks.getBackupSettings.mockImplementation(async () => ({
    ok: true,
    settings: {
      enabled: false,
      scope: { settings: true, calendars: false, attachments: false },
      destination,
      schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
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

const nasInput = () => document.querySelector('input[aria-label="NAS 文件夹路径"]');
// 附件区也有一个同名按钮（'选择 NAS 文件夹'），这里取 NAS 输入框同一行里的那个。
const pickBtn = () => nasInput() && nasInput().parentElement.querySelector('button');
const applyBtn = () => Array.from(document.querySelectorAll('button'))
  .filter((b) => b.className.includes('btn--primary') && b.textContent === '应用' && !b.disabled)
  .pop();

describe('0.9.25 R17 NAS 文件夹选择器', () => {
  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    mocks.putBackupSettings.mockClear();
    mocks.openFolderBrowser.mockReset();
    document.body.replaceChildren();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('R17-1 NAS 路径输入框只读、不可手打', async () => {
    await openNas({ kind: 'nas', root: '/vol1/备份/FnCal' });
    const input = nasInput();
    expect(input).not.toBeNull();
    expect(input.readOnly).toBe(true);
    expect(input.value).toBe('/vol1/备份/FnCal');
  });

  it('R17-2 点按钮打开站点自绘文件夹浏览器，起点是当前路径', async () => {
    await openNas({ kind: 'nas', root: '/vol1/备份/FnCal' });
    const btn = pickBtn();
    expect(btn).toBeTruthy();
    btn.click();
    await flush();
    expect(mocks.openFolderBrowser).toHaveBeenCalledTimes(1);
    const opts = mocks.openFolderBrowser.mock.calls[0][0];
    expect(opts.mode).toBe('pick');
    expect(opts.path).toBe('/vol1/备份/FnCal');
    expect(typeof opts.onPick).toBe('function');
  });

  it('R17-3 选中写暂存，点「应用」提交 destination.root', async () => {
    await openNas({ kind: 'nas', root: '/vol1/备份/FnCal' });
    pickBtn().click();
    await flush();
    const opts = mocks.openFolderBrowser.mock.calls[0][0];
    opts.onPick('/vol9/新位置/FnCal');
    await flush();
    expect(nasInput().value).toBe('/vol9/新位置/FnCal');
    expect((document.querySelector('.settings__pending-count') || {}).textContent).toBe('有 1 项未应用');
    const btn = applyBtn();
    expect(btn).toBeTruthy();
    btn.click();
    await flush();
    expect(mocks.putBackupSettings).toHaveBeenCalled();
    const patch = mocks.putBackupSettings.mock.calls.at(-1)[0];
    expect(patch.destination.kind).toBe('nas');
    expect(patch.destination.root).toBe('/vol9/新位置/FnCal');
    expect(patch.destination.path).toBeUndefined();
  });

  it('R17-4 取消（不回调 onPick）不改原值、不产生暂存项', async () => {
    await openNas({ kind: 'nas', root: '/vol1/备份/FnCal' });
    pickBtn().click();
    await flush();
    expect(nasInput().value).toBe('/vol1/备份/FnCal');
    expect((document.querySelector('.settings__pending-count') || {}).textContent || '').not.toBe('有 1 项未应用');
  });

  it('R17-6 选中后点「测试写入」用新路径（暂存生效）', async () => {
    await openNas({ kind: 'nas', root: '/vol1/备份/FnCal' });
    pickBtn().click();
    await flush();
    mocks.openFolderBrowser.mock.calls[0][0].onPick('/vol9/新位置/FnCal');
    await flush();
    // 0.9.26 R26：按钮文案由「测试」改为「测试写入」，三态由共用件 probe-button.js 负责。
    // 0.9.26 R30：附件区也有一个同名的「测试写入」，只在备份节内取，避免取到附件那个。
    const destSection = nasInput().closest('.settings__section');
    const testBtn = Array.from(destSection.querySelectorAll('button')).find((b) => b.textContent === '测试写入');
    expect(testBtn).toBeTruthy();
    testBtn.click();
    await flush();
    expect(mocks.testBackupDestination).toHaveBeenCalledTimes(1);
    const dest = mocks.testBackupDestination.mock.calls[0][0];
    expect(dest.kind).toBe('nas');
    expect(dest.root).toBe('/vol9/新位置/FnCal');
  });

  it('R17-5 源码不再给 NAS 输入框挂 change 提交，改走 openFolderBrowser', () => {
    expect(SRC).toContain("import { openFolderBrowser } from './folder-browser.js';");
    expect(SRC).toContain("class: 'folder-field__row' }, [nasPathInput, nasPathPick]");
    expect(SRC).not.toContain('ariaLabel: t(\'settings.advanced.backup.dest.nasPath\'),');
  });
});
