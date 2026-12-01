/**
 * 0.9.34 R58（C 级）：备份列表分页 + 「加载更多」
 *
 * 断言依据：`product/0.9.34-批次口径.md` §二·R58
 *  - 前端默认取 50 条；有 `hasMore` 时底部给「加载更多」，点一次追加下一页；
 *  - 按钮在加载中禁用、加载完（hasMore=false）隐藏。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getBackupSettings: vi.fn(),
  putBackupSettings: vi.fn(async (patch) => ({ ok: true, settings: patch })),
  getBackupStatus: vi.fn(async () => ({ ok: true, status: {} })),
  listBackupFiles: vi.fn(),
  runBackup: vi.fn(async () => ({ ok: true })),
  testBackupDestination: vi.fn(async () => ({ ok: true })),
  restoreBackupFile: vi.fn(async () => ({ ok: true })),
  restoreBackupUpload: vi.fn(async () => ({ ok: true })),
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
  };
});

vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));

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

function diskSettings() {
  return {
    enabled: false,
    scope: { settings: true, calendars: false, attachments: false },
    destination: { kind: 'local' },
    schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
    retention: 5,
    encryption: { enabled: false, hasKey: false },
  };
}

function fileItems(from, count) {
  return Array.from({ length: count }, (_, i) => ({
    name: `FnCal-backup-管理员-20261126-10${String(from + i).padStart(4, '0')}-manual.tar.gz`,
    bytes: 4096,
  }));
}

function moreButton() {
  return (
    Array.from(document.querySelectorAll('button')).find(
      (node) => !node.hidden && node.textContent.trim() === '加载更多',
    ) || null
  );
}

function fileOptions() {
  const select = Array.from(document.querySelectorAll('select')).find((node) => node.getAttribute('aria-label') === '选择备份文件');
  return select ? Array.from(select.querySelectorAll('option')).map((node) => node.textContent) : [];
}

async function openAdvanced() {
  openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(), tab: 'advanced', version: '0.9.34' });
  await flush();
}

describe('0.9.34 R58 备份列表分页', () => {
  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    mocks.listBackupFiles.mockReset();
    mocks.getBackupSettings.mockImplementation(async () => ({ ok: true, settings: diskSettings() }));
    document.body.replaceChildren();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('R58-1 第一页按 limit=50、offset=0 请求', async () => {
    mocks.listBackupFiles.mockImplementation(async () => ({ ok: true, items: fileItems(0, 23), total: 23, hasMore: false }));
    await openAdvanced();
    expect(mocks.listBackupFiles).toHaveBeenCalledTimes(1);
    expect(mocks.listBackupFiles.mock.calls[0][0]).toEqual({ limit: 50, offset: 0 });
  });

  it('R58-2 23 条一次显示完，没有「加载更多」', async () => {
    mocks.listBackupFiles.mockImplementation(async () => ({ ok: true, items: fileItems(0, 23), total: 23, hasMore: false }));
    await openAdvanced();
    expect(fileOptions().length).toBe(23);
    expect(moreButton()).toBeNull();
  });

  it('R58-3 hasMore=true 时出现「加载更多」，点一次追加第二页并在取完后隐藏', async () => {
    mocks.listBackupFiles
      .mockResolvedValueOnce({ ok: true, items: fileItems(0, 50), total: 60, hasMore: true })
      .mockResolvedValueOnce({ ok: true, items: fileItems(50, 10), total: 60, hasMore: false });
    await openAdvanced();
    expect(fileOptions().length).toBe(50);
    const btn = moreButton();
    expect(btn).toBeTruthy();
    expect(btn.disabled).toBe(false);

    btn.click();
    await flush();
    expect(mocks.listBackupFiles).toHaveBeenCalledTimes(2);
    expect(mocks.listBackupFiles.mock.calls[1][0]).toEqual({ limit: 50, offset: 50 });
    expect(fileOptions().length).toBe(60);
    expect(moreButton()).toBeNull();
  });

  it('R58-4 加载中按钮禁用，连点只发一次请求', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    mocks.listBackupFiles
      .mockResolvedValueOnce({ ok: true, items: fileItems(0, 50), total: 60, hasMore: true })
      .mockImplementationOnce(async () => {
        await gate;
        return { ok: true, items: fileItems(50, 10), total: 60, hasMore: false };
      });
    await openAdvanced();
    const btn = moreButton();
    btn.click();
    await flush(2);
    const loadingBtn = moreButton();
    expect(loadingBtn).toBeTruthy();
    expect(loadingBtn.disabled).toBe(true);
    loadingBtn.click();
    await flush(2);
    expect(mocks.listBackupFiles).toHaveBeenCalledTimes(2);
    release();
    await flush();
    expect(fileOptions().length).toBe(60);
  });

  it('R58-5 第一页取失败时列表为空、不显示「加载更多」', async () => {
    mocks.listBackupFiles.mockRejectedValueOnce(new Error('boom'));
    await openAdvanced();
    expect(fileOptions()).toEqual(['没有可用的备份']);
    expect(moreButton()).toBeNull();
  });

  it('R58-6 第二页失败时保留第一页，按钮仍在、可再点', async () => {
    mocks.listBackupFiles
      .mockResolvedValueOnce({ ok: true, items: fileItems(0, 50), total: 60, hasMore: true })
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ ok: true, items: fileItems(50, 10), total: 60, hasMore: false });
    await openAdvanced();
    expect(fileOptions().length).toBe(50);
    moreButton().click();
    await flush();
    expect(fileOptions().length).toBe(50);
    const btn = moreButton();
    expect(btn).toBeTruthy();
    expect(btn.disabled).toBe(false);
    btn.click();
    await flush();
    expect(fileOptions().length).toBe(60);
    expect(moreButton()).toBeNull();
  });

  it('R58-7 不是每页都从 0 开始：第二页 offset 等于已有条数', async () => {
    mocks.listBackupFiles
      .mockResolvedValueOnce({ ok: true, items: fileItems(0, 50), total: 120, hasMore: true })
      .mockResolvedValueOnce({ ok: true, items: fileItems(50, 50), total: 120, hasMore: true })
      .mockResolvedValueOnce({ ok: true, items: fileItems(100, 20), total: 120, hasMore: false });
    await openAdvanced();
    moreButton().click();
    await flush();
    moreButton().click();
    await flush();
    expect(mocks.listBackupFiles.mock.calls.map((call) => call[0].offset)).toEqual([0, 50, 100]);
    expect(fileOptions().length).toBe(120);
    expect(moreButton()).toBeNull();
  });
});
