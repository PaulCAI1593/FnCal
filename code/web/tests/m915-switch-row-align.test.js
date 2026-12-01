/**
 * 0.9.15 任务 F ·「手机宽档开关行统一」守卫
 *
 * 依据：
 * - `product/0.9.15-手机开关行统一-派单.md` §四（口径）、§五（验收）
 * - 用户 m00721「手机界面，开关按钮是否换行的样式又不统一了」
 *
 * 口径：
 * 1. ≤520px：三行开关（农历 / 全天 / 完成）一律「标签在左、开关靠右到行末、单行」。
 * 2. ≥521px：保持 92px 标签列 + 开关贴控件列首（`justify-self: start`），观感不变。
 * 3. 只改 `.modal--editor .inline-field` 系规则；不新增第二套控件语言。
 *
 * 说明：jsdom 没有布局，`getBoundingClientRect()` 恒为 0，所以这里断言「规则与结构」；
 * 真实 390×844 / 1280×800 的几何读数在静态探针页里量，写进报告
 * （`build-tmp/m915-taskF-390.json`、`build-tmp/m915-taskF-1280.json`）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

/** 允许用环境变量指向另一份 CSS：用于在同一断言下取证「修前红、修后绿」。 */
const CSS_PATH = process.env.FNCAL_SWITCH_CSS || path.join(SRC, 'styles', 'layout.css');
const LAYOUT_CSS = readFileSync(CSS_PATH, 'utf8');
const MODAL_JS = read('js/modal.js');

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取第 n 层花括号内的文本（用于取 @media 块）。 */
function blockAt(css, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openIndex + 1, i);
    }
  }
  throw new Error('unbalanced block');
}

/** 取所有条件匹配的 @media 块的内文。 */
function mediaBlocks(css, condition) {
  const out = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf(`@media ${condition}`, from);
    if (at === -1) break;
    out.push(blockAt(css, css.indexOf('{', at)));
    from = at + 1;
  }
  return out;
}

/** 取全局作用域（不在任何 @media 内）里某个选择器的声明块内容。 */
function globalRule(css, selector) {
  let depth = 0;
  let i = 0;
  let global = '';
  while (i < css.length) {
    const ch = css[i];
    if (ch === '{') {
      // 找这一块的 header
      const headerStart = css.lastIndexOf('}', i) + 1;
      const header = css.slice(headerStart, i).trim();
      const body = blockAt(css, i);
      if (depth === 0 && header === selector) global = body;
      i += body.length + 2;
      continue;
    }
    depth = 0;
    i += 1;
  }
  return global;
}

/** 取选择器列表里包含某选择器的规则块。 */
function ruleFor(blockCss, selectorPart) {
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(blockCss))) {
    const selectors = m[1].split(',').map((s) => s.trim());
    if (selectors.includes(selectorPart)) return m[2];
  }
  return '';
}

const CSS = stripComments(LAYOUT_CSS);
const NARROW = mediaBlocks(CSS, '(max-width: 520px)');

describe('0.9.15 任务 F：手机宽档三行开关几何一致', () => {
  it('≤520px 存在单行规则：inline-field 与 .field > .inline-field 都改 flex', () => {
    const hit = NARROW.map((b) => ruleFor(b, '.modal--editor .inline-field')).filter(Boolean);
    expect(hit.length).toBeGreaterThan(0);
    expect(hit[0]).toMatch(/display:\s*flex/);
    const wrapped = NARROW.map((b) => ruleFor(b, '.modal--editor .field > .inline-field')).filter(Boolean);
    // 父元素是 .field 的那一支桌面是 flex（特异性更高），窄档也要保住「开关到行末」。
    expect(wrapped.length).toBeGreaterThan(0);
    expect(wrapped[0]).toMatch(/display:\s*flex/);
  });

  it('≤520px 开关靠右到行末：margin-left auto 且撤销桌面的 justify-self start', () => {
    const sw = NARROW.map((b) => ruleFor(b, '.modal--editor .inline-field .switch')).filter(Boolean);
    expect(sw.length).toBeGreaterThan(0);
    expect(sw[0]).toMatch(/margin-left:\s*auto/);
    expect(sw[0]).toMatch(/justify-self:\s*auto/);
  });

  it('≥521px 桌面观感不变：仍是 92px 标签列 + 开关贴控件列首', () => {
    const row = globalRule(CSS, '.modal--editor .inline-field');
    expect(row).toMatch(/display:\s*grid/);
    expect(row).toMatch(/grid-template-columns:\s*var\(--editor-label-w\)\s+minmax\(0,\s*1fr\)/);
    const sw = globalRule(CSS, '.modal--editor .inline-field .switch');
    expect(sw).toMatch(/justify-self:\s*start/);
    expect(sw).not.toMatch(/margin-left:\s*auto/);
  });

  it('三行结构同构：农历 / 全天 / 完成 都是 label.inline-field，外面不再套 .field', () => {
    const rows = [...MODAL_JS.matchAll(/el\('label',\s*\{\s*class:\s*'inline-field'/g)];
    expect(rows.length).toBeGreaterThanOrEqual(3);
    // 农历行不能又回到 `.field` 包裹（0.8.42 前的写法会让窄档标签与开关上下堆叠）。
    expect(MODAL_JS).toMatch(/fields\.lunarRow = el\('label', \{ class: 'inline-field'/);
    expect(MODAL_JS).not.toMatch(/el\('div', \{ class: 'field' \}, \[\s*fields\.lunarRow/);
  });
});
