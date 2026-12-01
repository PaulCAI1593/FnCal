/**
 * 0.9.25（R20）：自动备份五个控件统一 132×36、左缘对齐，≤520 单列铺满。
 *
 * 作用域只到 `.backup-schedule`，不许动全局数字框宽度（`.settings__row .input--number`
 * 仍是 96px）与附件配额 `.attachment-quota__gb`。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const js = readFileSync(join(root, 'src/js/backup-settings.js'), 'utf8');
const css = readFileSync(join(root, 'src/styles/calendar.css'), 'utf8');

/** 取出某个选择器的规则体（第一个匹配）。 */
function ruleBody(selector) {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) return '';
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

describe('0.9.25 R20 自动备份控件尺寸', () => {
  it('R20-1 备份表单带作用域类', () => {
    expect(js).toContain("class: 'settings__stack backup-schedule'");
    expect(js.match(/settings__stack backup-schedule/g).length).toBe(1);
  });

  it('R20-2 五个控件统一 132 宽、36 高、左缘对齐', () => {
    const body = ruleBody('.backup-schedule .settings__control > *');
    expect(body).toMatch(/width:\s*132px/);
    expect(body).toMatch(/min-height:\s*36px/);
    expect(css).toContain('.backup-schedule .settings__control {');
    expect(css).toContain('align-items: flex-start;');
  });

  it('R20-3 ≤520 单列铺满', () => {
    const media = css.slice(css.indexOf('@media (max-width: 520px)'));
    const block = media.slice(0, media.indexOf('\n}'));
    expect(block).toContain('.backup-schedule .settings__control > *');
    expect(block).toMatch(/width:\s*100%/);
  });

  it('R20-4 不改全局数字框与附件配额宽度', () => {
    expect(ruleBody('.settings__row .input--number')).toMatch(/width:\s*96px/);
    expect(css).not.toContain('.backup-schedule .input--number');
    // 0.9.26 R30：附件配额框不再单独定宽，跟 40/20 一样走 `.folder-field__row .input` 的 flex。
    expect(css).not.toContain('.attachment-quota__gb {');
    expect(ruleBody('.folder-field__row .input')).toMatch(/flex:\s*1 1 12em/);
  });
});
