/**
 * 0.9.9 P1：高级页的实例级附件设置必须点「应用」才写盘。
 *
 * 覆盖派单验收 1/2/3/5：
 *  1. 改值后出现「有 N 项未应用」且「应用」可用；
 *  2. 不点应用直接关弹窗 → 未应用离开确认；
 *  3. 点应用只提交一次，成功后计数清零、按钮禁用；
 *  5. 改值不写盘（putInstanceAttachmentSettings 未被调用）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getInstanceAttachmentSettings: vi.fn(),
  putInstanceAttachmentSettings: vi.fn(),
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
  getBackupSettings: vi.fn(async () => ({
    ok: true,
    values: { enabled: false, scope: {}, destination: { kind: 'local' } },
    canEdit: true,
    files: [],
    status: null,
  })),
  getBackupStatus: vi.fn(async () => ({ ok: true, status: null })),
  listBackupFiles: vi.fn(async () => ({ ok: true, files: [] })),
  testAttachmentStorage: vi.fn(async () => ({ ok: true, writable: true })),
  toast: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
    getAttachmentUsage: mocks.getAttachmentUsage,
    getBackupSettings: mocks.getBackupSettings,
    getBackupStatus: mocks.getBackupStatus,
    listBackupFiles: mocks.listBackupFiles,
    testAttachmentStorage: mocks.testAttachmentStorage,
  };
});

vi.mock('../src/js/toast.js', () => ({ toast: mocks.toast }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');

const flush = async (times = 3) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const INSTANCE_VALUES = {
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

describe('0.9.9 P1 高级设置应用化', () => {
  beforeEach(() => {
    mocks.putInstanceAttachmentSettings.mockReset();
    mocks.putInstanceAttachmentSettings.mockImplementation(async (patch) => ({
      ok: true,
      canEdit: true,
      values: { ...INSTANCE_VALUES, ...patch },
    }));
    mocks.getInstanceAttachmentSettings.mockReset();
    mocks.getInstanceAttachmentSettings.mockImplementation(async () => ({
      ok: true,
      canEdit: true,
      values: { ...INSTANCE_VALUES },
    }));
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
      version: '0.9.9',
    });
    await flush();
    return handle;
  }

  function toggleQuota(root, checked) {
    const input = root.querySelector('.attachment-quota input[role="switch"]');
    expect(input).toBeTruthy();
    input.checked = checked;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input;
  }

  it('改值只进暂存，不写盘，并显示未应用计数', async () => {
    await openAdvanced();
    const root = document.body;
    toggleQuota(root, true);
    await flush();

    expect(mocks.putInstanceAttachmentSettings).not.toHaveBeenCalled();
    const count = root.querySelector('.settings__pending-count');
    expect(count.hidden).toBe(false);
    expect(count.textContent).toContain('1');
    const apply = buttonByText(root, '应用');
    expect(apply).toBeTruthy();
    expect(apply.disabled).toBe(false);
  });

  it('点应用只提交一次，成功后计数清零、按钮禁用', async () => {
    await openAdvanced();
    const root = document.body;
    toggleQuota(root, true);
    await flush();

    buttonByText(root, '应用').click();
    await flush();

    expect(mocks.putInstanceAttachmentSettings).toHaveBeenCalledTimes(1);
    expect(mocks.putInstanceAttachmentSettings.mock.calls[0][0]).toEqual({ attachmentUserQuotaEnabled: true });
    // 应用后按既有口径「应用并关闭」：面板收起、未应用确认不弹。
    expect(root.querySelector('.settings__pending-count')).toBeNull();
    expect(root.querySelector('.settings-confirm')).toBeNull();
    expect(root.querySelector('.settings-modal')).toBeNull();
  });

  it('不点应用直接关弹窗会出未应用确认，放弃后仍不写盘', async () => {
    await openAdvanced();
    const root = document.body;
    toggleQuota(root, true);
    await flush();

    // 走「取消」按钮：它经过 requestClose，带未应用确认。
    buttonByText(root, '取消').click();
    await flush();
    const confirm = root.querySelector('.settings-confirm');
    expect(confirm).toBeTruthy();
    buttonByText(confirm, '放弃并关闭').click();
    await flush();

    expect(mocks.putInstanceAttachmentSettings).not.toHaveBeenCalled();
    expect(root.querySelector('.settings-modal')).toBeNull();
  });
});
