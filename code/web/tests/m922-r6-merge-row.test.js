/**
 * 0.9.22 R6：合并明细两行改用设置页统一网格
 * （旧 `settings__merge-row` / `settings__merge-label` 无样式，标签与控件各占一行）。
 *
 * 断言：
 *  R6-1 两行都用 `.settings__row` + `.settings__label` + `.settings__control`；
 *  R6-2 旧专用行/标签类全库 0 命中；
 *  R6-3 统一网格列宽 112px + minmax(0,1fr)，下拉 width:100% 不溢出；
 *  R6-4 DOM 顺序仍是「任务日历」→「合并到的日历」，Tab 顺序不变；
 *  R6-5 ≤430px 单列规则仍在（390 下按设置页全局口径标签在上）。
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

describe('0.9.22 R6 合并明细行对齐', () => {
  it('R6-1 两行走统一设置网格', () => {
    expect(ACCOUNT).toContain("const mergeDetail = el('div', { class: 'settings__merge-detail' }, [");
    const seg = ACCOUNT.slice(ACCOUNT.indexOf('const mergeDetail'), ACCOUNT.indexOf('const mergeDetail') + 900);
    expect((seg.match(/class: 'settings__row'/g) || []).length).toBe(2);
    expect((seg.match(/class: 'settings__label'/g) || []).length).toBe(2);
    expect((seg.match(/class: 'settings__control'/g) || []).length).toBe(2);
    expect(seg).toContain("text: t('settings.caldav.merge.taskCalendar')");
    expect(seg).toContain("text: t('settings.caldav.merge.calendar')");
  });

  it('R6-2 旧专用类无残留', () => {
    expect(ACCOUNT).not.toContain('settings__merge-row');
    expect(ACCOUNT).not.toContain('settings__merge-label');
    expect(CSS).not.toContain('settings__merge-row');
    expect(CSS).not.toContain('settings__merge-label');
  });

  it('R6-3 网格列宽与下拉满宽', () => {
    expect(block(CSS, '.settings__row')).toContain('grid-template-columns: 112px minmax(0, 1fr)');
    expect(block(CSS, '.settings__control .select')).toContain('width: 100%');
  });

  it('R6-4 DOM 顺序：任务日历在前、合并到的日历在后', () => {
    const iTask = ACCOUNT.indexOf("text: t('settings.caldav.merge.taskCalendar')");
    const iCal = ACCOUNT.indexOf("text: t('settings.caldav.merge.calendar')");
    expect(iTask).toBeGreaterThan(0);
    expect(iCal).toBeGreaterThan(iTask);
    // 下拉仍在第二行值列里，切 tab 时先到任务日历文本、再到下拉。
    const seg = ACCOUNT.slice(iTask, iCal + 200);
    expect(seg).toContain('mergeSelectBox');
  });

  it('R6-5 ≤430px 仍走设置页单列规则', () => {
    const media = CSS.slice(CSS.indexOf('@media (max-width: 430px)'));
    expect(media.slice(0, 400)).toMatch(/\.settings__row\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  });
});
