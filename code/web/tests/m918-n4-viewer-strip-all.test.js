/**
 * 0.9.18 N4：预览层缩略图条覆盖全部类型
 * 依据：`product/0.9.18-批次口径.md` §2 N4 节
 *
 *   - 缩略图条收全部附件（≥2 条才出现）；
 *   - 非图片格显示类型小图标（与 N3 同一套），可点、可切到该条；
 *   - 当前项高亮对非图片同样生效；预览主体分支不变。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

vi.mock('../src/js/api-client.js', () => ({
  attachmentUrl: (id) => `/api/v1/attachments/${id}`,
}));

import { openAttachmentViewer } from '../src/js/attachment-viewer.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cssSrc = readFileSync(path.join(HERE, '..', 'src/styles/calendar.css'), 'utf8');

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const fire = (node, type) => node.dispatchEvent(new Event(type, { bubbles: true }));

const image = (n) => ({ id: `a${n}`, name: `shot-${n}.png`, mime: 'image/png', bytes: 1024 * n });
const pdf = (n) => ({ id: `a${n}`, name: `doc-${n}.pdf`, mime: 'application/pdf', bytes: 2048 * n });
const txt = (n) => ({ id: `a${n}`, name: `note-${n}.txt`, mime: 'text/plain', bytes: 512 * n });

let viewer = null;
afterEach(() => {
  if (viewer) viewer.close();
  viewer = null;
  document.body.replaceChildren();
});

describe('0.9.18 N4：缩略图条收全部附件', () => {
  it('图片 + PDF 混合：条收全部 3 条，非图片格只有类型图标', () => {
    const items = [image(1), pdf(2), image(3)];
    viewer = openAttachmentViewer({ items, index: 0 });

    expect($$('.attach-viewer__strip-item')).toHaveLength(3);
    const cells = $$('.attach-viewer__strip-item');
    expect(cells[1].classList.contains('attach-viewer__strip-item--file')).toBe(true);
    expect(cells[1].querySelector('img')).toBeNull();
    expect(cells[1].querySelector('.icon')).toBeTruthy();
    expect(cells[1].getAttribute('title')).toBe('doc-2.pdf');
    expect(cells[1].getAttribute('aria-label')).toBe('doc-2.pdf');
  });

  it('点非图片格：切到该条，序号与高亮同时生效', () => {
    const items = [image(1), pdf(2), image(3)];
    viewer = openAttachmentViewer({ items, index: 0 });
    fire($$('.attach-viewer__strip-item')[1], 'click');

    expect($('.attach-viewer__counter').textContent).toBe('2/3');
    expect($('.attach-viewer__strip-item--current').getAttribute('data-id')).toBe('a2');
    expect($('.attach-viewer__stage iframe')).toBeTruthy();
  });

  it('文本条目也在条里：2 条就出现，高亮可落到非图片', () => {
    const items = [image(1), txt(2)];
    viewer = openAttachmentViewer({ items, index: 0 });
    expect($$('.attach-viewer__strip-item')).toHaveLength(2);
    fire($$('.attach-viewer__strip-item')[1], 'click');
    expect($('.attach-viewer__strip-item--current').getAttribute('data-id')).toBe('a2');
  });

  it('只有 1 条附件：不出现缩略图条', () => {
    viewer = openAttachmentViewer({ items: [pdf(1)], index: 0 });
    expect($('.attach-viewer__strip')).toBeNull();
    expect($$('.attach-viewer__strip-item')).toHaveLength(0);
  });

  it('非图片格样式：44×44 复用条内格子，不另写尺寸', () => {
    expect(cssSrc).toContain('.attach-viewer__strip-item--file');
    expect(cssSrc).not.toMatch(/\.attach-viewer__strip-item--file\s*\{[^}]*\b(width|height)\s*:/);
  });
});
