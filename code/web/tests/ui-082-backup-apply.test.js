/**
 * 0.9.12 P9：备份节的值型设置必须点「应用」才写盘。
 *
 * 覆盖派单验收 1/2/3/4/5：
 *  1. 改值后出现「有 N 项未应用」且「应用」可用；
 *  2. 不点应用直接关弹窗 → 未应用离开确认，放弃后仍不写盘；
 *  3. 点应用只提交一次，成功后计数清零；
 *  4. 关加密后不点应用直接「立即备份」→ 备份照发，但设置未写盘（暂存未落库）；
 *  5. 值型路径不再即时调用 putBackupSettings。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getBackupSettings: vi.fn(),
  putBackupSettings: vi.fn(),
  getBackupStatus: vi.fn(async () => ({ ok: true, status: {} })),
  listBackupFiles: vi.fn(async () => ({ ok: true, items: [] })),
  runBackup: vi.fn(async () => ({ ok: true })),
  testBackupDestination: vi.fn(async () => ({ ok: true })),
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
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
    getAttachmentUsage: mocks.getAttachmentUsage,
  };
});

vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = async (times = 4) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const DISK_SETTINGS = {
  enabled: false,
  scope: { settings: true, calendars: true, attachments: false },
  destination: { kind: 'local' },
  schedule: { kind: 'daily', time: '03:30', weekday: 1, everyDays: 3 },
  retention: 5,
  encryption: { enabled: true, hasKey: true },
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

function buttonByText(root, text) {
  return Array.from(root.querySelectorAll('button')).find((node) => node.textContent.trim() === text) || null;
}

function pendingCountNode(root) {
  return root.querySelector('.settings__pending-count');
}

describe('0.9.12 P9 备份节应用化', () => {
  beforeEach(() => {
    mocks.getBackupSettings.mockReset();
    mocks.getBackupSettings.mockImplementation(async () => ({
      ok: true,
      settings: JSON.parse(JSON.stringify(DISK_SETTINGS)),
    }));
    mocks.putBackupSettings.mockReset();
    mocks.putBackupSettings.mockImplementation(async (patch) => ({
      ok: true,
      settings: { ...JSON.parse(JSON.stringify(DISK_SETTINGS)), ...patch },
    }));
    mocks.runBackup.mockReset();
    mocks.toast.mockReset();
    document.body.replaceChildren();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  async function openAdvanced() {
    const handle = openAccountDialog({
      user: { username: 'admin', role: 'admin' },
      store: makeStore(),
      tab: 'advanced',
      version: '0.9.12',
    });
    await flush();
    return handle;
  }

  function setRetention(root, value) {
    const input = root.querySelector('input[aria-label="保留数量"]');
    expect(input).toBeTruthy();
    input.value = String(value);
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input;
  }

  it('改保留份数只进暂存，不写盘，显示未应用计数', async () => {
    await openAdvanced();
    setRetention(document.body, 6);
    await flush();

    expect(mocks.putBackupSettings).not.toHaveBeenCalled();
    const count = pendingCountNode(document.body);
    expect(count).toBeTruthy();
    expect(count.hidden).toBe(false);
    expect(count.textContent).toContain('1');
    const apply = buttonByText(document.body, '应用');
    expect(apply).toBeTruthy();
    expect(apply.disabled).toBe(false);
  });

  it('点应用只提交一次，成功后计数清零', async () => {
    await openAdvanced();
    setRetention(document.body, 6);
    await flush();

    buttonByText(document.body, '应用').click();
    await flush();

    expect(mocks.putBackupSettings).toHaveBeenCalledTimes(1);
    expect(mocks.putBackupSettings.mock.calls[0][0]).toEqual({ retention: 6 });
    expect(document.body.querySelector('.settings-modal')).toBeNull();
  });

  it('不点应用直接关闭 → 未应用确认；放弃后仍不写盘', async () => {
    await openAdvanced();
    setRetention(document.body, 6);
    await flush();

    buttonByText(document.body, '取消').click();
    await flush();
    const confirm = document.body.querySelector('.settings-confirm');
    expect(confirm).toBeTruthy();
    buttonByText(confirm, '放弃并关闭').click();
    await flush();

    expect(mocks.putBackupSettings).not.toHaveBeenCalled();
    expect(document.body.querySelector('.settings-modal')).toBeNull();
  });

  it('改回原值后计数归零', async () => {
    await openAdvanced();
    setRetention(document.body, 6);
    await flush();
    expect(pendingCountNode(document.body).hidden).toBe(false);

    setRetention(document.body, 5);
    await flush();
    expect(pendingCountNode(document.body).hidden).toBe(true);
  });

  it('关加密后不点应用直接「立即备份」：备份照发，设置不写盘', async () => {
    await openAdvanced();
    const toggle = document.body.querySelector('input[type="checkbox"][aria-label], .settings__section input[type="checkbox"]');
    expect(toggle).toBeTruthy();
    // 0.9.16（B2）：加密开关从 .settings__checkbox 行改成设置网格开关行（标签仍走 .settings__label）。
    const encRow = Array.from(document.body.querySelectorAll('.settings__row')).find((row) =>
      (row.querySelector('.settings__label')?.textContent || '').includes('启用备份加密'),
    );
    expect(encRow).toBeTruthy();
    const encToggle = encRow.querySelector('input[type="checkbox"]');
    encToggle.checked = false;
    encToggle.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(pendingCountNode(document.body).hidden).toBe(false);
    expect(document.body.textContent).toContain('已暂存，点「应用」后生效');

    buttonByText(document.body, '立即备份').click();
    await flush();

    expect(mocks.runBackup).toHaveBeenCalledTimes(1);
    expect(mocks.putBackupSettings).not.toHaveBeenCalled();
  });

  it('有暂存时「立即备份」旁提示按已保存设置运行（P12-a）', async () => {
    await openAdvanced();
    // 0.9.14（规格2裁定 §7）：退役 settings__run-pending 类，改按文案定位同一行提示。
    const hint = () => [...document.body.querySelectorAll('.settings__hint')]
      .find((node) => node.textContent === '有未应用的修改，本次备份按已保存设置运行') || null;
    expect(hint()).toBeTruthy();
    expect(hint().hidden).toBe(true);

    setRetention(document.body, 6);
    await flush();
    expect(hint().hidden).toBe(false);
    expect(hint().textContent).toBe('有未应用的修改，本次备份按已保存设置运行');

    buttonByText(document.body, '应用').click();
    await flush();
    expect(hint() === null || hint().hidden === true).toBe(true);
  });

  it('备份节不再有即时 putBackupSettings 调用点（源码静态断言）', async () => {
    const fs = await vi.importActual('node:fs');
    const path = await vi.importActual('node:path');
    const file = path.resolve(__dirname, '../src/js/backup-settings.js');
    const source = fs.readFileSync(file, 'utf8');
    const calls = source.match(/putBackupSettings/g) || [];
    // 一处 import、一处 applyStaged 内调用；值型 commit() 不得再直接写盘。
    expect(calls.length).toBe(2);
    const commitBody = source.slice(source.indexOf('function commit(patch)'), source.indexOf('function pendingCount()'));
    expect(commitBody).not.toContain('putBackupSettings');
  });
});
