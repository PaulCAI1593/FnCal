/**
 * 0.9.25（R24）：数字输入的唯一实现。
 *
 * 视觉统一 `.input` + `.input--number`；行为统一：必须有 min/max/step，
 * 越界夹到边界、空值或非数字回落上次有效值，然后才把 change 交给调用方。
 *
 * 用法：`guardNumberInput(input, { min, max })`，在创建后、挂业务 change 监听前调用，
 * 这样业务监听读到的已是合法值。
 */
import { el } from './dom.js';

export const NUMBER_CLASS = 'input input--number';

export function numberInput(props = {}) {
  const { className = '', onCommit, guard = true, ...rest } = props;
  const attrs = { ...rest, type: 'number', inputmode: 'numeric' };
  if (!attrs.class) attrs.class = `${NUMBER_CLASS}${className ? ` ${className}` : ''}`;
  if (attrs.value === undefined) attrs.value = '';
  const input = el('input', attrs);
  if (guard && (props.min !== undefined || props.max !== undefined)) {
    guardNumberInput(input, { min: props.min, max: props.max });
  }
  if (onCommit) input.addEventListener('change', () => onCommit(Number(input.value)));
  return input;
}

export function guardNumberInput(input, { min = -Infinity, max = Infinity } = {}) {
  if (input.__numGuard) return input;
  input.__numGuard = true;
  let last = String(input.value ?? '');
  function normalise() {
    const raw = String(input.value ?? '').trim();
    const n = Number(raw);
    if (raw === '' || !Number.isFinite(n)) {
      input.value = last;
      return;
    }
    const clamped = Math.min(max, Math.max(min, n));
    input.value = String(clamped);
    last = input.value;
  }
  input.addEventListener('change', normalise);
  input.addEventListener('blur', normalise);
  return input;
}
