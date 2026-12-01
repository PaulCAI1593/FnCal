/**
 * 0.9.26 R31：自动备份「保留数量」数字框要与同组「周期 / 时间 / 星期几」同宽同左缘。
 *
 * 根因：`.backup-schedule .settings__control > *` 给 132px，但后面的
 * `.settings__row .input--number` 给 96px，两者特异性同为 0,2,0、后者写在后面，
 * 于是数字框被单独压成 96px。
 *
 * 口径（用户 2026-11-26）：只改 `.backup-schedule` 作用域，不动全局数字框窄档
 * （免得影响附件配额等别的数字框）；≤520px 单列铺满保持。
 *
 * 说明：jsdom 没有排版引擎，量不出真实像素，这里断言 CSS 契约与特异性顺序；
 * 真机像素由用户侧预览确认，报告里不得写成「实测」。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(path.join(HERE, '..', 'src', 'styles', 'calendar.css'), 'utf8');

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 拆出所有 `@media (...) { ... }` 块（按花括号配平）。 */
function mediaBlocks(css) {
  const src = stripComments(css);
  const out = [];
  let i = 0;
  while ((i = src.indexOf('@media', i)) !== -1) {
    const open = src.indexOf('{', i);
    if (open === -1) break;
    let depth = 0;
    let end = -1;
    for (let j = open; j < src.length; j += 1) {
      const ch = src[j];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) break;
    out.push({ query: src.slice(i + '@media'.length, open).trim(), body: src.slice(open + 1, end) });
    i = end + 1;
  }
  return out;
}

const PLAIN = stripComments(CSS).replace(/@media[^{]+\{(?:[^{}]|\{[^{}]*\})*\}/g, '');

function rule(selector) {
  const re = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const m = PLAIN.match(re);
  return m ? m[1] : null;
}

describe('R31 保留数量与同组对齐', () => {
  it('R31-1 备份调度块里，数字框宽度是 132px（与周期/时间/星期几一致）', () => {
    const body = rule('.backup-schedule .settings__control > .input--number');
    expect(body).not.toBeNull();
    expect(body).toMatch(/width:\s*132px/);
  });

  it('R31-2 同组的通配规则仍是 132px，两条不打架', () => {
    const body = rule('.backup-schedule .settings__control > *');
    expect(body).toMatch(/width:\s*132px/);
  });

  it('R31-3 覆盖规则的权重高于全局 96px 窄档（0,3,0 > 0,2,0）', () => {
    // 全局窄档原样保留，别处数字框不受影响。
    const globalRule = rule('.settings__row .input--number');
    expect(globalRule).toMatch(/width:\s*96px/);
    // 备份调度块的覆盖选择器挂了三个类/属性，权重更高。
    const selector = '.backup-schedule .settings__control > .input--number';
    const weight = selector.split(/\s*>\s*|\s+/).filter(Boolean).length;
    expect(weight).toBe(3);
  });

  it('R31-4 ≤520px 单列时数字框回到整行宽', () => {
    const narrow = mediaBlocks(CSS).filter((block) => block.query.includes('520px') && block.body.includes('backup-schedule'));
    expect(narrow.length).toBeGreaterThan(0);
    const body = narrow.map((block) => block.body).join('\n');
    expect(body).toMatch(/\.backup-schedule \.settings__control > \.input--number\s*\{[^}]*width:\s*100%/);
  });
});
