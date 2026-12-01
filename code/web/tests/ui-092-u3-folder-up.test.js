/**
 * 0.9.17 U3：文件夹选择器「上一层」越过根回根列表。
 *
 * 现象（0.9.16 真机）：进入根目录后点「上一层」，服务端 403，
 * 界面留下「该路径不在允许的文件夹内」。口径：先取允许根；当前就是根、
 * 或父路径不在任何根之下时回根列表并清状态；根列表层「上一层」禁用。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../src/js/api-client.js', () => ({
  listFolder: vi.fn(),
  testAttachmentStorage: vi.fn(async () => ({ ok: true })),
}));

import { openFolderBrowser } from '../src/js/folder-browser.js';
import { listFolder } from '../src/js/api-client.js';

const ROOT = '/vol1/docs';
const NESTED = '/vol1/docs/a';

/** 根层只列允许根，path 为空。 */
function rootsReply() {
  return {
    ok: true,
    path: '',
    parent: '',
    entries: [{ name: 'docs', path: ROOT, type: 'dir', root: true }],
    truncated: false,
    total: 1,
  };
}

function dirReply(full) {
  return {
    ok: true,
    path: full,
    parent: '/vol1',
    entries: [{ name: 'a', path: NESTED, type: 'dir' }],
    truncated: false,
    total: 1,
  };
}

const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const $ = (sel) => document.querySelector('.folder-browser ' + sel);
const upButton = () =>
  Array.from(document.querySelectorAll('.folder-browser__foot button'))
    .find((b) => b.textContent === '上一层');
const fire = (node, type) => node.dispatchEvent(new Event(type, { bubbles: true }));

describe('0.9.17 U3：上一层不越根', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = '';
    listFolder.mockImplementation(async (target) => {
      if (!target) return rootsReply();
      if (target === ROOT) return dirReply(ROOT);
      if (target === NESTED) return dirReply(NESTED);
      return { ok: true, path: target, parent: '/vol1', entries: [], truncated: false, total: 0 };
    });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('在根目录点「上一层」：回根列表、无错误文案、上一层禁用', async () => {
    openFolderBrowser({ mode: 'pick', path: ROOT, title: '选择文件夹' });
    await flush();
    expect($('.folder-browser__crumb').textContent).toBe(ROOT);

    fire(upButton(), 'click');
    await flush();

    expect(listFolder.mock.calls.at(-1)[0]).toBe('');
    expect($('.folder-browser__crumb').textContent).toBe('允许的文件夹');
    expect($('.folder-browser__status').hidden).toBe(true);
    expect($('.folder-browser__status').textContent).toBe('');
    expect(upButton().disabled).toBe(true);
    expect(document.querySelectorAll('.folder-browser__row--dir').length).toBe(1);
    expect($('.folder-browser__row--dir').textContent).toContain('根目录');
  });

  it('根下两层逐级回退：父路径仍在根下就进父目录，到根再上一层回根列表', async () => {
    openFolderBrowser({ mode: 'pick', path: NESTED, title: '选择文件夹' });
    await flush();

    fire(upButton(), 'click');
    await flush();
    expect(listFolder.mock.calls.at(-1)[0]).toBe(ROOT);
    expect($('.folder-browser__crumb').textContent).toBe(ROOT);

    fire(upButton(), 'click');
    await flush();
    expect(listFolder.mock.calls.at(-1)[0]).toBe('');
    expect($('.folder-browser__crumb').textContent).toBe('允许的文件夹');
  });

  it('根列表层：没有 current，「上一层」禁用且点击不发请求', async () => {
    openFolderBrowser({ mode: 'pick', path: '', title: '选择文件夹' });
    await flush();
    const btn = upButton();
    expect(btn.disabled).toBe(true);
    const before = listFolder.mock.calls.length;
    fire(btn, 'click');
    await flush();
    expect(listFolder.mock.calls.length).toBe(before);
  });
});
