/**
 * 0.9.23（R11）：设置顶部页签在桌面与手机都均分宽度
 *
 * 旧口径：0.9.1（F.4C）窄屏改「不换行 + 横向滚动」，页签按内容宽排、不等分。
 * 新口径：页签条与内容同宽，每格 flex:1 1 0，窄档只收 padding/字号，不横滚。
 *
 * 断言：
 *  R11-1 .settings__tabs 块级 flex、满宽、不换行、align-self:stretch；
 *  R11-2 页签按钮 flex:1 1 0 + min-width:0 + 居中，内边距用 clamp 收放；
 *  R11-3 ≤720 不再有 overflow-x / scrollbar 规则，按钮仍 flex:1 1 0 且命中区 44；
 *  R11-4 ≤400 仍把 padding-inline 收到 6px；
 *  R11-5 ≤360 收字号 --fs-sm 兜底；
 *  R11-6 全库任何 .settings__tabs 规则都不再出现 overflow-x。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(path.resolve(HERE, '..', 'src/styles/calendar.css'), 'utf8');

/** 线性扫描出所有规则（selector / body）与所有 @media 块（cond / body），避免正则回溯。 */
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
  // @media 块按出现顺序重建（body 是内部规则的原始文本）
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
const rule = (selector) => rules.find((r) => r.selector === selector);
const mediaWith = (cond, needle) => media.find((m) => `@media ${m.cond}`.includes(cond) && m.body.includes(needle));

describe('0.9.23 R11 设置页签均分', () => {
  it('R11-1 页签条块级 flex、满宽、不换行、align-self:stretch', () => {
    const box = rule('.settings__tabs');
    expect(box).toBeTruthy();
    expect(box.body).toContain('display: flex');
    expect(box.body).not.toContain('inline-flex');
    expect(box.body).toContain('width: 100%');
    expect(box.body).toContain('flex-wrap: nowrap');
    expect(box.body).toContain('align-self: stretch');
    expect(box.body).not.toContain('align-self: flex-start');
  });

  it('R11-2 按钮 flex:1 1 0 + min-width:0 + 居中 + clamp 内边距', () => {
    const box = rule('.settings__tabs button');
    expect(box).toBeTruthy();
    expect(box.body).toContain('flex: 1 1 0');
    expect(box.body).toContain('min-width: 0');
    expect(box.body).toContain('text-align: center');
    expect(box.body).toMatch(/padding:\s*0\s+clamp\(/);
  });

  it('R11-3 ≤720 无横滚规则，按钮仍等分且命中区 44', () => {
    const box = mediaWith('(max-width: 720px)', '.settings__tabs');
    expect(box).toBeTruthy();
    expect(box.body).not.toContain('overflow-x: auto');
    expect(box.body).not.toContain('scrollbar-width');
    expect(box.body).not.toContain('flex: 0 0 auto');
    expect(box.body).toContain('flex: 1 1 0');
    expect(box.body).toContain('min-height: 44px');
  });

  it('R11-4 ≤400 仍收 padding-inline 到 6px', () => {
    const box = mediaWith('(max-width: 400px)', '.settings__tabs button');
    expect(box).toBeTruthy();
    expect(box.body).toContain('padding-inline: 6px');
  });

  it('R11-5 ≤360 收字号兜底', () => {
    const box = mediaWith('(max-width: 360px)', '.settings__tabs button');
    expect(box).toBeTruthy();
    expect(box.body).toContain('font-size: var(--fs-sm)');
  });

  it('R11-6 全库没有 .settings__tabs 的 overflow-x 规则', () => {
    const offenders = rules.filter((r) => r.selector.includes('.settings__tabs') && /overflow-x\s*:/.test(r.body));
    expect(offenders.map((r) => r.selector)).toEqual([]);
  });
});
