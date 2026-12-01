/**
 * 0.9.19 O4 纠正（2026-11-24 23:48 口径；规格 `design/0.9.19-O4-附件用量行对齐-规格.md` §6）
 *
 * 背景：`.attachment-usage { align-items: … }`（0-1-0）与 `.settings__row--split
 * { align-items: center }`（同 0-1-0）同选择器强度，后者在源序上更靠后 → center 赢，
 * 本行对齐从未生效。0.9.18 N5 的 `start` 与本批 v1 的 `baseline` 都栽在这一条。
 *
 * 定版修法：复合选择器 `.settings__row--split.attachment-usage`（0-2-0），
 * 桌面 `baseline`、≤430px 档 `start`；`.settings__label` 的 `padding-top` 不动；
 * `.attachment-usage .settings__hint` 的 `margin-top: 0` 保留；0.9.22 R7 起字号提到
 * `--fs-base`、行高 1.6（与标签同档），O4-5 随之改断言。
 *
 * 断言口径：vitest/jsdom 不跑 CSS 级联，所以本文件自带最小级联解析（特异度 + 源序 +
 * 媒体查询），断言「实际生效的声明与选择器」，并断言文件里不再有单类 `.attachment-usage`
 * 的 `align-items`。级联正确性靠选择器断言，真机坐标未验证（口径 §0：界面层不做无头验证）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS_PATH = path.join(HERE, '..', 'src', 'styles', 'calendar.css');
const CSS = readFileSync(CSS_PATH, 'utf8');
const COMPOSITE = '.settings__row--split.attachment-usage';

/* ---------- 最小 CSS 解析（够本文件用，不引第三方依赖） ---------- */

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseDecls(body) {
  const out = {};
  for (const part of body.split(';')) {
    const idx = part.indexOf(':');
    if (idx === -1) continue;
    const prop = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (prop && value) out[prop] = value;
  }
  return out;
}

/** 返回 [{ selector, decls, order, media }]；media 为 null 表示不在 @media 内。 */
function parseRules(text) {
  const css = stripComments(text);
  const rules = [];
  const mediaStack = [];
  let buf = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '{') {
      const head = buf.trim();
      buf = '';
      if (head.startsWith('@media')) {
        mediaStack.push(head);
        i += 1;
        continue;
      }
      let depth = 1;
      let j = i + 1;
      let body = '';
      while (j < css.length && depth > 0) {
        if (css[j] === '{') depth += 1;
        else if (css[j] === '}') {
          depth -= 1;
          if (depth === 0) break;
        }
        body += css[j];
        j += 1;
      }
      if (head) {
        rules.push({
          selector: head,
          decls: parseDecls(body),
          order: rules.length,
          media: mediaStack.length ? mediaStack[mediaStack.length - 1] : null,
        });
      }
      i = j + 1;
      continue;
    }
    if (ch === '}') {
      mediaStack.pop();
      buf = '';
      i += 1;
      continue;
    }
    buf += ch;
    i += 1;
  }
  return rules;
}

const RULES = parseRules(CSS);

/** 只处理 max-width（本行相关媒体块都是宽度门）；含其它特性（hover 等）一律不算命中。 */
function mediaMatches(media, width) {
  if (!media) return true;
  if (/hover|pointer|prefers-/.test(media)) return false;
  const m = media.match(/max-width:\s*(\d+)px/);
  if (!m) return false;
  return width <= Number(m[1]);
}

function matchCompound(node, compound) {
  const parts = compound.match(/[.#]?[\w-]+|\[[^\]]+\]|\*|:{1,2}[\w-]+/g) || [];
  for (const part of parts) {
    if (part === '*') continue;
    if (part.startsWith('.')) {
      if (!node.classes.has(part.slice(1))) return false;
    } else if (part.startsWith('[')) {
      return false; // 本模型不跟踪属性
    } else if (part.startsWith(':')) {
      return false; // 本行不涉及伪类
    } else if (node.tag !== part) {
      return false;
    }
  }
  return true;
}

function matchesSelector(node, selector) {
  const seq = selector.replace(/>/g, ' > ').trim().split(/\s+/).filter(Boolean);
  let i = seq.length - 1;
  let cur = node;
  while (i >= 0) {
    if (!cur || !matchCompound(cur, seq[i])) return false;
    let j = i - 1;
    let combinator = ' ';
    if (j >= 0 && seq[j] === '>') {
      combinator = '>';
      j -= 1;
    }
    if (j < 0) return true;
    const next = seq[j];
    if (combinator === '>') {
      cur = cur.parent;
      i = j;
    } else {
      let anc = cur.parent;
      let found = null;
      while (anc) {
        if (matchCompound(anc, next)) {
          found = anc;
          break;
        }
        anc = anc.parent;
      }
      if (!found) return false;
      cur = found;
      i = j;
    }
  }
  return true;
}

function specificity(selector) {
  const classes =
    (selector.match(/\./g) || []).length +
    (selector.match(/\[/g) || []).length +
    (selector.match(/(?<!:):(?!:)/g) || []).length;
  const types = (selector.replace(/[.#][\w-]+|\[[^\]]+\]|:{1,2}[\w-]+|\*/g, ' ').match(/[A-Za-z][\w-]*/g) || []).length;
  return [0, classes, types];
}

function compareSpec(a, b) {
  for (let k = 0; k < 3; k += 1) {
    if (a[k] !== b[k]) return a[k] - b[k];
  }
  return 0;
}

/** 按特异度 + 源序取某属性的生效声明。 */
function resolve(prop, node, width) {
  let best = null;
  for (const rule of RULES) {
    const value = rule.decls[prop];
    if (!value) continue;
    if (!mediaMatches(rule.media, width)) continue;
    for (const raw of rule.selector.split(',')) {
      const selector = raw.trim();
      if (!selector || !matchesSelector(node, selector)) continue;
      const spec = specificity(selector);
      if (!best || compareSpec(spec, best.spec) > 0 || (compareSpec(spec, best.spec) === 0 && rule.order > best.order)) {
        best = { spec, order: rule.order, value, selector };
      }
    }
  }
  return best;
}

/* ---------- 设置页真实结构（js/account-dialog.js:404-413） ---------- */

function makeNode(tag, classes, children = []) {
  const node = { tag, classes: new Set(classes), children: [], parent: null };
  for (const child of children) {
    child.parent = node;
    node.children.push(child);
  }
  return node;
}

function makeTree() {
  const label = makeNode('span', ['settings__label']);
  const usageText = makeNode('p', ['settings__hint', 'attachment-usage__text']);
  const linkedHint = makeNode('p', ['settings__hint']);
  const control = makeNode('div', ['settings__control', 'settings__control--inline'], [usageText, linkedHint]);
  const row = makeNode('div', ['settings__row', 'settings__row--split', 'attachment-usage'], [label, control]);

  // 回归对照：「周数算法」行——同 --split，但无 attachment-usage。
  const weekLabel = makeNode('span', ['settings__label']);
  const weekControl = makeNode('div', ['settings__control', 'settings__control--inline']);
  const weekRow = makeNode('div', ['settings__row', 'settings__row--split'], [weekLabel, weekControl]);

  const root = makeNode('div', [], [row, weekRow]);
  return { row, label, usageText, linkedHint, weekRow, weekLabel };
}

const TREE = makeTree();

/** 全文件里「单类 `.attachment-usage` 且声明 align-items」的规则。 */
function singleClassAlignRules() {
  return RULES.filter(
    (rule) =>
      rule.selector.replace(/\s+/g, '') === '.attachment-usage' &&
      Object.prototype.hasOwnProperty.call(rule.decls, 'align-items'),
  );
}

describe('0.9.19 O4 附件用量行：复合选择器让对齐真正生效', () => {
  it('O4-1 1280 档：生效声明来自 0-2-0 复合选择器，值为 baseline', () => {
    const hit = resolve('align-items', TREE.row, 1280);
    expect(hit).toBeTruthy();
    expect(hit.selector).toBe(COMPOSITE);
    expect(hit.value).toBe('baseline');
    expect(specificity(hit.selector)).toEqual([0, 2, 0]);
  });

  it('O4-2 390 档：≤430px 媒体块内同一复合选择器生效，值为 start', () => {
    const hit = resolve('align-items', TREE.row, 390);
    expect(hit).toBeTruthy();
    expect(hit.selector).toBe(COMPOSITE);
    expect(hit.value).toBe('start');
  });

  it('O4-3 全文件不得再有单类 `.attachment-usage` 的 align-items 声明（旧写法会绿在 jsdom、红在真机）', () => {
    expect(singleClassAlignRules()).toEqual([]);
    // 0.9.19 口径：只认「选择器就是该类」——行首或换行后紧跟 `.attachment-usage {`；
    // 复合选择器（`.settings__row--split.attachment-usage`）前面是字母，不算单类。
    const blocks = CSS.match(/(^|\n)\s*\.attachment-usage\s*\{[^}]*\}/g) || [];
    const withAlign = blocks.filter((block) => /align-items\s*:/.test(block));
    expect(withAlign).toEqual([]);
  });

  it('O4-4 回归：「周数算法」行（同 --split、无 attachment-usage）仍是全局 center', () => {
    const hit = resolve('align-items', TREE.weekRow, 1280);
    expect(hit.value).toBe('center');
    expect(hit.selector).toBe('.settings__row--split');
  });

  it('O4-5 保留项：本行提示 margin-top 0、字号与行高按 R7 提档；值列块仍是 flex-start + row-gap', () => {
    const hintMargin = resolve('margin-top', TREE.usageText, 1280);
    expect(hintMargin.value).toBe('0');
    expect(hintMargin.selector).toBe('.attachment-usage .settings__hint');
    // 0.9.22 R7：字号从 --fs-sm 提到 --fs-base，行高由写死 20px 改 1.6。
    const hintRule = CSS.match(/\.attachment-usage \.settings__hint\s*\{([^}]*)\}/)[1];
    expect(hintRule).toContain('font-size: var(--fs-base)');
    expect(hintRule).toContain('line-height: 1.6');
    const ctlAlign = resolve('align-items', TREE.usageText.parent, 1280);
    expect(ctlAlign.value).toBe('flex-start');
    // 按特异度胜出的必须是 0-3-0 复合选择器这条，不是全局 `.settings__control--inline` 的 center。
    expect(ctlAlign.selector).toBe('.settings__row--split.attachment-usage .settings__control--inline');
    expect(resolve('row-gap', TREE.usageText.parent, 1280).value).toBe('var(--sp-2)');
  });

  it('O4-6 未动项：`.settings__label` 的 padding-top 1280 仍是 8px、390 仍是 0，且本行没有覆盖', () => {
    expect(resolve('padding-top', TREE.weekLabel, 1280).value).toBe('8px');
    expect(resolve('padding-top', TREE.label, 1280).value).toBe('8px');
    expect(resolve('padding-top', TREE.label, 390).value).toBe('0');
    const overrides = RULES.filter((rule) => {
      const s = rule.selector.replace(/\s+/g, ' ');
      return /\.attachment-usage\s+\.settings__label/.test(s) && rule.decls['padding-top'] !== undefined;
    });
    expect(overrides).toEqual([]);
  });
});
