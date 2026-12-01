/**
 * 0.9.4（S6 · R2 / E3 / R1）：删除作用域确认按钮与回收站保留期常量。
 *
 * 覆盖：
 *  - R2：`openScopeDialog({ mode: 'delete' })` 的确认按钮是实心红（`.btn--danger-solid`），
 *        `mode: 'edit'` 仍是主色；源码写死同一判定；
 *  - E3：`trash-retention.js` 是唯一回退值来源，`ai-settings.js` / `proposals-panel.js`
 *        不再各写一个裸 7，且服务端值优先（>0 才覆盖）；
 *  - R1：两个模块从同一常量导入（不再漂移）。
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const { openScopeDialog } = await import('../src/js/recurrence-dialog.js');
const { t } = await import('../src/i18n/index.js');
const { TRASH_RETENTION_FALLBACK_DAYS } = await import('../src/js/trash-retention.js');

const SRC = path.join(process.cwd(), 'src');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

function footButtons() {
  return Array.from(document.querySelectorAll('.rr-scope .modal__foot .btn'));
}

function closeScopeDialog() {
  const cancel = footButtons().find((b) => b.textContent.trim() === t('common.cancel'));
  if (cancel) cancel.click();
}

describe('R2：删除作用域确认按钮用实心红（0.9.4）', () => {
  afterEach(() => {
    closeScopeDialog();
    document.body.innerHTML = '';
  });

  it('mode=delete 的确认按钮是 .btn--danger-solid，且同排没有裸红字', () => {
    openScopeDialog({ mode: 'delete', onConfirm: () => {} });
    const foot = document.querySelector('.rr-scope .modal__foot');
    expect(foot).toBeTruthy();
    const solid = foot.querySelectorAll('.btn--danger-solid');
    expect(solid.length).toBe(1);
    expect(solid[0].textContent.trim()).toBe(t('common.delete'));
    expect(foot.querySelectorAll('.btn--danger').length).toBe(0);
  });

  it('mode=edit 的确认按钮仍是主色，不误用危险色', () => {
    openScopeDialog({ mode: 'edit', onConfirm: () => {} });
    const foot = document.querySelector('.rr-scope .modal__foot');
    expect(foot.querySelectorAll('.btn--danger-solid').length).toBe(0);
    expect(foot.querySelectorAll('.btn--primary').length).toBe(1);
  });

  it('源码按 mode 分档写死，后续改动不会悄悄退回裸红字', () => {
    const src = read('js/recurrence-dialog.js');
    expect(src).toMatch(/mode === 'delete' \? 'btn--danger-solid' : 'btn--primary'/);
    expect(src).not.toMatch(/mode === 'delete' \? 'btn--danger' :/);
  });
});

describe('E3 / R1：回收站保留期只留一个回退常量（0.9.4）', () => {
  it('回退常量是 7，且只有这一处', () => {
    expect(TRASH_RETENTION_FALLBACK_DAYS).toBe(7);
    const src = read('js/trash-retention.js');
    expect(src).toMatch(/TRASH_RETENTION_FALLBACK_DAYS\s*=\s*7/);
  });

  it('设置页与提案面板都从常量模块导入，不再各写裸 7', () => {
    const ai = read('js/ai-settings.js');
    const panel = read('js/proposals-panel.js');
    for (const src of [ai, panel]) {
      expect(src).toContain("import { TRASH_RETENTION_FALLBACK_DAYS } from './trash-retention.js';");
      expect(src).not.toMatch(/retentionDays:\s*7\b/);
      expect(src).not.toMatch(/:\s*7;\s*$/m);
    }
  });

  it('服务端值优先：>0 才覆盖，否则回退常量（源码口径）', () => {
    const ai = read('js/ai-settings.js');
    expect(ai).toMatch(/const serverRetention = Number\(payload && payload\.retentionDays\);/);
    expect(ai).toMatch(/serverRetention > 0 \? serverRetention : TRASH_RETENTION_FALLBACK_DAYS/);

    const panel = read('js/proposals-panel.js');
    expect(panel).toMatch(/Number\.isFinite\(days\) && days > 0 \? days : TRASH_RETENTION_FALLBACK_DAYS/);
  });
});
