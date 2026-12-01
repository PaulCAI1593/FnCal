// 0.9.22 R5：文件选择自绘组件（0.9.13 §4 方案从 backup-settings 抽出共用）。
//
// 原生 input 仍在 tab 序列里（sr-only 不移出焦点流），视觉由 `.settings__file__btn`
// 承担；label 包住 input，点按钮即开系统文件框。调用方拿 `{ node, input }`，
// 需要读文件内容时在 `input` 上自行加 change 监听（组件只负责文件名与清除）。

import { el } from './dom.js';

/**
 * @param {{ accept: string, buttonLabel: string, emptyLabel: string, clearLabel: string }} opts
 * @returns {{ node: HTMLElement, input: HTMLInputElement }}
 */
export function settingsFileField({ accept, buttonLabel, emptyLabel, clearLabel }) {
  const input = el('input', {
    class: 'sr-only settings__file__input',
    type: 'file',
    accept,
    'aria-label': buttonLabel,
  });
  const nameNode = el('span', { class: 'settings__file__name', text: emptyLabel, 'data-empty': 'true', 'aria-live': 'polite' });
  const clearButton = el('button', {
    class: 'btn btn--ghost settings__file__clear',
    type: 'button',
    text: clearLabel,
    hidden: true,
    'aria-label': clearLabel,
  });
  input.addEventListener('change', () => {
    const file = input.files && input.files[0];
    nameNode.textContent = file ? file.name : emptyLabel;
    nameNode.setAttribute('data-empty', file ? 'false' : 'true');
    clearButton.hidden = !file;
  });
  clearButton.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    input.value = '';
    nameNode.textContent = emptyLabel;
    nameNode.setAttribute('data-empty', 'true');
    clearButton.hidden = true;
  });
  const node = el('label', { class: 'settings__file' }, [
    input,
    el('span', { class: 'settings__file__btn', text: buttonLabel }),
    nameNode,
    clearButton,
  ]);
  return { node, input };
}
