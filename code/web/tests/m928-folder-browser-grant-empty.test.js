/**
 * 0.9.28：文件夹选择器根层空态——非管理员未授予目录时说用户视角那句。
 *
 * 背景：0.9.27 R38 收窄了非管理员的目录（授予集 ∩ 允许根），未授予时列表为空。
 * 空态原来只按 `authorisation` 分因，落到「允许的文件夹已收窄到 0 个，请到设置→附件检查」，
 * 这是管理员视角；普通用户按它去找设置，看不到那一项。服务端已回 `grant`，这里按它先分一句。
 *
 * 覆盖：
 *   C1 受限 + 一条都没授予 → 「管理员还没有给你开放文件夹」。
 *   C2 受限但授予过（授予目录被允许根裁掉）→ 仍按「收窄到 0 个」。
 *   C3 管理员不受限 + 收窄到 0 → 保留管理员提示。
 *   C4 旧服务端没有 grant 字段 → 回落原逻辑。
 *   C5 选文件态（files）与绑定态（pick）同一句。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listFolder: vi.fn(),
  testAttachmentStorage: vi.fn(),
  listFolderRoots: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listFolder: mocks.listFolder,
    testAttachmentStorage: mocks.testAttachmentStorage,
    listFolderRoots: mocks.listFolderRoots,
  };
});
vi.mock('../src/js/toast.js', () => ({ toast: vi.fn() }));

const { openFolderBrowser } = await import('../src/js/folder-browser.js');
const { t } = await import('../src/i18n/index.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await flush();
};
const emptyNode = () => document.querySelector('.folder-browser__empty');

const NARROWED = {
  path: '',
  entries: [],
  authorisation: { enabled: true, authorisedCount: 1, effectiveCount: 0 },
};

describe('0.9.28 文件夹选择器：未授予目录的空态', () => {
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

  it('C1 受限且一条都没授予：说「管理员还没有给你开放文件夹」', async () => {
    mocks.listFolder.mockResolvedValue({
      ...NARROWED,
      grant: { restricted: true, grantedCount: 0 },
    });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    expect(emptyNode().hidden).toBe(false);
    expect(emptyNode().textContent).toBe(t('folderBrowser.noGrants'));
    expect(emptyNode().textContent).toContain('管理员');
    expect(emptyNode().textContent).not.toContain('设置→附件');
  });

  it('C2 受限但授予过目录、被允许根裁掉：仍按收窄提示', async () => {
    mocks.listFolder.mockResolvedValue({
      ...NARROWED,
      grant: { restricted: true, grantedCount: 1 },
    });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    expect(emptyNode().textContent).toBe(t('folderBrowser.noRootsNarrowed'));
  });

  it('C3 管理员不受限：保留「收窄到 0 个」的管理员提示', async () => {
    mocks.listFolder.mockResolvedValue({
      ...NARROWED,
      grant: { restricted: false, grantedCount: 0 },
    });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    expect(emptyNode().textContent).toBe(t('folderBrowser.noRootsNarrowed'));
  });

  it('C4 旧服务端没有 grant 字段：回落原逻辑', async () => {
    mocks.listFolder.mockResolvedValue({ ...NARROWED });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    expect(emptyNode().textContent).toBe(t('folderBrowser.noRootsNarrowed'));
  });

  it('C5 选文件态（files）与绑定态（pick）同一句', async () => {
    mocks.listFolder.mockResolvedValue({
      ...NARROWED,
      grant: { restricted: true, grantedCount: 0 },
    });
    browser = openFolderBrowser({ mode: 'files' });
    await settle();
    expect(emptyNode().textContent).toBe(t('folderBrowser.noGrants'));
  });
});
