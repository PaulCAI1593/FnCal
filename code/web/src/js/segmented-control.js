/**
 * 0.9.26（R30）：分段控件（`.segmented`）的唯一实现。
 *
 * 现状：本仓库里分段控件有六份各自手写（account-dialog、ai-settings、app、
 * data-io、modal、backup-settings）。R30 起新需求只改这一份共用件，旧的六份
 * 留作技术债逐步并入，不许再复制。
 *
 * 选项可带 `short`：窄屏（≤360px）只显示短文案，桌面与 ≥390 显示完整文案。
 * 短文案走 i18n 键，由调用方传进来；按钮的 `aria-label` 始终是完整文案，
 * 读屏不受缩写影响。
 */
import { el } from './dom.js';

/**
 * @param {object} options
 * @param {string} [options.className] 附加类名（默认 'segmented'）。
 * @param {string} [options.ariaLabel] 组名，读屏用。
 * @param {string} [options.role] 组的 role，默认 'radiogroup'。
 * @param {Array<{value: string, label: string, short?: string, ariaLabel?: string, data?: object}>} options.items
 * @param {string} [options.value] 当前值。
 * @param {(value: string) => void} [options.onPick] 选中回调。
 * @returns {HTMLElement & {setValue: (v: string) => void, setDisabled: (on: boolean) => void}}
 */
export function segmentedControl({
  className = 'segmented',
  ariaLabel = '',
  role = 'radiogroup',
  items = [],
  value,
  onPick,
} = {}) {
  const group = el('div', { class: className, role, 'aria-label': ariaLabel });
  const buttons = [];
  let current = value;

  function paint() {
    buttons.forEach((button, index) => {
      button.setAttribute('aria-checked', String(items[index].value === current));
    });
  }

  items.forEach((item) => {
    const full = item.label;
    const attrs = { type: 'button', role: 'radio', 'aria-label': item.ariaLabel || full };
    if (item.data) Object.assign(attrs, item.data);
    const button = el('button', attrs);
    if (item.short && item.short !== full) {
      // 两个文字节点并存，窄屏由 CSS 切换；textContent 两份都有，别拿它比对文案。
      button.append(
        el('span', { class: 'segmented__label-full', text: full }),
        el('span', { class: 'segmented__label-short', text: item.short }),
      );
    } else {
      button.textContent = full;
    }
    button.addEventListener('click', () => {
      if (button.disabled) return;
      current = item.value;
      paint();
      if (onPick) onPick(item.value);
    });
    group.append(button);
    buttons.push(button);
  });

  // 方向键在组内移动并选中，与既有分段控件行为一致。
  group.addEventListener('keydown', (event) => {
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    let next = index;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % buttons.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + buttons.length) % buttons.length;
    else return;
    event.preventDefault();
    buttons[next].focus();
    buttons[next].click();
  });

  paint();
  group.setValue = (next) => {
    current = next;
    paint();
  };
  group.setDisabled = (on) => {
    for (const button of buttons) button.disabled = Boolean(on);
  };
  return group;
}
