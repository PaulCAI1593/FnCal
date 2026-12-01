/**
 * 0.9.9 P2：设置页排版语言统一（design/0.9.9-设置页排版语言.md）的静态断言。
 *
 * 只读源码文本做断言，不渲染 DOM、不起浏览器。覆盖派单要求补的四类：
 *  1. 分页线（.settings__section + 1px 线 + --sp-4），不再有卡片（background + border-radius）；
 *  2. 标签列 112px 字面量唯一、缩进子区 124px；
 *  3. 全库没有 var(--line)（该 token 从未定义）；
 *  4. 触屏 hover:none 只扩命中区到 44px，且 ≤400px 行改单列。
 * 另加：旧类名在源码里 0 命中（注释剥掉后再查）、节标题 h3、五个设置页签都走同一骨架。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';

const root = `${process.cwd()}`;
const srcDir = `${root}/src`;
const styleDir = `${srcDir}/styles`;
const jsDir = `${srcDir}/js`;

const read = (abs) => readFileSync(abs, 'utf8');

/** 剥掉块注释与整行 `//` 注释：只查真实代码，注释里允许出现「原 xxx」这类历史说明。 */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const cssFiles = readdirSync(styleDir).filter((f) => f.endsWith('.css'));
const jsFiles = readdirSync(jsDir).filter((f) => f.endsWith('.js'));

const allCss = cssFiles.map((f) => ({ name: f, text: read(`${styleDir}/${f}`) }));
const allJs = jsFiles.map((f) => ({ name: f, text: read(`${jsDir}/${f}`) }));

const calendarCss = read(`${styleDir}/calendar.css`);

describe('0.9.9 P2 分页线结构', () => {
  it('节与节之间是 1px 分页线 + --sp-4 间距，不是卡片', () => {
    expect(calendarCss).toMatch(/\.settings__section\s*\+\s*\.settings__section\s*\{[^}]*border-top:\s*1px solid var\(--border\)/);
    expect(calendarCss).toMatch(/\.settings__section\s*\+\s*\.settings__section\s*\{[^}]*margin-top:\s*var\(--sp-4\)/);
    expect(calendarCss).toMatch(/\.settings__section\s*\+\s*\.settings__section\s*\{[^}]*padding-top:\s*var\(--sp-4\)/);
  });

  it('.settings__section 自身不带卡片外观（无 background / border-radius）', () => {
    const block = calendarCss.match(/\.settings__section\s*\{([^}]*)\}/);
    expect(block).toBeTruthy();
    expect(block[1]).not.toMatch(/background|border-radius|box-shadow/);
  });

  it('节标题顶层定义只有一份，且是 14px / 600 / --text', () => {
    // 作用域内的覆盖（.proposals-panel .settings__section-title）允许存在，顶层定义必须唯一。
    const defs = allCss.reduce((n, f) => n + (f.text.match(/(^|\n)\.settings__section-title\s*\{/g) || []).length, 0);
    expect(defs).toBe(1);
    const block = calendarCss.match(/\.settings__section-title\s*\{([^}]*)\}/);
    expect(block[1]).toMatch(/font-size:\s*var\(--fs-md\)/);
    expect(block[1]).toMatch(/font-weight:\s*600/);
    expect(block[1]).toMatch(/color:\s*var\(--text\)/);
  });
});

describe('0.9.9 P2 标签列与缩进', () => {
  it('标签列字面量只有 112px（全库唯一）', () => {
    const hits = allCss.filter((f) => /112px/.test(f.text)).map((f) => f.name);
    expect(hits).toEqual(['calendar.css']);
    expect(calendarCss).toMatch(/\.settings__row\s*\{[^}]*grid-template-columns:\s*112px minmax\(0, 1fr\)/);
  });

  it('缩进子区与控件列对齐（112 + 12 = 124px）', () => {
    expect(calendarCss).toMatch(/\.settings__sub\s*\{[^}]*padding-left:\s*124px/);
  });
});

describe('0.9.9 P2 令牌与触屏', () => {
  it('全库没有 var(--line)（未定义 token）', () => {
    const offenders = allCss.filter((f) => f.text.includes('var(--line)')).map((f) => f.name);
    expect(offenders).toEqual([]);
    const jsOffenders = allJs.filter((f) => f.text.includes('var(--line)')).map((f) => f.name);
    expect(jsOffenders).toEqual([]);
  });

  it('触屏只按 hover:none 判断，且只把命中区扩到 44px', () => {
    const block = calendarCss.match(/@media \(hover: none\)\s*\{([\s\S]*?)\n\}/);
    expect(block).toBeTruthy();
    const body = block[1];
    expect(body).toMatch(/\.settings__row\s*\{[^}]*min-height:\s*44px/);
    expect(body).toMatch(/\.settings__checkbox/);
    expect(body).toMatch(/\.settings__tabs button/);
    expect(body).toMatch(/\.tag-table__action/);
    // 「只扩命中区」：44px 只出现在 min-height，不许改视觉高度（height）。
    expect(body).not.toMatch(/^\s*height:\s*44px/m);
  });

  it('≤430px 行改单列；≤520px 只关掉页签高度限制', () => {
    expect(calendarCss).toMatch(/@media \(max-width: 430px\)\s*\{[\s\S]*?\.settings__row\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(calendarCss).toMatch(/@media \(max-width: 520px\)\s*\{\s*\.settings__pages\s*\{\s*max-height:\s*none;/);
  });
});

describe('0.9.9 P2 旧类名清零', () => {
  const oldClasses = [
    'account-section',
    'admin-section',
    'backup__block',
    'backup__row',
    'backup__label',
    'backup__check',
    'backup__fields',
    'ai-section',
    'field__hint',
    'admin-hint',
  ];

  it('源码（剥注释后）不再出现任何旧类名', () => {
    const offenders = [];
    for (const f of [...allCss, ...allJs]) {
      const text = stripComments(f.text);
      for (const cls of oldClasses) {
        const re = new RegExp(`(^|[^\\w-])${cls.replace(/[-_]/g, '[-_]')}(?![\\w-])`);
        if (re.test(text)) offenders.push(`${f.name}: ${cls}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('account-hint 只保留功能修饰符（--security），其余已并入 settings__hint', () => {
    const text = stripComments(calendarCss + read(`${styleDir}/layout.css`));
    expect(text).not.toMatch(/\.account-hint\s*[,{]/);
    expect(text).toMatch(/\.account-hint--security\s*\{/);
  });
});

describe('0.9.9 P2 覆盖五个页签 + 账号安全 + 备份 + 管理员弹窗', () => {
  const files = [
    ['account-dialog.js', /class: 'settings__section'/],
    ['ai-settings.js', /class: 'settings__section/],
    ['backup-settings.js', /class: 'settings__section'/],
    ['admin-users.js', /settings__section-title/],
  ];

  it.each(files)('%s 使用统一骨架', (name, re) => {
    const text = read(`${jsDir}/${name}`);
    expect(re.test(text)).toBe(true);
  });

  it('节标题统一用 h3（不再有 h2.settings__section-title）', () => {
    const h2 = allJs.filter((f) => /el\('h2',\s*\{\s*class:\s*'settings__section-title/.test(f.text));
    expect(h2.map((f) => f.name)).toEqual([]);
    const h3 = allJs.reduce((n, f) => n + (f.text.match(/el\('h3',\s*\{\s*class:\s*'settings__section-title/g) || []).length, 0);
    expect(h3).toBeGreaterThanOrEqual(10);
  });
});
