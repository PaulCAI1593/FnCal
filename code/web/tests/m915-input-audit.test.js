/**
 * 0.9.15 任务 E ·「新建标签」输入框高度与宽度走查（守卫）
 *
 * 依据：
 * - `design/0.9.15-输入框高度与宽度走查-规格.md` §1/§2/§4/§5（8,522 B）
 * - `product/0.9.15-输入框走查三点裁定.md`（三条裁定）
 *
 * 口径：
 * 1. `.tag-editor__emoji-input { max-width: 280px }` 整条删除，Emoji 框与名称框同宽
 *    （规格 §2.2-1；旧行号 :4818）。
 * 2. `.tag-editor__group-trigger` 桌面 `min-height: 36px`；≤520 档保留 44（裁定 ①②）。
 * 3. 设置链 `.settings__row .input/.select` 高度一律 36px（0.9.13 §1，全库守卫）。
 * 4. `security-settings.js` 两处 PEM 文本域类由 `.input` 改 `.textarea`，外观不变
 *    （裁定 ③：`.security-pem` 补等价高度）。
 *
 * 说明：jsdom 没有布局，`getBoundingClientRect()` 恒为 0，所以这里断言「规则与类」；
 * 真实 1280×800 / 390×844 的 36px 与等宽读数在静态探针页里量，写进报告。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { createStore, setTagRegistry, DEFAULT_SETTINGS } from '../src/js/store.js';
import { createTagsPage } from '../src/js/tags-settings.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');
const CALENDAR_CSS = read('styles/calendar.css');
const BASE_CSS = read('styles/base.css');
const TAGS_JS = read('js/tags-settings.js');
const SECURITY_JS = read('js/security-settings.js');

/** 先剥注释再解析规则：注释里出现的选择器名不算规则（否则 `^选择器$` 永远取不到块）。 */
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const CALENDAR_RULES = stripComments(CALENDAR_CSS);

/** 取某个选择器在 CSS 里的全部声明块（无嵌套，够本任务用）。 */
function ruleBlocks(css, selectorRe) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const selectors = m[1].split(',').map((s) => s.trim());
    if (selectors.some((s) => selectorRe.test(s))) out.push(m[2]);
  }
  return out;
}

const kvStub = () => ({
  get: vi.fn(async () => null),
  set: vi.fn(async () => {}),
  del: vi.fn(async () => {}),
  list: vi.fn(async () => []),
});

function makeStore() {
  const store = createStore(kvStub(), { tagsApi: { list: vi.fn(async () => ({ tags: [] })) } });
  store.getSettings = () => ({ ...DEFAULT_SETTINGS });
  store.getCalendars = () => [];
  store.getTags = () => [];
  return store;
}

describe('0.9.15 任务 E：标签对话框输入框（类与规则）', () => {
  let page;
  let host;

  beforeEach(() => {
    setTagRegistry([]);
    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(() => {
    document.body.replaceChildren();
    setTagRegistry([]);
  });

  function openEditor() {
    page = createTagsPage({ store: makeStore(), toast: vi.fn() });
    host.append(page.page);
    page.page.querySelector('.tag-page__create').click();
    return document.querySelector('.tag-editor');
  }

  it('Emoji 输入框不再挂 tag-editor__emoji-input（只剩裸 .input）', () => {
    openEditor();
    const rows = [...document.querySelectorAll('.tag-editor .settings__row')];
    expect(rows).toHaveLength(3);
    const emojiInput = rows[2].querySelector('input');
    expect(emojiInput).toBeTruthy();
    expect(emojiInput.className).toBe('input');
  });

  it('CSS 里已无 .tag-editor__emoji-input 规则（max-width:280px 整条删除）', () => {
    expect(CALENDAR_CSS).not.toMatch(/\.tag-editor__emoji-input/);
    expect(TAGS_JS).not.toMatch(/tag-editor__emoji-input/);
  });

  it('分组触发钮桌面 min-height 为 36px（触屏 ≤520 档保留 44）', () => {
    const blocks = ruleBlocks(CALENDAR_RULES, /^\.tag-editor__group-trigger$/);
    expect(blocks.length).toBeGreaterThan(0);
    // 第一条是主块（不在媒体查询里），必须是 36。
    expect(blocks[0]).toMatch(/min-height:\s*36px/);
    // 裁定 ②：媒体块条件原文 = @media (max-width: 520px)，属宽度档，保留 44。
    // 逐个 @media 块找：文件里有多处 520 档，第一条不一定含触发钮。
    const mediaBlocks = [...CALENDAR_RULES.matchAll(/@media\s*\(max-width:\s*520px\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]);
    const hit = mediaBlocks.filter((b) => /\.tag-editor__group-trigger\s*\{[^}]*\}/.test(b));
    expect(hit.length).toBeGreaterThan(0);
    expect(hit[0]).toMatch(/\.tag-editor__group-trigger\s*\{[^}]*min-height:\s*44px/);
  });

  it('设置链守卫：.settings__row .input/.select 高度 36px，且无别的规则改写', () => {
    const blocks = ruleBlocks(CALENDAR_RULES, /^\.settings__row \.(?:input|select)$/);
    expect(blocks.length).toBe(1);
    expect(blocks[0]).toMatch(/height:\s*36px/);
    // 全库：不允许出现别的 .settings__row .input 高度覆盖
    const overrides = [...CALENDAR_RULES.matchAll(/\.settings__row\s+\.input[^{]*\{([^}]*)\}/g)]
      .map((m) => m[1])
      .filter((decl) => /(?:^|[;\s])height:/.test(decl) && !/height:\s*36px/.test(decl));
    expect(overrides).toEqual([]);
    // base.css 的 38px 只给非设置弹窗：36px 由 calendar.css 覆盖，两处都在。
    expect(BASE_CSS).toMatch(/\.input,\s*\n\.textarea,\s*\n\.select\s*\{[^}]*height:\s*38px/);
  });

  it('三行控件同源：名称与 Emoji 都是 .settings__row .input，分组钮单列 36', () => {
    openEditor();
    const rows = [...document.querySelectorAll('.tag-editor .settings__row')];
    const nameInput = rows[0].querySelector('input');
    const trigger = rows[1].querySelector('.tag-editor__group-trigger');
    const emojiInput = rows[2].querySelector('input');
    expect(nameInput.classList.contains('input')).toBe(true);
    expect(emojiInput.classList.contains('input')).toBe(true);
    expect(trigger.classList.contains('input')).toBe(true);
    // 除 group-trigger 外，另两框的类完全一致 → 同宽同高（宽由 CSS 列 100% 决定）。
    expect(emojiInput.className).toBe(nameInput.className);
  });

  it('PEM 文本域改用 .textarea，且 .security-pem 补等价高度不变外观', () => {
    expect(SECURITY_JS).not.toMatch(/class:\s*'input security-pem'/);
    expect([...SECURITY_JS.matchAll(/class:\s*'textarea security-pem'/g)]).toHaveLength(2);
    const blocks = ruleBlocks(CALENDAR_RULES, /^\.security-pem$/);
    expect(blocks.length).toBe(1);
    // 裁定 ③：改类前是 base 的 38px 被 min-height 88 夹到 88；改后显式 height:88px 等价。
    expect(blocks[0]).toMatch(/height:\s*88px/);
    expect(blocks[0]).toMatch(/min-height:\s*88px/);
  });
});
