/**
 * 0.9.15 任务 F ·「手机宽档开关行统一」（守卫）
 *
 * 依据：`product/0.9.15-手机开关行统一-派单.md`
 * 1. ≤520px：农历 / 全天 / 完成三行统一「标签在左、开关靠右到行末、单行」。
 * 2. ≥521px：保持原状（92px 标签列 + 开关贴控件列首），逐像素不变。
 * 3. 不改 `modal.js` 结构：三行本来同构，只动 CSS。
 *
 * 说明：jsdom 没有布局，`getBoundingClientRect()` 恒为 0，所以这里断言「规则落在哪个媒体块、
 * 桌面规则有没有被挪动」与「三行结构同构」；真实 390×844 / 1280×800 的 x/y/右边缘读数在
 * 静态探针 `build-tmp/m915-taskF-probe3.html` 里量，写进 `code/M10-0.9.15-开关行统一-报告.md`。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

const LAYOUT_CSS = read('styles/layout.css');
const MODAL_JS = read('js/modal.js');

/** 先剥注释再解析：注释里出现的选择器/属性名不算规则。 */
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * 取出所有 `@media (max-width: 520px)` 块的内层文本。
 * 括号配平扫描，避免 `@media` 里的嵌套块被正则截断。
 */
function narrowBlocks(css) {
  const src = stripComments(css);
  const out = [];
  const re = /@media[^{]*max-width:\s*520px[^{]*\{/g;
  let m;
  while ((m = re.exec(src))) {
    let depth = 1;
    let i = re.lastIndex;
    const start = i;
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      i += 1;
    }
    out.push(src.slice(start, i - 1));
  }
  return out;
}

/** 去掉所有 @media 块，得到「无条件生效」的部分。 */
function withoutMedia(css) {
  const src = stripComments(css);
  let out = '';
  let depth = 0;
  let i = 0;
  while (i < src.length) {
    if (src.startsWith('@media', i)) {
      const brace = src.indexOf('{', i);
      if (brace === -1) break;
      out += src.slice(i, brace);
      i = brace;
      depth = 0;
      while (i < src.length) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}') {
          depth -= 1;
          if (depth === 0) { i += 1; break; }
        }
        i += 1;
      }
      continue;
    }
    out += src[i];
    i += 1;
  }
  return out;
}

/** 在给定文本里取某个选择器（精确到选择器文本）的全部声明。 */
function declsOf(text, selector) {
  const out = [];
  const re = new RegExp(`(^|[,{}])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(?=[,{])`, 'g');
  let m;
  while ((m = re.exec(text))) {
    const open = text.indexOf('{', m.index + m[0].length - 1);
    if (open === -1) continue;
    const close = text.indexOf('}', open);
    if (close === -1) continue;
    const head = text.slice(m.index, open);
    // 只认「该选择器是这条规则里的一支」：从上一个 } 或 { 到 { 之间包含它
    if (head.includes(selector)) out.push(text.slice(open + 1, close));
  }
  return out;
}

/** 三个行容器（农历 / 全天 / 完成）的 JS 片段。 */
function rowSnippet(varName) {
  const idx = MODAL_JS.indexOf(`${varName} = el('label', { class: 'inline-field'`);
  return idx === -1 ? '' : MODAL_JS.slice(idx, idx + 700);
}

describe('0.9.15 任务 F：≤520px 三行开关统一', () => {
  it('窄档媒体块里把 .modal--editor .inline-field 改成 flex（单行，标签左、开关右）', () => {
    const blocks = narrowBlocks(LAYOUT_CSS);
    expect(blocks.length).toBeGreaterThan(0);

    const all = blocks.join('\n');
    const inlineDecls = declsOf(all, '.modal--editor .inline-field');
    expect(inlineDecls.length).toBeGreaterThan(0);

    const combined = inlineDecls.join(';');
    expect(combined).toMatch(/display:\s*flex/);
    expect(combined).toMatch(/align-items:\s*center/);
  });

  it('窄档媒体块里开关 margin-left:auto，靠到行末', () => {
    const all = narrowBlocks(LAYOUT_CSS).join('\n');
    const swDecls = [
      ...declsOf(all, '.modal--editor .inline-field .switch'),
      ...declsOf(all, '.modal--editor .field > .inline-field .switch')
    ];
    expect(swDecls.length).toBeGreaterThan(0);
    expect(swDecls.join(';')).toMatch(/margin-left:\s*auto/);
  });

  it('桌面规则没被挪进媒体块：网格 92px 标签列 + 开关贴列首仍在无条件区', () => {
    const plain = withoutMedia(LAYOUT_CSS);
    const gridDecls = declsOf(plain, '.modal--editor .inline-field');
    expect(gridDecls.length).toBeGreaterThan(0);
    const grid = gridDecls.join(';');
    expect(grid).toMatch(/grid-template-columns:\s*var\(--editor-label-w\)\s+minmax\(0,\s*1fr\)/);
    expect(grid).toMatch(/display:\s*grid/);

    const swPlain = declsOf(plain, '.modal--editor .inline-field .switch').join(';');
    expect(swPlain).toMatch(/justify-self:\s*start/);
    // 开关到行末只在窄档出现，桌面绝不能有
    expect(swPlain).not.toMatch(/margin-left:\s*auto/);
  });

  it('三行仍是同一结构（label.inline-field = 标签 + 开关），本任务不改 modal.js', () => {
    expect(MODAL_JS.match(/class: 'inline-field'/g) || []).toHaveLength(3);

    for (const name of ['fields.lunarRow', 'fields.doneRow']) {
      const snip = rowSnippet(name);
      expect(snip, `${name} 应为 label.inline-field`).toBeTruthy();
      expect(snip).toMatch(/field__label/);
      expect(snip).toMatch(/class: 'switch'/);
    }
    // 全天那行是局部变量 allDayRow
    const allDay = rowSnippet('const allDayRow');
    expect(allDay).toBeTruthy();
    expect(allDay).toMatch(/field__label/);
    expect(allDay).toMatch(/class: 'switch'/);
  });
});
