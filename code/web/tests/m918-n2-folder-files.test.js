/**
 * 0.9.18 N2（口径 `product/0.9.18-批次口径.md` §2 N2）：从 NAS 文件夹多选文件，
 * 复制成普通附件。本套只测浏览层的 files 模式（不写盘，只把路径清单交给调用方）：
 *   - 文件行可点、可多选、可再点取消；
 *   - 跨目录累积（进子目录再选，计数不清零）；
 *   - 目录行仍可进出，「上一层」回根；
 *   - 底栏文案「上传 n 个文件」，未选时禁用；
 *   - 点确认把路径交给 `onPickFiles` 并关闭浏览层。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listFolder: vi.fn(),
  testAttachmentStorage: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../src/js/api-client.js', () => api);

import { openFolderBrowser } from '../src/js/folder-browser.js';
import { t } from '../src/i18n/index.js';

const ROOT = {
  path: '',
  entries: [
    { type: 'dir', name: '照片', path: '/vol1/1000/照片', root: true },
    { type: 'file', name: '合同.pdf', path: '/vol1/1000/合同.pdf', mime: 'application/pdf', bytes: 2048, previewable: true },
  ],
};
const DIR = {
  path: '/vol1/1000/照片',
  entries: [
    { type: 'file', name: 'a.png', path: '/vol1/1000/照片/a.png', mime: 'image/png', bytes: 1024, previewable: true },
    { type: 'file', name: 'b.zip', path: '/vol1/1000/照片/b.zip', mime: 'application/zip', bytes: 4096, previewable: false },
  ],
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
const row = (name) =>
  [...document.querySelectorAll('.folder-browser__row')].find((b) => b.textContent.includes(name));
const attachBtn = () => document.querySelector('.folder-browser .btn--primary');
const countText = () => document.querySelector('.folder-browser__count').textContent;

describe('0.9.18 N2 NAS 选文件模式', () => {
  let browser;

  beforeEach(() => {
    api.listFolder.mockReset();
    api.listFolder.mockImplementation(async (target) => (String(target || '') ? DIR : ROOT));
    browser = openFolderBrowser({ mode: 'files', title: t('folderBrowser.filesTitle') });
  });

  afterEach(() => {
    if (document.querySelector('.folder-browser')) browser.close();
    document.body.innerHTML = '';
  });

  it('标题与底栏按「上传」口径，未选时确认禁用、无「选择此文件夹」', async () => {
    await flush();

    expect(document.querySelector('.folder-browser__title').textContent).toBe(t('folderBrowser.filesTitle'));
    expect(t('folderBrowser.filesTitle')).not.toContain('挂接');
    expect(attachBtn().textContent.trim()).toBe('上传 0 个文件');
    expect(attachBtn().disabled).toBe(true);
    expect(countText()).toBe('已选 0 个文件');
    const labels = [...document.querySelectorAll('.folder-browser .btn')].map((b) => b.textContent.trim());
    expect(labels).not.toContain('选择此文件夹');
  });

  it('点文件行切换选中：aria-pressed、计数与按钮文案同步', async () => {
    await flush();

    const file = row('合同.pdf');
    expect(file.getAttribute('aria-pressed')).toBe('false');
    file.click();
    expect(file.getAttribute('aria-pressed')).toBe('true');
    expect(file.classList.contains('folder-browser__row--selected')).toBe(true);
    expect(countText()).toBe('已选 1 个文件');
    expect(attachBtn().textContent.trim()).toBe('上传 1 个文件');
    expect(attachBtn().disabled).toBe(false);

    // 再点一次取消选中。
    file.click();
    expect(file.getAttribute('aria-pressed')).toBe('false');
    expect(countText()).toBe('已选 0 个文件');
    expect(attachBtn().disabled).toBe(true);
  });

  it('跨目录累积：进子目录再选，计数不清零；目录行仍可进出', async () => {
    await flush();

    row('合同.pdf').click();
    row('照片').click();
    await flush();
    expect(api.listFolder).toHaveBeenLastCalledWith('/vol1/1000/照片');
    expect(countText()).toBe('已选 1 个文件');

    row('a.png').click();
    row('b.zip').click();
    expect(countText()).toBe('已选 3 个文件');
    expect(attachBtn().textContent.trim()).toBe('上传 3 个文件');

    // 上一层回根：已选仍在。
    document.querySelector('.folder-browser__foot .btn--ghost').click();
    await flush();
    expect(api.listFolder).toHaveBeenLastCalledWith('');
    expect(countText()).toBe('已选 3 个文件');
    expect(row('合同.pdf').getAttribute('aria-pressed')).toBe('true');
  });

  it('确认把路径清单交给 onPickFiles 并关闭浏览层', async () => {
    const picked = [];
    browser.close();
    document.body.innerHTML = '';
    browser = openFolderBrowser({
      mode: 'files',
      title: t('folderBrowser.filesTitle'),
      onPickFiles: (paths) => picked.push(paths),
      onOpenFile: () => {
        throw new Error('files 模式不应打开单文件预览');
      },
    });
    await flush();

    row('合同.pdf').click();
    row('照片').click();
    await flush();
    row('b.zip').click();
    attachBtn().click();

    expect(picked).toEqual([['/vol1/1000/合同.pdf', '/vol1/1000/照片/b.zip']]);
    expect(document.querySelector('.folder-browser')).toBeNull();
  });
});
