/**
 * 0.9.25 R24：控件写法归一
 *
 * 五类控件各留一套入口（0.9.25 R24 验收口径）：
 * 1) 日期：只走 `date-field.js` 的 `createDateFieldButton`（原生 date 只作隐藏真值）。
 * 2) 时间：只走 `time-field.js`。
 * 3) 数字：只走 `number-field.js` 的 `numberInput` + `guardNumberInput`，类名 `input--number`。
 * 4) 开关：只走 `switch-field.js`。
 * 5) 单选：只走 `radio-field.js`。
 * 另：`select-listbox.js` 的弹层几何改走 `floating-layer.js`，R10 的「菜单内滚动不关闭」保留。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { numberInput, guardNumberInput } from '../src/js/number-field.js';
import { createDateFieldButton } from '../src/js/date-field.js';
import { switchField } from '../src/js/switch-field.js';
import { radioInput, radioRow } from '../src/js/radio-field.js';

const here = dirname(fileURLToPath(import.meta.url));
const jsDir = join(here, '../src/js');
const read = (name) => readFileSync(join(jsDir, name), 'utf8');
const allSources = () =>
  readdirSync(jsDir)
    .filter((f) => f.endsWith('.js'))
    .map((f) => ({ file: f, text: read(f) }));

describe('R24 控件写法归一', () => {
  it('R24-1 日期只有一个入口：裸 type=date 只出现在 date-field.js', () => {
    const offenders = allSources()
      .filter(({ file, text }) => file !== 'date-field.js' && /type:\s*'date'/.test(text))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);

    for (const file of ['modal.js', 'recurrence-dialog.js', 'search.js']) {
      expect(read(file)).toContain('createDateFieldButton');
    }
    expect(read('modal.js')).not.toContain('openDatePopover(');
  });

  it('R24-2 时间只有一个入口：裸 type=time 只出现在 time-field.js', () => {
    const offenders = allSources()
      .filter(({ file, text }) => file !== 'time-field.js' && /type:\s*'time'/.test(text))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it('R24-3 数字只有一个入口：裸 type=number 只出现在 number-field.js，且都带 input--number', () => {
    const offenders = allSources()
      .filter(({ file, text }) => file !== 'number-field.js' && /type:\s*'number'/.test(text))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);

    for (const file of ['account-dialog.js', 'ai-settings.js', 'backup-settings.js', 'recurrence-dialog.js', 'security-settings.js']) {
      const src = read(file);
      expect(src.includes('numberInput') || src.includes('input--number')).toBe(true);
    }
  });

  it('R24-4 开关只有一个入口：六个调用点都从 switch-field.js 取', () => {
    for (const file of ['account-dialog.js', 'ai-settings.js', 'backup-settings.js', 'security-settings.js', 'modal.js', 'app.js']) {
      expect(read(file)).toContain("from './switch-field.js'");
    }
    expect(() => switchField({ checked: true, ariaLabel: 'x' })).not.toThrow();
  });

  it('R24-5 单选只有一个入口：裸 type=radio 不出现在 radio-field.js 之外', () => {
    const offenders = allSources()
      .filter(({ file, text }) => file !== 'radio-field.js' && /type:\s*'radio'/.test(text))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
    const node = radioRow(radioInput({ name: 'n', value: 'a' }), document.createTextNode('A'));
    expect(node.className).toBe('radio-row');
    expect(node.querySelector('input').className).toContain('sr-only');
  });

  it('R24-6 下拉弹层改走 floating-layer，R10 的菜单内滚动保护仍在', () => {
    const src = read('select-listbox.js');
    expect(src).toContain('createFloatingLayer');
    expect(src).not.toContain('function placeMenu');
    expect(src).toContain('menu.contains(event.target)');
  });

  it('R24-7 数字框行为：越界夹到边界、空值回落上次有效值', () => {
    const input = numberInput({ value: '5', min: 2, max: 10, step: 1 });
    document.body.append(input);
    input.value = '99';
    input.dispatchEvent(new Event('change'));
    expect(input.value).toBe('10');
    input.value = '';
    input.dispatchEvent(new Event('change'));
    expect(input.value).toBe('10');
    const plain = document.createElement('input');
    plain.value = '7';
    guardNumberInput(plain, { min: 1, max: 9 });
    plain.value = 'abc';
    plain.dispatchEvent(new Event('change'));
    expect(plain.value).toBe('7');
  });

  it('R24-8 日期框键盘可聚焦、真值隐藏、农历副行可开', () => {
    const field = createDateFieldButton({ value: '2026-11-26', ariaLabel: '开始日期', lunar: () => true, subText: 'solar' });
    document.body.append(field.node);
    const btn = field.node.querySelector('button');
    expect(btn.tagName).toBe('BUTTON');
    expect(btn.getAttribute('aria-haspopup')).toBe('dialog');
    expect(field.input.type).toBe('date');
    expect(field.input.getAttribute('tabindex')).toBe('-1');
    expect(field.input.getAttribute('aria-label')).toBe('开始日期');
    expect(field.node.querySelector('.date-field__sub').textContent).toBe('11/26');
  });
});
