/**
 * 0.9.16 B8（口径 §B8 目标 2、3）：授权自诊断与根层空态分因。
 *
 * 背景：`code/web/src` 没有写 `settings.folderRoots` 的入口，用户只在 fnOS 授权并
 * 重启后，编辑器「选择文件夹」根层仍为空、只显示一句「没有可用目录」。
 *
 * 覆盖：
 *   A1 根层空 + 授权未开启 → 显示「fnOS 里还没给 FnCal 授权文件夹…」。
 *   A2 根层空 + 已授权但生效 0 → 显示「已收窄到 0 个…」。
 *   A3 响应里没有 authorisation（旧服务端）→ 仍是原来那句（向后兼容）。
 *   A4 有根目录时不出现这些说明。
 *   B1 设置→附件显示「fnOS 授权：已开启 · 授权根 2 个 · 当前生效 1 个」，不列路径
 *      （0.9.19 O5：用户要求授权根不列出，只报数量）。
 *   B2 授权未开启时显示「未开启（本机开发/测试）」。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listFolder: vi.fn(),
  testAttachmentStorage: vi.fn(),
  getAttachmentUsage: vi.fn(),
  getInstanceAttachmentSettings: vi.fn(),
  putInstanceAttachmentSettings: vi.fn(),
  listFolderRoots: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listFolder: mocks.listFolder,
    testAttachmentStorage: mocks.testAttachmentStorage,
    getAttachmentUsage: mocks.getAttachmentUsage,
    getInstanceAttachmentSettings: mocks.getInstanceAttachmentSettings,
    putInstanceAttachmentSettings: mocks.putInstanceAttachmentSettings,
    listFolderRoots: mocks.listFolderRoots,
  };
});
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));
vi.mock('../src/js/proposals-panel.js', () => ({ confirmAction: vi.fn() }));

const { openFolderBrowser } = await import('../src/js/folder-browser.js');
const { openAccountDialog } = await import('../src/js/account-dialog.js');
const { DEFAULT_SETTINGS } = await import('../src/js/store.js');
const { t } = await import('../src/i18n/index.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await flush();
};
const emptyNode = () => document.querySelector('.folder-browser__empty');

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

describe('B8-A 文件夹选择器：根层空态分因', () => {
  let browser = null;
  beforeEach(() => {
    document.body.replaceChildren();
    mocks.listFolder.mockReset();
  });
  afterEach(() => {
    if (browser) browser.close();
    browser = null;
    document.body.replaceChildren();
  });

  it('A1 授权未开启：给 fnOS 授权入口', async () => {
    mocks.listFolder.mockResolvedValue({
      path: '',
      entries: [],
      authorisation: { enabled: false, authorisedCount: 0, effectiveCount: 0 },
    });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    expect(emptyNode().hidden).toBe(false);
    expect(emptyNode().textContent).toBe(t('folderBrowser.noRootsNoAuth'));
    expect(emptyNode().textContent).toContain('可访问的文件');
  });

  it('A2 已授权但收窄到 0：指向设置→附件', async () => {
    mocks.listFolder.mockResolvedValue({
      path: '',
      entries: [],
      authorisation: { enabled: true, authorisedCount: 2, effectiveCount: 0 },
    });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    expect(emptyNode().textContent).toBe(t('folderBrowser.noRootsNarrowed'));
    expect(emptyNode().textContent).toContain('收窄到 0 个');
  });

  it('A3 旧服务端没有 authorisation：保留原提示', async () => {
    mocks.listFolder.mockResolvedValue({ path: '', entries: [] });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    expect(emptyNode().textContent).toBe(t('folderBrowser.noRoots'));
  });

  it('A4 有根目录：说明隐藏', async () => {
    mocks.listFolder.mockResolvedValue({
      path: '',
      entries: [{ type: 'dir', name: 'music', path: '/music', root: true }],
      authorisation: { enabled: true, authorisedCount: 1, effectiveCount: 1 },
    });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    expect(emptyNode().hidden).toBe(true);
  });
});

describe('B8-B 设置→附件：授权自诊断', () => {
  let opened = null;
  const hints = () =>
    [...document.querySelectorAll('.settings__hint')].map((node) => node.textContent).filter(Boolean);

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

  it('B1 显示授权根数量、路径与生效数量', async () => {
    mocks.listFolderRoots.mockResolvedValue({
      ok: true,
      authorisationEnabled: true,
      authorised: [{ path: '/vol1/1000/A' }, { path: '/vol2/1000/B' }],
      roots: [{ path: '/vol1/1000/A' }],
    });
    opened = openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(), tab: 'general' });
    await settle();
    const text = hints().join('\n');
    expect(text).toContain('fnOS 授权：已开启');
    expect(text).toContain('授权根 2 个');
    expect(text).toContain('当前生效 1 个');
    // 0.9.19 O5（用户 m00592 第 5 条「授权根不用列出来」）：只报数量与生效数，不再列路径。
    expect(text).not.toContain('/vol1/1000/A');
  });

  it('B2 授权未开启：显示未开启，不显示路径', async () => {
    mocks.listFolderRoots.mockResolvedValue({
      ok: true,
      authorisationEnabled: false,
      authorised: [],
      roots: [],
    });
    opened = openAccountDialog({ user: { username: 'admin', role: 'admin' }, store: makeStore(), tab: 'general' });
    await settle();
    const text = hints().join('\n');
    expect(text).toContain(t('settings.attachmentStorage.authDisabled'));
    expect(text).not.toContain('授权根：');
  });
});
