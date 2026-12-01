/**
 * 0.9.25 R18：NAS 备份路径字段错位（前端写 `path`、服务端只读 `root`）
 *
 * 现象：填了真实绝对路径保存后仍报「NAS 文件夹必须是绝对路径」。
 * 修法：前端提交 `destination.root`；回显读 `root || path`（兼容 0.9.24 及更早的盘上数据）。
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
const applyBtn = () => Array.from(document.querySelectorAll('button'))
  .filter((b) => b.className.includes('btn--primary') && b.textContent === '应用' && !b.disabled)
  .pop();

describe('0.9.25 R18 NAS 路径 root/path', () => {
  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    mocks.openFolderBrowser.mockReset();
    mocks.putBackupSettings.mockClear();
    document.body.replaceChildren();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('R18-1 服务端存的 root 能回显', async () => {
    await openNas({ kind: 'nas', root: '/vol1/备份/FnCal' });
    expect(nasInput()).not.toBeNull();
    expect(nasInput().value).toBe('/vol1/备份/FnCal');
  });

  it('R18-2 旧数据只有 path 也能回显', async () => {
    await openNas({ kind: 'nas', path: '/vol2/old/FnCal' });
    expect(nasInput().value).toBe('/vol2/old/FnCal');
  });

  it('R18-3 提交时发 root、不发 path，应用后写到接口', async () => {
    await openNas({ kind: 'nas', root: '/vol1/备份/FnCal' });
    // 0.9.25 R17 起 NAS 路径只读，改值只能走文件夹选择器。
    const pick = nasInput().parentElement.querySelector('button');
    pick.click();
    await flush();
    mocks.openFolderBrowser.mock.calls[0][0].onPick('/vol1/新备份/FnCal');
    await flush();
    const pendingText = (document.querySelector('.settings__pending-count') || {}).textContent || '';
    expect(pendingText).toBe('有 1 项未应用');
    const btn = applyBtn();
    expect(btn).toBeTruthy();
    btn.click();
    await flush();
    expect(mocks.putBackupSettings).toHaveBeenCalled();
    const patch = mocks.putBackupSettings.mock.calls.at(-1)[0];
    expect(patch.destination.kind).toBe('nas');
    expect(patch.destination.root).toBe('/vol1/新备份/FnCal');
    expect(patch.destination.path).toBeUndefined();
  });

  it('R18-4 源码出口统一 root、读入口兼容 path', () => {
    // 出口：只写 root（R17 后由文件夹选择器 onPick 提交）
    expect(SRC).toContain("kind: 'nas', root }");
    expect(SRC).not.toContain("kind: 'nas', path");
    // 旧数据回显仍兼容 path
    expect(SRC).toContain("nasPathInput.value = dest.root || dest.path || ''");
    expect(SRC).not.toContain("nasPathInput.value = dest.path || ''");
  });
});
