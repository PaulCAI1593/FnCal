/**
 * 0.9.23（R12）：手机端日历工具条三按钮不同高
 *
 * 根因：≤720 的媒体查询只给 `.btn--danger-outline` 抬到 44px，「清空」的实心按钮
 * 仍是基础 32px → 整排不同高。改为整组 `.cal-table__toolbar .btn` 抬高度。
 *
 * 断言：
 *  R12-1 ≤720 整组按钮 min-height:44px；
 *  R12-2 清空弹窗的 .cal-clear .btn--danger-solid 仍 44px；
 *  R12-3 桌面基础仍 32px（不改桌面密度）；
 *  R12-4 全库审计：任何 @media 里都不再有「只给某个按钮变体抬高度」的规则；
 *  R12-5 .security-actions .btn 本来就是整组，保持整组写法。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(path.resolve(HERE, '..', 'src/styles/calendar.css'), 'utf8');

function parse(css) {
  const rules = [];
  const media = [];
  const stack = [];
  let buf = '';
  let comment = false;
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i];
    const next = css[i + 1];
    if (comment) {
      if (ch === '*' && next === '/') { comment = false; i += 1; }
      continue;
    }
    if (ch === '/' && next === '*') { comment = true; i += 1; continue; }
    if (ch === '{') {
      stack.push({ prelude: buf.trim().replace(/\s+/g, ' '), isAt: buf.trim().startsWith('@') });
      buf = '';
      continue;
    }
    if (ch === '}') {
      const b = stack.pop();
      const body = buf;
      buf = '';
      if (!b) continue;
      if (!b.isAt) rules.push({ selector: b.prelude, body, inMedia: stack.some((s) => s.isAt) });
      continue;
    }
    buf += ch;
  }
  let i = 0;
  while (i < css.length) {
    const at = css.indexOf('@media', i);
    if (at < 0) break;
    const open = css.indexOf('{', at);
    if (open < 0) break;
    let depth = 0;
    let j = open;
    for (; j < css.length; j += 1) {
      if (css[j] === '{') depth += 1;
      else if (css[j] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    media.push({ cond: css.slice(at + 6, open).trim(), body: css.slice(open + 1, j) });
    i = j + 1;
  }
  return { rules, media };
}

const { rules, media } = parse(CSS);
const VARIANT = /--(danger|danger-outline|danger-solid|ghost|outline|primary|sm|icon|link)\b/;
const HEIGHT = /(^|[;\s])((min-)?height)\s*:\s*[0-9.]+(px|rem|em)/;

describe('0.9.23 R12 工具条按钮同高', () => {
  it('R12-1 ≤720 整组 .cal-table__toolbar .btn 抬到 44px', () => {
    const box = media.find((m) => m.cond.includes('max-width: 720px') && m.body.includes('.cal-table__toolbar .btn'));
    expect(box).toBeTruthy();
    expect(box.body).toMatch(/\.cal-table__toolbar\s+\.btn\s*\{[^}]*min-height:\s*44px/);
    expect(box.body).not.toMatch(/\.cal-table__toolbar\s+\.btn--danger-outline\s*\{[^}]*min-height/);
  });

  it('R12-2 清空弹窗实心按钮仍 44px', () => {
    const box = media.find((m) => m.cond.includes('max-width: 720px') && m.body.includes('.cal-clear .btn--danger-solid'));
    expect(box).toBeTruthy();
    expect(box.body).toMatch(/\.cal-clear\s+\.btn--danger-solid\s*\{[^}]*min-height:\s*44px/);
  });

  it('R12-3 桌面基础密度仍是 32px', () => {
    const box = rules.find((r) => r.selector === '.cal-table__toolbar .btn' && !r.inMedia);
    expect(box).toBeTruthy();
    expect(box.body).toContain('height: 32px');
  });

  it('R12-4 全库审计：媒体查询里没有变体在整排按钮中单独抬高度', () => {
    // 全库审计口径（0.9.23）：媒体查询里「按变体抬高度」只剩两条白名单，都是合理用法；
    // 除它们之外出现新的变体单独抬高度即视为回归。
    //   ① .btn--sm —— 尺寸档位，作用于全部小按钮，不是行内某变体；
    //   ② .cal-clear .btn--danger-solid —— 清空弹窗只有一个按钮，无同排可比。
    const ALLOW = new Set(['.btn--sm', '.cal-clear .btn--danger-solid']);
    const hits = rules
      .filter((r) => r.inMedia && HEIGHT.test(r.body) && VARIANT.test(r.selector))
      .map((r) => `${r.selector} | ${(r.body.match(/((min-)?height)\s*:\s*[^;]+/) || [''])[0]}`);
    const offenders = hits.filter((line) => !ALLOW.has(line.split(' | ')[0]));
    expect(offenders).toEqual([]);
    expect(hits.length).toBe(2);
  });

  it('R12-5 .security-actions .btn 保持整组写法', () => {
    const box = rules.find((r) => r.selector === '.security-actions .btn' && r.inMedia);
    expect(box).toBeTruthy();
    expect(box.body).toContain('min-height: 44px');
  });
});
