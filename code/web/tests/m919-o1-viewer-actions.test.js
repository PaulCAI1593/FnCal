/**
 * 0.9.19 O1（2026-11-25 定版 B 口径）：单附件预览「下载 / 关闭」右缘与多附件态一致。
 *
 * 根因：`.attach-viewer__bar` 是三列 grid `minmax(0,1fr) auto minmax(0,1fr)`，子项顺序
 * info、counter、actions。单附件时 counter 被设 hidden（不再占 grid 单元），actions 自动
 * 落进第 2 列（auto），第 3 列 1fr 留空 → 两个按钮落在中间偏左。
 *
 * 定版修法（只动 calendar.css）：`.attach-viewer__info { grid-column: 1 }`、
 * `.attach-viewer__actions { grid-column: 3 }`；三列结构与序号居中不动；
 * `attachment-viewer.js` 的显隐逻辑不动（0.9.14 单附件不显示序号与箭头）。
 *
 * 断言口径：jsdom/vitest 不跑 CSS 级联，按规则体静态断言；真机坐标未验证
 * （0.9.19 §0：界面层不做无头验证）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(path.join(HERE, '..', 'src', 'styles', 'calendar.css'), 'utf8');
const VIEWER = readFileSync(path.join(HERE, '..', 'src', 'js', 'attachment-viewer.js'), 'utf8');

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** 取某个顶层选择器的声明体（只够本文件用，不引第三方依赖）。 */
function declsOf(selector) {
  const raw = stripComments(CSS);
  const start = raw.indexOf(selector);
  if (start === -1) throw new Error(`找不到规则：${selector}`);
  const open = raw.indexOf('{', start);
  const close = raw.indexOf('}', open);
  const body = raw.slice(open + 1, close);
  const out = {};
  for (const part of body.split(';')) {
    const idx = part.indexOf(':');
    if (idx === -1) continue;
    const prop = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (prop && value) out[prop] = value;
  }
  return out;
}

const bar = declsOf('.attach-viewer__bar');
const info = declsOf('.attach-viewer__info');
const actions = declsOf('.attach-viewer__actions');

describe('0.9.19 O1 预览工具栏两态右缘一致', () => {
  it('O1-1 文件名块固定在第 1 列', () => {
    expect(info['grid-column']).toBe('1');
  });

  it('O1-2 下载 / 关闭固定在第 3 列（单附件时 counter 缺位也不会落进第 2 列）', () => {
    expect(actions['grid-column']).toBe('3');
  });

  it('O1-3 三列结构不动：minmax(0,1fr) auto minmax(0,1fr)', () => {
    expect(bar['grid-template-columns']).toBe('minmax(0, 1fr) auto minmax(0, 1fr)');
    expect(bar.display).toBe('grid');
  });

  it('O1-4 单附件态仍隐藏序号与上一 / 下一（防回退，不改显隐逻辑）', () => {
    expect(VIEWER).toContain('const showNav = total > 1;');
    expect(VIEWER).toContain('prevBtn.hidden = !showNav;');
    expect(VIEWER).toContain('nextBtn.hidden = !showNav;');
    expect(VIEWER).toContain('counter.hidden = !showNav;');
  });

  it('O1-5 子项顺序仍是 info、counter、actions（不改 DOM 顺序）', () => {
    const barStart = VIEWER.indexOf("class: 'attach-viewer__bar'");
    expect(barStart).toBeGreaterThan(-1);
    const block = VIEWER.slice(barStart, VIEWER.indexOf('stage,', barStart));
    const at = {
      info: block.indexOf('info,'),
      counter: block.indexOf('counter,'),
      actions: block.indexOf("class: 'attach-viewer__actions'"),
    };
    expect(at.info).toBeGreaterThan(-1);
    expect(at.info).toBeLessThan(at.counter);
    expect(at.counter).toBeLessThan(at.actions);
  });
});
