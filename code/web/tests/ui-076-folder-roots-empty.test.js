/**
 * 0.9.10（G5）：`GET /api/v1/folders/roots` 返回 `roots: []`（实例没授权目录）时，
 * 文件夹选择处只显示「这个文件夹是空的」，用户不知道要先去飞牛 OS 授权。
 *
 * 验收（派单 G5）：只加空状态文案，不改接口结构、不做授权逻辑。
 *   ① 根目录层为空 → 显示「没有可用目录，请先在飞牛 OS 授予文件夹权限」。
 *   ② 有根目录 → 照旧显示列表，不出现这句说明。
 *   ③ 进入子目录后为空 → 仍是「这个文件夹是空的」，不把授权提示套到子目录上。
 *
 * 本文件在旧实现上会红：旧代码一律显示 `folderBrowser.empty`。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listFolder: vi.fn(),
  testAttachmentStorage: vi.fn(),
}));

vi.mock('../src/js/api-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listFolder: mocks.listFolder,
    testAttachmentStorage: mocks.testAttachmentStorage,
  };
});

const { openFolderBrowser } = await import('../src/js/folder-browser.js');
const { t } = await import('../src/i18n/index.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await flush();
};

const emptyNode = () => document.querySelector('.folder-browser__empty');

describe('0.9.10 G5：没有可用目录时的说明', () => {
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

  it('① 根目录为空：显示授权提示', async () => {
    mocks.listFolder.mockResolvedValue({ path: '', roots: [], entries: [] });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    expect(emptyNode()).not.toBeNull();
    expect(emptyNode().hidden).toBe(false);
    expect(emptyNode().textContent).toBe(t('folderBrowser.noRoots'));
  });

  it('② 有根目录：列表出现，说明隐藏', async () => {
    mocks.listFolder.mockResolvedValue({
      path: '',
      entries: [{ type: 'dir', name: 'music', path: '/music', root: true }],
    });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    expect(document.querySelectorAll('.folder-browser__item').length).toBe(1);
    expect(emptyNode().hidden).toBe(true);
  });

  it('④ 提示里写明添加授权后需重启应用（P13-b）', async () => {
    mocks.listFolder.mockResolvedValue({ path: '', roots: [], entries: [] });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    expect(emptyNode().textContent).toContain('重启 FnCal 应用才会生效');
  });

  it('③ 子目录为空：仍是「这个文件夹是空的」', async () => {
    mocks.listFolder.mockResolvedValue({
      path: '',
      entries: [{ type: 'dir', name: 'music', path: '/music', root: true }],
    });
    browser = openFolderBrowser({ mode: 'pick' });
    await settle();
    // 进入子目录：第二次 load 返回空
    mocks.listFolder.mockResolvedValue({ path: '/music', entries: [] });
    document.querySelector('.folder-browser__item button').click();
    await settle();
    expect(emptyNode().hidden).toBe(false);
    expect(emptyNode().textContent).toBe(t('folderBrowser.empty'));
  });
});
