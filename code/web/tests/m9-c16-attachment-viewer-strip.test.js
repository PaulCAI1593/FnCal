/**
 * 0.9.14 任务 C（规格 1）：预览层三项增量——底部缩略图条、触屏横滑、只读徽标。
 *
 * 口径（`design/0.9.13-编辑器附件区与预览-规格.md` §6）：
 *   - 图片 ≥2 时底部出现缩略图条（44×44、横向滚动、当前项 2px accent 描边）；
 *   - 翻页时当前项自动 scrollIntoView 到可见；条只收图片，当前项是 PDF/文本时无高亮；
 *   - 舞台横滑 ≥40px 且方向在水平 ±30° 内翻页一次，纵向手势不受影响；
 *   - B 态（`storage:'linked'`）附件在顶栏文件名后加「只读」徽标，A 态不显示。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

vi.mock('../src/js/api-client.js', () => ({
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
}));

import { openAttachmentViewer } from '../src/js/attachment-viewer.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const fire = (node, type) => node.dispatchEvent(new Event(type, { bubbles: true }));
const touch = (node, type, point) => {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  if (type === 'touchstart') Object.defineProperty(ev, 'touches', { value: [point] });
  else Object.defineProperty(ev, 'changedTouches', { value: [point] });
  node.dispatchEvent(ev);
};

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

describe('0.9.14 任务 C：预览层增量', () => {
  it('全部附件 ≥2：底部出现缩略图条，当前项高亮（0.9.18 N4：条收全部类型，不再只收图片）', () => {
    const items = [image(1), pdf(2), image(3)];
    viewer = openAttachmentViewer({ items, index: 0 });

    const strip = $('.attach-viewer__strip');
    expect(strip).toBeTruthy();
    expect($$('.attach-viewer__strip-item')).toHaveLength(3);
    const current = $('.attach-viewer__strip-item--current');
    expect(current).toBeTruthy();
    expect(current.getAttribute('data-id')).toBe('a1');
  });

  it('单张图片不显示缩略图条', () => {
    viewer = openAttachmentViewer({ items: [image(1)], index: 0 });
    expect($('.attach-viewer__strip')).toBeNull();
  });

  it('点缩略图跳到对应图片，翻页后当前项跟着走', () => {
    const items = [image(1), image(2), image(3)];
    viewer = openAttachmentViewer({ items, index: 0 });
    fire($$('.attach-viewer__strip-item')[2], 'click');
    expect($('.attach-viewer__counter').textContent).toBe('3/3');
    expect($('.attach-viewer__strip-item--current').getAttribute('data-id')).toBe('a3');

    fire($('.attach-viewer__nav--prev'), 'click');
    expect($('.attach-viewer__strip-item--current').getAttribute('data-id')).toBe('a2');
  });

  it('当前项是 PDF 时同样高亮（0.9.18 N4：非图片也给高亮）', () => {
    const items = [image(1), pdf(2), image(3)];
    viewer = openAttachmentViewer({ items, index: 1 });
    const current = $('.attach-viewer__strip-item--current');
    expect(current).toBeTruthy();
    expect(current.getAttribute('data-id')).toBe('a2');
  });

  it('翻页时当前缩略图 scrollIntoView 到可见区', () => {
    const items = Array.from({ length: 6 }, (_, i) => image(i + 1));
    viewer = openAttachmentViewer({ items, index: 0 });
    const spy = vi.fn();
    const second = $$('.attach-viewer__strip-item')[1];
    second.scrollIntoView = spy;
    fire($('.attach-viewer__nav--next'), 'click');
    expect(spy).toHaveBeenCalled();
  });

  it('横滑 ≥40px 且方向接近水平：翻页一次', () => {
    const items = [image(1), image(2), image(3)];
    viewer = openAttachmentViewer({ items, index: 0 });
    const stage = $('.attach-viewer__stage');
    touch(stage, 'touchstart', { clientX: 200, clientY: 300 });
    touch(stage, 'touchend', { clientX: 120, clientY: 310 });
    expect($('.attach-viewer__counter').textContent).toBe('2/3');
  });

  it('横滑不足 40px 或偏纵向：不翻页', () => {
    const items = [image(1), image(2), image(3)];
    viewer = openAttachmentViewer({ items, index: 0 });
    const stage = $('.attach-viewer__stage');
    touch(stage, 'touchstart', { clientX: 200, clientY: 300 });
    touch(stage, 'touchend', { clientX: 170, clientY: 300 });
    expect($('.attach-viewer__counter').textContent).toBe('1/3');

    touch(stage, 'touchstart', { clientX: 200, clientY: 300 });
    touch(stage, 'touchend', { clientX: 120, clientY: 420 });
    expect($('.attach-viewer__counter').textContent).toBe('1/3');
  });

  it('B 态：调用方传 readOnly 时顶栏文件名后带「只读」徽标；A 态没有', () => {
    viewer = openAttachmentViewer({ items: [image(1)], index: 0, readOnly: true });
    const badge = $('.attach-viewer__readonly');
    expect(badge).toBeTruthy();
    expect(badge.textContent).toBe('只读');
    // 徽标不能放进会被省略号裁掉的文件名里，否则窄屏看不到。
    expect(badge.closest('.attach-viewer__name')).toBeNull();
    expect(badge.parentElement.className).toContain('attach-viewer__info');
    viewer.close();
    viewer = openAttachmentViewer({ items: [image(1)], index: 0 });
    expect($('.attach-viewer__readonly')).toBeNull();
  });

  it('B 态徽标在翻到 PDF / 文本后仍保留（只读是整层的，不是单条的）', () => {
    const items = [image(1), pdf(2)];
    viewer = openAttachmentViewer({ items, index: 0, readOnly: true });
    expect($('.attach-viewer__readonly')).toBeTruthy();
    fire($('.attach-viewer__nav--next'), 'click');
    expect($('.attach-viewer__readonly')).toBeTruthy();
  });
});
