/**
 * 0.9.12（P8-1，0.9.8 显示审计 1280-15-search）：
 * 1280 宽展开搜索后，月标题被裁成「202…」（header__title cw 56 / sw 106）。
 * 修法是**让步顺序反转**：搜索槽位先让（展开态 flex-shrink 高），标题与导航区
 * 不收缩（flex-shrink: 0），标题因此保持完整；不写死标题宽度。
 *
 * 本机没有无头浏览器（常设禁令），几何用 CSS 声明断言：让步顺序由
 * `flex-shrink` 的相对大小决定，标题不缩由 `flex-shrink: 0` 决定。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

function readStyle(name) {
  return readFileSync(path.join(here, '..', 'src', 'styles', name), 'utf8');
}

/** 取某条规则块（选择器以 `selector {` 开头，括号配平）的声明文本。 */
function block(css, selector) {
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} 应存在于样式表`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = css.indexOf('{', start); i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        // 去掉注释：注释里会引用 `flex-shrink: 999` / `flex-shrink: 0` 等写法。
        return css
          .slice(css.indexOf('{', start) + 1, i)
          .replace(/\/\*[\s\S]*?\*\//g, '');
      }
    }
  }
  throw new Error(`未闭合的规则块：${selector}`);
}

/** 解析 flex 简写，返回 { grow, shrink, basis }。 */
function parseFlex(decl) {
  const m = /^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(.+)$/.exec(decl.trim());
  if (!m) return null;
  return { grow: Number(m[1]), shrink: Number(m[2]), basis: m[3].trim() };
}

const layout = readStyle('layout.css');
const views = readStyle('views.css');

describe('P8-1 顶栏标题在搜索展开时不被裁', () => {
  it('搜索展开态先让位：flex-shrink 远高于标题/导航', () => {
    const search = block(views, '.header__search:not(.is-collapsed)');
    const shrink = /flex-shrink:\s*(\d+(?:\.\d+)?)/.exec(search);
    expect(shrink, '展开态应声明 flex-shrink').not.toBeNull();
    expect(Number(shrink[1])).toBeGreaterThanOrEqual(2);
    // 展开态下限仍是 220px（不把搜索压成不可用）。
    expect(search).toMatch(/min-width:\s*220px/);
  });

  it('标题不参与收缩（flex-shrink: 0）', () => {
    const title = block(layout, '.header__title');
    const flex = /flex:\s*([^;]+);/.exec(title);
    expect(flex, '.header__title 应声明 flex').not.toBeNull();
    const parsed = parseFlex(flex[1]);
    expect(parsed, `flex 简写应为三段：${flex[1]}`).not.toBeNull();
    expect(parsed.shrink).toBe(0);
    expect(title).not.toMatch(/flex-shrink:\s*[1-9]/);
  });

  it('导航区不参与收缩（flex-shrink: 0）', () => {
    const nav = block(layout, '.header__nav');
    const flex = /flex:\s*([^;]+);/.exec(nav);
    expect(flex).not.toBeNull();
    const parsed = parseFlex(flex[1]);
    expect(parsed).not.toBeNull();
    expect(parsed.shrink).toBe(0);
  });

  it('标题仍保留省略号兜底（极端窄宽的最后一档）', () => {
    const title = block(layout, '.header__title');
    expect(title).toMatch(/text-overflow:\s*ellipsis/);
    expect(title).toMatch(/min-width:\s*0/);
    // 不出现「写死到刚好 7 个字」的宽度。
    expect(title).not.toMatch(/width:\s*\d+px/);
  });
});
