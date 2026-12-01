/**
 * 0.9.25（R24）：表单型单选的唯一实现。
 *
 * 原生 radio 只作真值（`.sr-only`，键盘仍可达：Tab 进入组、方向键切换），
 * 可见部分是 `.radio-row__dot`。表示视图 / 范围 / 模式的 ≤4 项选择仍用 `.segmented`，
 * 不用本组件。
 */
import { el } from './dom.js';

export function radioInput({ name, value, checked = false, onChange, ariaLabel = '' } = {}) {
  const input = el('input', {
    type: 'radio',
    class: 'sr-only',
    name,
    value,
    checked: Boolean(checked),
    'aria-label': ariaLabel,
  });
  if (onChange) input.addEventListener('change', () => onChange(input.checked));
  return input;
}

/** 一行单选：原生 radio（隐藏）+ 圆点 + 文案节点。 */
export function radioRow(input, labelNode) {
  return el('label', { class: 'radio-row' }, [
    input,
    el('span', { class: 'radio-row__dot', 'aria-hidden': 'true' }),
    labelNode,
  ]);
}
