/**
 * 0.9.21 R4 合并入口文案（2026-11-25 12:36 派单）。
 *
 * 只做静态断言，不启动浏览器：
 *   R4-1 `settings.caldav.merge.hint` 为新文案（单行、逐字）；
 *   R4-2 旧文案两句在源码里 0 命中；
 *   R4-3 设置页仍从该 key 渲染，DOM 未改（account-dialog 里只有一处 t() 引用）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const I18N = readFileSync(path.join(SRC, 'i18n', 'zh-CN.js'), 'utf8');
const ACCOUNT = readFileSync(path.join(SRC, 'js', 'account-dialog.js'), 'utf8');

const NEW_LINE = "  'settings.caldav.merge.hint': '部分客户端把事件与待办放在同一个日历里。开启后，这个日历对客户端同时接受事件与任务；原来的「任务」清单会从客户端列表里消失，任务不会丢，关掉合并后重新出现。',";

describe('0.9.21 R4 合并入口文案', () => {
  it('R4-1 新文案逐字落位且是单行', () => {
    expect(I18N).toContain(NEW_LINE);
    expect(I18N.split('\n').filter((l) => l.includes('settings.caldav.merge.hint')).length).toBe(1);
  });

  it('R4-2 旧文案两句已无命中', () => {
    expect(I18N).not.toContain('开启后该日历同时接受事件与任务');
    expect(I18N).not.toContain('写入的任务自动存进任务日历');
  });

  it('R4-3 设置页仍用该 key 渲染，挂载点未改', () => {
    expect(ACCOUNT.split("t('settings.caldav.merge.hint')").length).toBe(2);
    expect(ACCOUNT).toContain("el('p', { class: 'settings__hint', text: t('settings.caldav.merge.hint') })");
  });
});
