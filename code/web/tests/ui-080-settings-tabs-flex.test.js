/**
 * 0.9.12（P8-2，0.9.8 显示审计 390-03-settings / 390-04-settings-advanced）：
 * 设置弹窗的页签条被压扁（内容高 12 / 滚动高 44，「高级」页签字被裁掉，无法切换），
 * 内容区只剩 29px，页脚还压住「显示周数」。
 * 根因：`.settings__body` 是 flex 列，页签条与 `.settings__pages` 都是可收缩项，
 * 窄屏内容更高时两者一起被压。
 * 修法：页签条 `flex: 0 0 auto`（不缩），内容区 `flex: 1 1 auto` + `min-height: 0`
 * （吃剩余高度并在内部滚动）；不写死高度、不用定时器。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.join(here, '..', 'src', 'styles', 'calendar.css'), 'utf8');

function block(selector) {
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} 应存在于 calendar.css`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = css.indexOf('{', start); i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        // 去掉注释：注释里会引用 `flex: 0 0 auto` 之类的写法，不参与断言。
        return css
          .slice(css.indexOf('{', start) + 1, i)
          .replace(/\/\*[\s\S]*?\*\//g, '');
      }
    }
  }
  throw new Error(`未闭合的规则块：${selector}`);
}

describe('P8-2 设置页签条不被压缩、内容区自己滚', () => {
  it('页签条是固定高度的 flex 项', () => {
    const tabs = block('.settings__tabs');
    expect(tabs).toMatch(/flex:\s*0\s+0\s+auto/);
  });

  it('内容区吃掉剩余高度并允许内部滚动', () => {
    const pages = block('.settings__pages');
    const flex = /flex:\s*([^;]+);/.exec(pages);
    expect(flex, '.settings__pages 应声明 flex').not.toBeNull();
    const [grow, shrink] = flex[1].trim().split(/\s+/).map(Number);
    expect(grow).toBe(1);
    expect(shrink).toBe(1);
    expect(pages).toMatch(/min-height:\s*0/);
    expect(pages).toMatch(/overflow-y:\s*auto/);
  });

  it('页签按钮在触屏仍 ≥44px（等分不被压扁的前提）', () => {
    // 0.9.23（R11）：≤720 段改等分——按钮 min-height 44px，flex:1 1 0 + min-width:0。
    const idx = css.indexOf('@media (max-width: 720px)');
    expect(idx).toBeGreaterThan(-1);
    const tail = css.slice(idx);
    const rule = /\.settings__tabs button\s*\{([^}]*)\}/.exec(tail);
    expect(rule, '≤720 段应有 .settings__tabs button 规则').not.toBeNull();
    expect(rule[1]).toMatch(/min-height:\s*44px/);
    expect(rule[1]).toMatch(/flex:\s*1\s+1\s+0/);
    expect(rule[1]).toMatch(/min-width:\s*0/);
  });
});
