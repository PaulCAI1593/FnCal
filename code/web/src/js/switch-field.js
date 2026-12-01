/**
 * 0.9.25（R24）：开关唯一实现。
 *
 * 结构固定为 `.switch` 内「原生 checkbox（role=switch）→ switch__track → switch__thumb」，
 * 与 base.css 的 `~` 兄弟选择器一致；键盘 Tab 可达、Space 切换由原生 checkbox 负责。
 *
 * 三种取用方式：
 * - `switchField(options)`：一次建好，返回 `{ input, node }`（需要读 input.checked 的调用点用这个）；
 * - `switchNode(input)`：已有 input 时只包外壳（弹窗里 input 先建、后挂行）；
 * - `switchToggle(checked, ariaLabel, onChange)`：旧 `account-dialog.js` 签名，返回 node。
 */
import { el } from './dom.js';

export function switchNode(input) {
  return el('label', { class: 'switch' }, [
    input,
    el('span', { class: 'switch__track' }),
    el('span', { class: 'switch__thumb' }),
  ]);
}

/** 只建原生 input（外壳由调用方用 `switchNode()` 包），用于「input 先建、后挂行」的调用点。 */
export function switchInput({ checked = false, ariaLabel = '', disabled = false, name = '', id = '', dataset = {}, onChange } = {}) {
  const input = el('input', {
    type: 'checkbox',
    role: 'switch',
    checked: Boolean(checked),
    disabled: Boolean(disabled),
    'aria-label': ariaLabel,
    name,
    id,
    dataset,
  });
  if (onChange) input.addEventListener('change', () => onChange(input.checked));
  return input;
}

export function switchField(options = {}) {
  const input = switchInput(options);
  return { input, node: switchNode(input) };
}

export function switchToggle(checked, ariaLabel, onChange) {
  return switchField({ checked, ariaLabel, onChange }).node;
}
