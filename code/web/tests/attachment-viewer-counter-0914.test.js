/**
 * 0.9.14（用户第 5 条）：附件预览层顶部居中显示「1/10」——当前是第几个、共几个。
 *
 * 口径：
 *   - 分母是这条日程的**全部附件**（含 PDF / 文本 / 视频），不是只算图片；
 *   - 分子跟着左右箭头走，所以箭头也必须按全部附件翻页，否则序号会跳号；
 *   - 只有一个附件时不显示（「1/1」是噪音）。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

vi.mock('../src/js/api-client.js', () => ({
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
}));

import { openAttachmentViewer } from '../src/js/attachment-viewer.js';

const $ = (sel) => document.querySelector(sel);
const fire = (node, type) => node.dispatchEvent(new Event(type, { bubbles: true }));

function image(n, over = {}) {
  return { id: `a${n}`, name: `shot-${n}.png`, mime: 'image/png', bytes: 1024 * n, ...over };
}

function pdf(n) {
  return { id: `a${n}`, name: `doc-${n}.pdf`, mime: 'application/pdf', bytes: 2048 * n };
}

let viewer = null;

afterEach(() => {
  if (viewer) viewer.close();
  viewer = null;
});

describe('0.9.14 预览层序号', () => {
  it('10 个附件从第 1 个打开：显示 1/10，并带无障碍标签', () => {
    const items = Array.from({ length: 10 }, (_, i) => image(i + 1));
    viewer = openAttachmentViewer({ items, index: 0 });
    const counter = $('.attach-viewer__counter');
    expect(counter).toBeTruthy();
    expect(counter.hidden).toBe(false);
    expect(counter.textContent).toBe('1/10');
    expect(counter.getAttribute('aria-label')).toBe('第 1 个，共 10 个');
  });

  it('从详情卡第 4 张打开：显示 4/10；点下一张变成 5/10', () => {
    const items = Array.from({ length: 10 }, (_, i) => image(i + 1));
    viewer = openAttachmentViewer({ items, index: 3 });
    expect($('.attach-viewer__counter').textContent).toBe('4/10');
    fire($('.attach-viewer__nav--next'), 'click');
    expect($('.attach-viewer__counter').textContent).toBe('5/10');
  });

  it('混排附件：分母算全部附件，箭头能翻到 PDF 并把序号推进', () => {
    const items = [pdf(1), image(2), pdf(3)];
    viewer = openAttachmentViewer({ items, index: 0 });
    expect($('.attach-viewer__counter').textContent).toBe('1/3');
    fire($('.attach-viewer__nav--next'), 'click');
    expect($('.attach-viewer__counter').textContent).toBe('2/3');
    expect($('.attach-viewer__image')).toBeTruthy();
    fire($('.attach-viewer__nav--next'), 'click');
    expect($('.attach-viewer__counter').textContent).toBe('3/3');
    expect($('.attach-viewer__frame')).toBeTruthy();
  });

  it('只有一个附件时不显示序号', () => {
    viewer = openAttachmentViewer({ items: [image(1)], index: 0 });
    expect($('.attach-viewer__counter').hidden).toBe(true);
  });

  it('序号在顶部栏内、位于标题与按钮之间（结构与定位类名固定）', () => {
    const items = Array.from({ length: 3 }, (_, i) => image(i + 1));
    viewer = openAttachmentViewer({ items, index: 1 });
    const bar = $('.attach-viewer__bar');
    const counter = $('.attach-viewer__counter');
    expect(bar.contains(counter)).toBe(true);
    expect(bar.children[1]).toBe(counter);
    expect($('.attach-viewer__info').contains($('.attach-viewer__name'))).toBe(true);
    expect($('.attach-viewer__actions').contains($('.attach-viewer__close'))).toBe(true);
  });
});
