/**
 * 1.0.14（用户 2026-12-06）：「年视图的共享日程斜线纹理还是没有」。
 *
 * 根因是层叠顺序，不是少了样式：
 *  - `.year__day.has-events .year__daynum { background: … }` 与
 *    `.year__day--shared.has-events .year__daynum` 同权重（0,3,0）；
 *  - `.year__bar { background: … }` 与 `.year__bar--shared` 同权重（0,1,0）；
 *  两处 `background:` 简写写在后面，会把 background-image 清成 none。
 * 所以断言「共享纹理规则必须出现在底色规则之后」，并守住收紧后的条纹几何。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  path.resolve(process.cwd(), 'src/styles/views.css'),
  'utf8',
);

const idx = (needle) => {
  const i = css.indexOf(needle);
  expect(i, `缺少规则：${needle}`).toBeGreaterThan(-1);
  return i;
};

describe('1.0.14 年视图共享斜线', () => {
  it('多日胶囊：共享纹理排在 .year__bar 的底色简写之后', () => {
    const base = idx('.year__bar {');
    const shared = idx('.year__bar.year__bar--shared');
    expect(shared).toBeGreaterThan(base);
  });

  it('单日圆点：共享纹理排在 .year__day.has-events .year__daynum 之后', () => {
    const base = idx('.year__day.has-events .year__daynum {');
    const shared = idx('.year__day.has-events.year__day--shared .year__daynum');
    expect(shared).toBeGreaterThan(base);
  });

  it('条纹收紧到 3px/6px、白色 34%，小圆上才看得出来', () => {
    const block = css.slice(css.indexOf('.year__bar.year__bar--shared'));
    expect(block).toContain('transparent 3px');
    expect(block).toContain('color-mix(in srgb, #fff 34%, transparent) 6px');
  });

  it('两条规则都只叠纹理、不写 background 简写（否则又会清掉自己）', () => {
    const start = css.indexOf('.year__day.has-events.year__day--shared .year__daynum');
    const block = css.slice(start);
    expect(block).toContain('background-image: repeating-linear-gradient(');
    expect(block.slice(0, block.indexOf('}'))).not.toContain('background:');
  });
});