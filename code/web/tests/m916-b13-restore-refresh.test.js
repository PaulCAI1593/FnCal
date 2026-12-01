/**
 * 0.9.16 B13：恢复成功后立即刷新（派单 m01933）。
 *
 * 断言：
 *  1. 列表选文件恢复成功 → 调用统一重载入口 `window.__fncalReloadData`；
 *  2. 上传包恢复成功 → 同样调用；
 *  3. 恢复失败 → 不调用重载，也不整页刷新；
 *  4. 没有统一入口时退回 `window.location.reload()`。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getBackupSettings: vi.fn(),
  putBackupSettings: vi.fn(),
  getBackupStatus: vi.fn(async () => ({ ok: true, status: {} })),
  listBackupFiles: vi.fn(),
  runBackup: vi.fn(async () => ({ ok: true })),
  testBackupDestination: vi.fn(async () => ({ ok: true })),
  restoreBackupFile: vi.fn(),
  restoreBackupUpload: vi.fn(),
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

vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = async (times = 6) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const DISK_SETTINGS = {
  enabled: false,
  scope: { settings: true, calendars: true, attachments: false },
  destination: { kind: 'local' },
  schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
  retention: 5,
  encryption: { enabled: false },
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

async function openAdvanced() {
  const handle = openAccountDialog({
    user: { username: 'admin', role: 'admin' },
    store: makeStore(),
    tab: 'advanced',
    version: '0.9.16',
  });
  await flush();
  return handle;
}

function restoreButton() {
  return Array.from(document.querySelectorAll('button')).find((node) => node.textContent.trim() === '开始恢复') || null;
}

function fileSelect() {
  const select = Array.from(document.querySelectorAll('select')).find((node) => node.getAttribute('aria-label') === '选择备份文件');
  return select || document.querySelector('select.input.select');
}

describe('0.9.16 B13 恢复完成立即刷新', () => {
  let reloadSpy;

  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    mocks.getBackupSettings.mockImplementation(async () => ({
      ok: true,
      settings: JSON.parse(JSON.stringify(DISK_SETTINGS)),
    }));
    mocks.listBackupFiles.mockReset();
    mocks.listBackupFiles.mockImplementation(async () => ({
      ok: true,
      items: [{ name: 'FnCal-backup-paul-20260101-010101-manual.tar.gz', bytes: 1024, mtimeMs: 1 }],
    }));
    mocks.restoreBackupFile.mockReset();
    mocks.restoreBackupFile.mockImplementation(async () => ({ ok: true }));
    mocks.restoreBackupUpload.mockReset();
    mocks.restoreBackupUpload.mockImplementation(async () => ({ ok: true }));
    mocks.toast.mockReset();

    reloadSpy = vi.fn(async () => {});
    window.__fncalReloadData = reloadSpy;
    document.body.replaceChildren();
  });

  afterEach(() => {
    delete window.__fncalReloadData;
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it('列表选文件恢复成功 → 调用统一重载入口', async () => {
    await openAdvanced();
    const select = fileSelect();
    expect(select).toBeTruthy();
    select.value = 'FnCal-backup-paul-20260101-010101-manual.tar.gz';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    const btn = restoreButton();
    expect(btn).toBeTruthy();
    btn.click();
    await flush(10);
    expect(mocks.restoreBackupFile).toHaveBeenCalledTimes(1);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it('上传包恢复成功 → 也调用统一重载入口', async () => {
    await openAdvanced();
    const input = document.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    const file = new File([new Uint8Array([1, 2, 3])], 'backup.tar.gz', { type: 'application/gzip' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    const btn = restoreButton();
    expect(btn).toBeTruthy();
    btn.click();
    await flush(10);
    expect(mocks.restoreBackupUpload).toHaveBeenCalledTimes(1);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it('恢复失败 → 不重载、不整页刷新', async () => {
    mocks.restoreBackupFile.mockImplementation(async () => {
      throw new Error('恢复失败示例');
    });
    const reloadPage = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', { value: { reload: reloadPage }, configurable: true });
    try {
      await openAdvanced();
      const select = fileSelect();
      select.value = 'FnCal-backup-paul-20260101-010101-manual.tar.gz';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();
      restoreButton().click();
      await flush(10);
      expect(mocks.restoreBackupFile).toHaveBeenCalledTimes(1);
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(reloadPage).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'location', { value: original, configurable: true });
    }
  });

  it('没有统一入口时退回整页刷新', async () => {
    delete window.__fncalReloadData;
    const reloadPage = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', { value: { reload: reloadPage }, configurable: true });
    try {
      await openAdvanced();
      const select = fileSelect();
      select.value = 'FnCal-backup-paul-20260101-010101-manual.tar.gz';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();
      restoreButton().click();
      await flush(10);
      expect(mocks.restoreBackupFile).toHaveBeenCalledTimes(1);
      expect(reloadPage).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'location', { value: original, configurable: true });
    }
  });

  // 0.9.16 B13（派单 m01933）：统一重载入口要重拉事件/日历（store.load）与标签（store.loadTags），
  // 再重渲染；缺任何一项都不算「重拉标签」。
  it('统一重载入口重拉事件、日历、标签并重渲染', async () => {
    const fs = await vi.importActual('node:fs');
    const path = await vi.importActual('node:path');
    const file = path.resolve(__dirname, '../src/js/app.js');
    const source = fs.readFileSync(file, 'utf8');
    const from = source.indexOf('async function reloadData()');
    expect(from).toBeGreaterThan(-1);
    const body = source.slice(from, source.indexOf('\n  }', from));
    expect(body).toContain('store.load()');
    expect(body).toContain('store.loadTags()');
    expect(body).toContain('render()');
  });
});
