/**
 * 0.9.26 R30 收尾：分段控件窄屏换短文案。
 *
 * 背景：备份位置第一项「本机」改成「应用文件夹」后，四项文字合计约 296px；
 * 390 宽机型的值列约 358px 放得下，320 宽放不下。
 *
 * 口径（用户 2026-11-26，第二版）：窄屏**不压字号、不压内边距**，改成换短文案——
 * ≤360px 显示「应用 / NAS / WebDAV / S3」，390 及以上仍显示完整文案；字号 13px、
 * 左右内边距 12px 一律不等；按钮的 aria-label 始终是完整文案，读屏不受缩写影响。
 *
 * 说明：本仓测试跑在 jsdom，没有排版引擎，量不出真实像素。这里断言「结构 + CSS 契约」，
 * 另加一条按字宽系的估算上限（明确标注为估算，不当实测）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { segmentedControl } from '../src/js/segmented-control.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const READ = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

const CALENDAR_CSS = READ('styles/calendar.css');
const BASE_CSS = READ('styles/base.css');
const BACKUP_SRC = READ('js/backup-settings.js');
const ZH = READ('i18n/zh-CN.js');

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 拆出所有 `@media (...) { ... }` 块（按花括号配平，块内允许嵌套规则）。 */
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

const NARROW_360 = mediaBlocks(BASE_CSS).filter((block) => block.query.includes('360px'));

/** 按花括号配平删掉所有 `@media` 块，只留媒体查询外的规则。 */
function stripMedia(css) {
  let out = '';
  let i = 0;
  while (i < css.length) {
    const at = css.indexOf('@media', i);
    if (at === -1) {
      out += css.slice(i);
      break;
    }
    out += css.slice(i, at);
    const open = css.indexOf('{', at);
    if (open === -1) break;
    let depth = 0;
    let end = -1;
    for (let j = open; j < css.length; j += 1) {
      const ch = css[j];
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
    i = end + 1;
  }
  return out;
}

describe('R30 分段共用件：短文案结构', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('R30-1 带 short 的选项渲染完整档 + 短档两个节点，默认只有完整档可见', () => {
    const group = segmentedControl({
      ariaLabel: '备份位置',
      items: [
        { value: 'local', label: '应用文件夹', short: '应用' },
        { value: 'nas', label: 'NAS 文件夹', short: 'NAS' },
      ],
      onPick: () => {},
    });
    document.body.append(group);
    const [first] = group.querySelectorAll('button');
    expect(first.querySelector('.segmented__label-full').textContent).toBe('应用文件夹');
    expect(first.querySelector('.segmented__label-short').textContent).toBe('应用');
    // 完整文案同时挂在按钮 aria-label 上，读屏不受窄屏缩写影响。
    expect(first.getAttribute('aria-label')).toBe('应用文件夹');
    expect(first.querySelectorAll('span').length).toBe(2);
  });

  it('R30-2 不带 short 的选项只有一个文字节点，textContent 就是文案本身', () => {
    const group = segmentedControl({
      items: [{ value: 'webdav', label: 'WebDAV' }, { value: 's3', label: 'S3' }],
      onPick: () => {},
    });
    const [webdav] = group.querySelectorAll('button');
    expect(webdav.textContent).toBe('WebDAV');
    expect(webdav.querySelectorAll('span').length).toBe(0);
  });

  it('R30-3 data 透传成属性、点击回值、setValue 同步 aria-checked、方向键组内移动', () => {
    const picked = [];
    const group = segmentedControl({
      items: [
        { value: 'local', label: '应用文件夹', short: '应用', data: { 'data-kind': 'local' } },
        { value: 'nas', label: 'NAS 文件夹', short: 'NAS', data: { 'data-kind': 'nas' } },
      ],
      value: 'local',
      onPick: (value) => picked.push(value),
    });
    document.body.append(group);
    const buttons = [...group.querySelectorAll('button')];
    expect(buttons.map((b) => b.dataset.kind)).toEqual(['local', 'nas']);
    expect(buttons.map((b) => b.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    buttons[1].click();
    expect(picked).toEqual(['nas']);
    expect(buttons.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'true']);
    group.setValue('local');
    expect(buttons[0].getAttribute('aria-checked')).toBe('true');
    buttons[0].focus();
    buttons[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(picked[picked.length - 1]).toBe('nas');
  });
});

describe('R30 窄屏 CSS 契约：只换文案，不收字号内边距', () => {
  it('R30-4 基础档默认隐藏短档、显示完整档', () => {
    // 去掉所有媒体块后再看：媒体块内允许反向覆盖，块外不许把完整档藏起来。
    const outside = stripMedia(stripComments(BASE_CSS));
    expect(outside).toMatch(/\.segmented__label-short\s*\{[^}]*display:\s*none/);
    expect(outside).not.toMatch(/\.segmented__label-full\s*\{[^}]*display:\s*none/);
    expect(outside).not.toMatch(/\.segmented__label-short\s*\{[^}]*display:\s*inline/);
  });

  it('R30-5 ≤360 档切到短档，且只有唯一一处', () => {
    expect(NARROW_360.length).toBe(1);
    const body = NARROW_360[0].body;
    expect(body).toMatch(/\.segmented__label-full\s*\{[^}]*display:\s*none/);
    expect(body).toMatch(/\.segmented__label-short\s*\{[^}]*display:\s*inline/);
    // 干净：这一档不碰字号与内边距。
    expect(body).not.toMatch(/font-size/);
    expect(body).not.toMatch(/padding/);
  });

  it('R30-6 既有窄屏档不再对 `.settings__body .segmented button` 收字号/内边距', () => {
    for (const block of mediaBlocks(CALENDAR_CSS)) {
      expect(block.body).not.toMatch(/\.settings__body\s+\.segmented\s+button\s*\{[^}]*font-size/);
    }
  });

  it('R30-7 四项短文案与完整文案都在 i18n 里，且不硬写中文', () => {
    expect(ZH).toContain("'settings.advanced.backup.dest.local.short': '应用'");
    expect(ZH).toContain("'settings.advanced.backup.dest.nas.short': 'NAS'");
    // 短文案必须走 t()，不许在 backup-settings.js 里出现中文常量。
    expect(BACKUP_SRC).not.toMatch(/short:\s*['"][^'"]*[\u4e00-\u9fa5]/);
    expect(BACKUP_SRC).toContain('segmentedControl({');
  });

  it('R30-8 【估算】320 宽用短文案放得下、390 宽用完整文案也放得下（jsdom 无排版引擎，非实测）', () => {
    // ≤430px 设置行是单列（calendar.css 的 `.settings__row { grid-template-columns: minmax(0,1fr) }`），
    // 值列拿到整行宽：320 − 左右各 16 = 288；390 − 32 = 358。
    const fs = 13;
    const widthOf = (items) => {
      const text = items.reduce((sum, [cjk, latin]) => sum + cjk * fs + latin * fs * 0.56, 0);
      const chrome = items.length * 24 + (items.length - 1) * 2 + 3 * 2;
      return text + chrome;
    };
    const shortTotal = widthOf([[2, 0], [0, 3], [0, 6], [0, 2]]); // 应用 / NAS / WebDAV / S3
    const fullTotal = widthOf([[5, 0], [3, 3], [0, 6], [0, 2]]); // 应用文件夹 / NAS 文件夹 / WebDAV / S3
    expect(Math.round(shortTotal)).toBeLessThanOrEqual(288);
    expect(Math.round(fullTotal)).toBeLessThanOrEqual(358);
    // 完整文案在 320 上确实放不下，这正是不压字号而改换短文案的理由。
    expect(Math.round(fullTotal)).toBeGreaterThan(288);
  });
});
