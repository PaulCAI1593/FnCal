/**
 * 0.9.19 O2（口径 §O2）：授权状态只有一条判定，不再自相矛盾。
 *
 * 症状：设置→附件同一页显示
 *   「权限检测不可用；保存失败时请到 fnOS 应用设置 →「可访问的文件」授权后重启 FnCal。」
 *   「fnOS 授权：已开启 · 授权根 2 个 · 当前生效 2 个」
 * 原因：前者来自 test-storage 的 ACL 读回，后者只来自启动快照，前端各算一次。
 *
 * 口径：服务端 `/api/v1/folders/roots` 与 `/test-storage` 返回同一个
 * `permission`（ok / unknown / disabled）；前端只按它渲染那一行。
 *   - unknown  → 只一条「权限检测不可用」+ 可执行动作，不得出现「已开启」；
 *   - ok       → 只一条「已开启」，点测试不再补第二条「未确认」；
 *   - 无 permission 字段（旧服务端）→ 退回 authorisationEnabled（兼容）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAttachmentUsage: vi.fn(),
  getInstanceAttachmentSettings: vi.fn(),
  putInstanceAttachmentSettings: vi.fn(),
  listFolderRoots: vi.fn(),
  testAttachmentStorage: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getAttachmentUsage: mocks.getAttachmentUsage,
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
    listFolderRoots: mocks.listFolderRoots,
    testAttachmentStorage: mocks.testAttachmentStorage,
  };
});
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));

const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');
const { t } = await import('../src/i18n/index.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 8; i += 1) await flush();
};
const UNKNOWN = () => t('settings.attachmentStorage.testUnknown');
const hints = () => [...document.querySelectorAll('.settings__hint')].map((node) => node.textContent).filter(Boolean);
// 0.9.22 R8 起不再用内部状态词「未确认」，按新句前缀计数。
const countUnknown = () => hints().filter((text) => text.includes(UNKNOWN().slice(0, 8))).length;
const rootsNode = () => document.querySelector('.settings__hint[data-state="unknown"], .settings__hint[data-state="ok"], .settings__hint[data-state="warn"]');

const SETTINGS = {
  attachmentStorage: 'library',
  attachmentRoot: '/vol1/1000/Photo',
  attachmentEventLimitMB: 40,
  attachmentFileLimitEnabled: true,
  attachmentFileLimitMB: 20,
  attachmentUserQuotaEnabled: false,
  attachmentUserQuotaGB: 5,
  minMB: 1,
  maxMB: 10240,
  userQuotaMinGB: 0.001,
  userQuotaMaxGB: 10240,
};

function makeStore() {
  const state = { ...DEFAULT_SETTINGS };
  return {
    getSettings: () => ({ ...state }),
    saveSettings: async (patch) => Object.assign(state, patch),
    getCalendars: () => [{ id: 'default', displayName: '我的日历', type: 'vevent', color: '#3272d9' }],
    getCalendar: (id) => (id === 'default' ? { id: 'default', displayName: '我的日历' } : null),
    isCalendarVisible: () => true,
    updateCalendar: vi.fn(async () => ({ ok: true })),
    refreshCalendars: async () => [],
  };
}

const ROOTS_OK = {
  ok: true,
  authorisationEnabled: true,
  authorised: [{ path: '/vol1/1000/A' }, { path: '/vol2/1000/B' }],
  roots: [{ path: '/vol1/1000/A' }, { path: '/vol2/1000/B' }],
  permission: { state: 'ok', degraded: false, reason: '', checked: 2 },
};
const ROOTS_UNKNOWN = {
  ...ROOTS_OK,
  permission: { state: 'unknown', degraded: true, reason: '开放 API socket 不存在', checked: 2 },
};

describe('0.9.19 O2 设置→附件：授权状态同源', () => {
  let opened = null;

  beforeEach(() => {
    document.body.replaceChildren();
    document.head.replaceChildren();
    localStorage.clear();
    mocks.getAttachmentUsage.mockResolvedValue({ ok: true, bytes: 0, thumbnailBytes: 0, quota: null });
    mocks.getInstanceAttachmentSettings.mockResolvedValue({ values: { ...SETTINGS }, canEdit: true });
    mocks.putInstanceAttachmentSettings.mockResolvedValue({ values: { ...SETTINGS }, canEdit: true });
  });
  afterEach(() => {
    if (opened) opened.close();
    opened = null;
    document.body.replaceChildren();
  });

  function open() {
    opened = openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(), tab: 'general' });
    return settle();
  }

  function clickTest() {
    const button = [...document.querySelectorAll('button')].find(
      (node) => node.textContent === t('settings.attachmentStorage.test'),
    );
    button.click();
    return settle();
  }

  it('O2-1 permission=unknown：整行不上屏（0.9.25 R15）', async () => {
    mocks.listFolderRoots.mockResolvedValue({ ...ROOTS_UNKNOWN });
    await open();
    const text = hints().join('\n');
    expect(text).not.toContain('fnOS 授权：已开启');
    // R15：unknown 不再上屏，结果只由「测试可写」按钮表达。
    expect(countUnknown()).toBe(0);
    expect(text).not.toContain(UNKNOWN().slice(0, 8));
    expect(rootsNode()).toBeNull();
    // 可执行动作仍由同页 restartHint 给。
    expect(text).toContain('重启 FnCal');
  });

  it('O2-2 permission=unknown：点「测试可写」后仍无状态行，结果显示在按钮上（0.9.22 R9 + 0.9.25 R15）', async () => {
    mocks.listFolderRoots.mockResolvedValue({ ...ROOTS_UNKNOWN });
    mocks.testAttachmentStorage.mockResolvedValue({
      ok: true,
      writable: true,
      readable: true,
      degraded: true,
      permission: { state: 'unknown', degraded: true, reason: '开放 API socket 不存在' },
    });
    await open();
    await clickTest();
    // R15：unknown 那行整行隐藏；结果只由按钮表达（绿「可写」）。
    expect(countUnknown()).toBe(0);
    expect(hints().join('\n')).not.toContain(UNKNOWN().slice(0, 8));
    expect(hints().join('\n')).not.toContain('fnOS 授权：已开启');
    const btn = document.querySelector('.settings__btn[data-state="ok"]');
    expect(btn).not.toBeNull();
    expect(btn.textContent).toBe(t('settings.attachmentStorage.testWritable'));
  });

  it('O2-3 permission=ok：只一条「已开启」，点测试显示可写（0.9.22 R9 两态）', async () => {
    mocks.listFolderRoots.mockResolvedValue({ ...ROOTS_OK });
    mocks.testAttachmentStorage.mockResolvedValue({
      ok: true,
      writable: true,
      readable: true,
      degraded: false,
      permission: { state: 'ok', degraded: false, reason: '' },
    });
    await open();
    let text = hints().join('\n');
    expect(text).toContain('fnOS 授权：已开启');
    expect(text).toContain('授权根 2 个');
    expect(countUnknown()).toBe(0);
    await clickTest();
    text = hints().join('\n');
    expect(text).toContain(t('settings.attachmentStorage.testWritable'));
    expect(countUnknown()).toBe(0);
  });

  it('O2-5 permission=disabled：仍显示原文案（R15 只撤 unknown 那一行）', async () => {
    mocks.listFolderRoots.mockResolvedValue({
      ...ROOTS_OK,
      permission: { state: 'disabled', degraded: false, reason: '' },
    });
    await open();
    const text = hints().join('\n');
    expect(text).toContain(t('settings.attachmentStorage.authDisabled'));
    expect(text).not.toContain(UNKNOWN().slice(0, 8));
  });

  it('O2-4 旧服务端没有 permission：退回 authorisationEnabled（兼容）', async () => {
    const legacy = { ...ROOTS_OK };
    delete legacy.permission;
    mocks.listFolderRoots.mockResolvedValue(legacy);
    await open();
    expect(hints().join('\n')).toContain('fnOS 授权：已开启');
  });
});
