/**
 * 0.9.25 R23：危险按钮边框统一
 *
 * 描边危险按钮（.btn--danger / .btn--danger-outline）与实心危险按钮
 * （.btn--danger-solid）都带 1px 危险色边框；同组按钮等高。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const base = readFileSync(join(here, '../src/styles/base.css'), 'utf8');
const calendar = readFileSync(join(here, '../src/styles/calendar.css'), 'utf8');

function rule(css, selector) {
  // 只匹配行首的独立选择器，避免命中「.cal-table__toolbar .btn--danger-outline {」这类后代规则。
  const at = css.indexOf(`\n${selector} {`);
  expect(at).toBeGreaterThanOrEqual(0);
  const end = css.indexOf('}', at);
  return css.slice(at, end + 1);
}

describe('0.9.25 R23 危险按钮边框', () => {
  it('R23-1 .btn--danger 有 1px 危险色描边，不再是透明边', () => {
    const block = rule(base, '.btn--danger');
    expect(block).toContain('border-color: var(--danger);');
    expect(block).not.toContain('border-color: transparent;');
  });

  it('R23-2 .btn--danger-solid 带 1px 同色描边', () => {
    const block = rule(calendar, '.btn--danger-solid');
    expect(block).toContain('border: 1px solid var(--danger);');
    expect(block).not.toContain('border: 0;');
  });

  it('R23-3 .btn--danger-solid:hover 边框同步 hover 色', () => {
    const at = calendar.indexOf('.btn--danger-solid:hover {');
    expect(at).toBeGreaterThanOrEqual(0);
    const block = calendar.slice(at, calendar.indexOf('}', at) + 1);
    expect(block).toContain('background: var(--danger-hover);');
    expect(block).toContain('border-color: var(--danger-hover);');
  });

  it('R23-4 .btn--danger-outline 仍是 1px 危险色描边', () => {
    const block = rule(calendar, '.btn--danger-outline');
    expect(block).toContain('border: 1px solid var(--danger);');
  });

  it('R23-5 全站危险按钮只有「1px 描边」与「1px 描边 + 实心底」两种', () => {
    const dangerRules = [...base.matchAll(/\.btn--danger[^{,]*\{[^}]*\}/g)].map((m) => m[0])
      .concat([...calendar.matchAll(/\.btn--danger[^{,]*\{[^}]*\}/g)].map((m) => m[0]));
    const withBorder = dangerRules.filter((block) => /border(-color)?:\s*(1px solid|var\(--danger\))/.test(block));
    const transparent = dangerRules.filter((block) => /border(-color)?:\s*transparent/.test(block));
    expect(withBorder.length).toBeGreaterThanOrEqual(3);
    expect(transparent.length).toBe(0);
  });
});
