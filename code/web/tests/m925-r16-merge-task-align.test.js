/**
 * 0.9.25 R16：「任务日历 / 我的任务」值列与标签同基线
 *
 * 根因：标签 `.settings__label` 有 `padding-top: 8px` + `line-height: 20px`，
 * 值列是裸 `span`，首行比标签高 8px。修法：值加 `settings__value` 类，
 * 规则照抄标签的 8 / 20；不改 `.settings__row { align-items: start }`。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.resolve(HERE, '..', rel), 'utf8');
const ACCOUNT = read('src/js/account-dialog.js');
const CSS = read('src/styles/calendar.css');

function block(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : '';
}

describe('0.9.25 R16 任务日历行基线', () => {
  it('R16-1 任务日历的值带 settings__value 类', () => {
    expect(ACCOUNT).toContain("const mergeTaskName = el('span', { class: 'settings__merge-task settings__value' });");
    // 「合并到的日历」值列是下拉，不该再套一层 baseline 内边距。
    const seg = ACCOUNT.slice(ACCOUNT.indexOf('const mergeDetail'), ACCOUNT.indexOf('const mergeDetail') + 900);
    expect(seg).toContain('mergeSelectBox');
    // 全文件只有「任务日历」这一处值需要 baseline 内边距。
    expect((ACCOUNT.match(/settings__value/g) || []).length).toBe(2); // 注释 1 + class 1
  });

  it('R16-2 规则与标签同值：padding-top 8 + 行高 20', () => {
    const rule = block(CSS, '.settings__value');
    expect(rule).toContain('padding-top: 8px');
    expect(rule).toContain('line-height: 20px');
    // 标签侧的口径没变（改了就说明走错了方向）。
    const label = block(CSS, '.settings__label');
    expect(label).toContain('padding-top: 8px');
    expect(label).toContain('line-height: 20px');
  });

  it('R16-3 行容器仍是 start 对齐，≤430 单列规则不受影响', () => {
    expect(block(CSS, '.settings__row')).toContain('align-items: start');
    const media = CSS.slice(CSS.indexOf('@media (max-width: 430px)'));
    expect(media.slice(0, 400)).toMatch(/\.settings__row\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  });
});
