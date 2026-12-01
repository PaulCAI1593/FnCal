/**
 * 0.9.23（R10）：重复下拉的菜单滚轮滚不动
 *
 * 根因：onViewportChange 无参、捕获阶段挂在 window 上，菜单自身是 overflow-y:auto
 * 的滚动容器，滚它产生的 scroll 事件冒泡到 window 后被当成「页面滚动」→ 直接 close。
 *
 * 断言：
 *  R10-1 菜单自身滚动（target = 菜单）不关闭；
 *  R10-2 菜单内子节点滚动（target 在菜单里）不关闭；
 *  R10-3 页面滚动仍关闭（target 不在菜单里）；
 *  R10-4 resize 仍关闭（无 target 或 target=window）；
 *  R10-5 CSS：菜单加 overscroll-behavior: contain，杜绝滚动接力；
 *  R10-6 内部滚动后点击条目仍能选中（不回归）。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enhanceSelect } from '../src/js/select-listbox.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(path.resolve(HERE, '..', 'src/styles/calendar.css'), 'utf8');

function makeSelect(options, { value } = {}) {
  const select = document.createElement('select');
  select.setAttribute('aria-label', '测试');
  for (const [optValue, text] of options) {
    const option = document.createElement('option');
    option.value = optValue;
    option.textContent = text;
    select.append(option);
  }
  if (value !== undefined) select.value = value;
  document.body.append(select);
  return select;
}

const trigger = () => document.querySelector('.select-listbox__trigger');
const menu = () => document.querySelector('.select-listbox__menu');
const options = () => [...document.querySelectorAll('.select-listbox__option')];

function block(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = CSS.match(new RegExp(`(^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  return m ? m[2] : null;
}

describe('0.9.23 R10 下拉菜单内部滚动', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('R10-1 菜单自身滚动不关闭', () => {
    makeSelect([['a', '甲'], ['b', '乙']], { value: 'a' });
    enhanceSelect(document.querySelector('select'));
    trigger().click();
    expect(menu().hidden).toBe(false);

    menu().dispatchEvent(new Event('scroll', { bubbles: true }));

    expect(menu().hidden).toBe(false);
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
  });

  it('R10-2 菜单内子节点的滚动不关闭', () => {
    makeSelect([['a', '甲'], ['b', '乙']], { value: 'a' });
    enhanceSelect(document.querySelector('select'));
    trigger().click();

    options()[1].dispatchEvent(new Event('scroll', { bubbles: true }));

    expect(menu().hidden).toBe(false);
  });

  it('R10-3 页面滚动仍关闭（避免 fixed 菜单与触发器脱节）', () => {
    makeSelect([['a', '甲'], ['b', '乙']], { value: 'a' });
    enhanceSelect(document.querySelector('select'));
    trigger().click();

    document.documentElement.dispatchEvent(new Event('scroll', { bubbles: true }));

    expect(menu().hidden).toBe(true);
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('R10-4 缩放（resize）仍关闭', () => {
    makeSelect([['a', '甲'], ['b', '乙']], { value: 'a' });
    enhanceSelect(document.querySelector('select'));
    trigger().click();

    window.dispatchEvent(new Event('resize'));

    expect(menu().hidden).toBe(true);
  });

  it('R10-5 CSS：菜单加 overscroll-behavior: contain', () => {
    const box = block('.select-listbox__menu');
    expect(box).not.toBeNull();
    expect(box).toContain('overscroll-behavior: contain');
  });

  it('R10-6 内部滚动后仍可点选', () => {
    const select = makeSelect([['a', '甲'], ['b', '乙']], { value: 'a' });
    enhanceSelect(select);
    trigger().click();

    menu().dispatchEvent(new Event('scroll', { bubbles: true }));
    options()[1].click();

    expect(select.value).toBe('b');
    expect(menu().hidden).toBe(true);
  });
});
