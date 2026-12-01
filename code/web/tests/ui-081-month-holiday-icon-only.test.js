/**
 * 0.9.12（P8-3，0.9.8 显示审计 768-01-month）：
 * 768 宽（侧栏展开，格宽约 64）月视图里，节气名被压成半截：立冬 cw 6 / sw 20、
 * 小雪 cw 4 / sw 20。桌面档此前允许收缩并靠省略号，放不下时只剩一个笔画。
 * 修法：按实测判断——图标 + 间隔 + 名称放不进本格可用宽时只留图标
 * （`.is-icon-only`），完整名仍由 `aria-label` 与 `title` 给出；不出现半截字。
 * 这里用 jsdom + 假几何直接驱动 fitDesktopHolidayLabels（本机无无头浏览器）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { fitDesktopHolidayLabels } from '../src/js/views/month.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.join(here, '..', 'src', 'styles', 'views.css'), 'utf8');

function define(obj, prop, value) {
  Object.defineProperty(obj, prop, { configurable: true, value });
}

/**
 * 造一个日号行：日号（两天字符 20px）+ 节日/节气 chip（图标 12px、名称 20px）。
 * headWidth 是本格日号行可用宽。
 */
function makeHead({ headWidth, iconWidth = 12, nameWidth = 20, inline = false }) {
  const head = document.createElement('div');
  head.className = 'month__dayhead';
  const daynum = document.createElement('span');
  daynum.className = 'month__daynum';
  define(daynum, 'offsetWidth', 20);
  const chip = document.createElement('span');
  chip.className = 'month__holiday' + (inline ? ' month__holiday--inline' : '');
  const icon = document.createElement('span');
  icon.className = 'month__holiday-icon';
  define(icon, 'offsetWidth', inline ? 0 : iconWidth);
  const name = document.createElement('span');
  name.className = 'month__holiday-name';
  name.textContent = '立冬';
  define(name, 'scrollWidth', nameWidth);
  chip.append(icon, name);
  head.append(daynum, chip);
  define(head, 'clientWidth', headWidth);
  const root = document.createElement('div');
  root.append(head);
  return { root, head, chip };
}

describe('P8-3 节气/节日名放不下时只留图标', () => {
  it('768 档几何（可用 32px < 需要 36px）→ 加 is-icon-only', () => {
    // head 56 - 日号 20 - gap 4 = 32；图标 12 + 间隔 4 + 名称 20 = 36。
    const { root, chip } = makeHead({ headWidth: 56 });
    fitDesktopHolidayLabels(root);
    expect(chip.classList.contains('is-icon-only')).toBe(true);
  });

  it('格子够宽（可用 56px ≥ 36px）→ 保留名称', () => {
    const { root, chip } = makeHead({ headWidth: 80 });
    fitDesktopHolidayLabels(root);
    expect(chip.classList.contains('is-icon-only')).toBe(false);
  });

  it('≤520 的紧凑档 chip（--inline）不参与（那里由 fitCompactDayheads 缩放）', () => {
    const { root, chip } = makeHead({ headWidth: 56, inline: true });
    fitDesktopHolidayLabels(root);
    expect(chip.classList.contains('is-icon-only')).toBe(false);
  });

  it('幂等：变宽后重跑会撤销降级', () => {
    const { root, head, chip } = makeHead({ headWidth: 56 });
    fitDesktopHolidayLabels(root);
    expect(chip.classList.contains('is-icon-only')).toBe(true);
    define(head, 'clientWidth', 120);
    fitDesktopHolidayLabels(root);
    expect(chip.classList.contains('is-icon-only')).toBe(false);
  });

  it('降级只隐藏名称（CSS），图标仍在', () => {
    const rule = /\.month__holiday\.is-icon-only \.month__holiday-name\s*\{([^}]*)\}/.exec(css);
    expect(rule, '缺少 is-icon-only 的 CSS 规则').not.toBeNull();
    expect(rule[1]).toMatch(/display:\s*none/);
    // 图标不隐藏。
    expect(css).not.toMatch(/\.month__holiday\.is-icon-only\s+\.month__holiday-icon/);
  });
});
