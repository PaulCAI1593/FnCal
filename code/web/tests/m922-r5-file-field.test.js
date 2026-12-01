/**
 * 0.9.22 R5：证书「从文件读取」改用共用自绘文件控件
 * （0.9.13 §4 的 settingsFileField 从 backup-settings 抽到 src/js/file-field.js）。
 *
 * 覆盖派单验收三条 + 两处静态接线：
 *  R5-1 渲染出自绘按钮、原生 input 为 sr-only（无裸露控件）；
 *  R5-2 选中文件后文件名显示、清除按钮出现；
 *  R5-3 点清除还原空态；
 *  R5-4 backup-settings 改为引用共用模块（本地不再定义）；
 *  R5-5 安全设置证书行使用同一组件并保留读取后分流逻辑。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { settingsFileField } from '../src/js/file-field.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.resolve(HERE, '..', rel), 'utf8');
const SECURITY = read('src/js/security-settings.js');
const BACKUP = read('src/js/backup-settings.js');

function makeField() {
  const field = settingsFileField({
    accept: '.pem,.crt,.cer,.key',
    buttonLabel: '从文件读取',
    emptyLabel: '未选择文件',
    clearLabel: '清除',
  });
  document.body.replaceChildren(field.node);
  return field;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('0.9.22 R5 自绘文件控件', () => {
  it('R5-1 渲染按钮，原生 input 为 sr-only 且仍在 tab 序列', () => {
    const { node, input } = makeField();
    expect(node.classList.contains('settings__file')).toBe(true);
    expect(node.tagName).toBe('LABEL');
    const button = node.querySelector('.settings__file__btn');
    expect(button.textContent).toBe('从文件读取');
    expect(input.type).toBe('file');
    expect(input.classList.contains('sr-only')).toBe(true);
    expect(input.classList.contains('settings__file__input')).toBe(true);
    expect(input.classList.contains('input')).toBe(false);
    expect(input.tabIndex).toBe(0);
    expect(node.querySelector('.settings__file__name').textContent).toBe('未选择文件');
    expect(node.querySelector('.settings__file__name').getAttribute('aria-live')).toBe('polite');
    expect(node.querySelector('.settings__file__clear').hidden).toBe(true);
  });

  it('R5-2 选中文件后显示文件名、清除出现', () => {
    const { node, input } = makeField();
    Object.defineProperty(input, 'files', { value: [{ name: 'server.crt' }], configurable: true });
    input.dispatchEvent(new Event('change'));
    const name = node.querySelector('.settings__file__name');
    expect(name.textContent).toBe('server.crt');
    expect(name.getAttribute('data-empty')).toBe('false');
    expect(node.querySelector('.settings__file__clear').hidden).toBe(false);
  });

  it('R5-3 清除还原空态', () => {
    const { node, input } = makeField();
    Object.defineProperty(input, 'files', { value: [{ name: 'key.pem' }], configurable: true });
    input.dispatchEvent(new Event('change'));
    node.querySelector('.settings__file__clear').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const name = node.querySelector('.settings__file__name');
    expect(name.textContent).toBe('未选择文件');
    expect(name.getAttribute('data-empty')).toBe('true');
    expect(node.querySelector('.settings__file__clear').hidden).toBe(true);
    expect(input.value).toBe('');
  });

  it('R5-4 backup-settings 引用共用模块，本地定义已删', () => {
    expect(BACKUP).toContain("import { settingsFileField } from './file-field.js';");
    expect(BACKUP).not.toContain('function settingsFileField(');
  });

  it('R5-5 证书行用同一组件，读取后仍按 BEGIN CERTIFICATE 分流', () => {
    expect(SECURITY).toContain("import { settingsFileField } from './file-field.js';");
    expect(SECURITY).toContain('const certFileField = settingsFileField({');
    expect(SECURITY).toContain("accept: '.pem,.crt,.cer,.key',");
    expect(SECURITY).toContain("row(t('security.cert.chooseFile'), certFileField.node, t('security.cert.chooseFileHint')),");
    expect(SECURITY).toContain("certFileField.input.addEventListener('change', async () => {");
    expect(SECURITY).toContain('/BEGIN CERTIFICATE/.test(text)');
    expect(SECURITY).not.toContain("class: 'input',\n        type: 'file',");
    expect(SECURITY).toContain("toast(t('security.toast.fileLoaded'), { variant: 'info' });");
  });
});
