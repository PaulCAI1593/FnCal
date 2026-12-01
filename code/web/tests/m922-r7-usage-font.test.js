/**
 * 0.9.22 R7：附件用量行标签与数值字号一致
 *
 * 现状（0.9.19 O4 只做基线对齐）：标签 `.settings__label` 用 --fs-base(13px)，
 * 值列提示 `.settings__hint` 用 --fs-sm(12px)、行高写死 20px，同栏两档字号。
 *
 * 断言：
 *  R7-1 本行提示字号提到 --fs-base，行高 1.6，上边距仍 0；
 *  R7-2 基线对齐与值列顶端对齐两条既有规则保留；
 *  R7-3 全局 `.settings__hint` 仍是 --fs-sm（不许全局放大）；
 *  R7-4 不再写死 line-height: 20px。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(path.resolve(HERE, '..', 'src/styles/calendar.css'), 'utf8');

function block(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = CSS.match(new RegExp(`(^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  return m ? m[2] : null;
}

describe('0.9.22 R7 用量行字号', () => {
  it('R7-1 本行提示提档到 --fs-base、行高 1.6', () => {
    const box = block('.attachment-usage .settings__hint');
    expect(box).not.toBeNull();
    expect(box).toContain('font-size: var(--fs-base)');
    expect(box).toContain('line-height: 1.6');
    expect(box).toContain('margin-top: 0');
  });

  it('R7-2 基线与值列顶端对齐保留', () => {
    expect(block('.settings__row--split.attachment-usage')).toContain('align-items: baseline');
    expect(block('.settings__row--split.attachment-usage .settings__control--inline')).toContain(
      'align-items: flex-start',
    );
  });

  it('R7-3 全局提示仍是 --fs-sm', () => {
    const box = block('.settings__hint');
    expect(box).toContain('font-size: var(--fs-sm)');
  });

  it('R7-4 不再写死 line-height: 20px', () => {
    expect(block('.attachment-usage .settings__hint')).not.toContain('line-height: 20px');
  });
});
