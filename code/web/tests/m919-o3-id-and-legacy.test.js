/**
 * 0.9.19 O3（口径 `product/0.9.19-批次口径.md` O3 节；2026-11-25 接手写）：
 * ① 附件详情卡只显示事件 id，不再拼保存位置的相对目录；
 * ② 旧日期布局不再读取，设置页只给一句只读统计，不提供迁移/删除入口。
 *
 * 断言：
 *   O3-1 modal.js 的 id 只取事件 id（有附件时由附件回调插入，不再拼保存位置）；
 *   O3-2 旧写法 `· ${res.relDir}` 彻底消失（分支条件也消失，防止“只改拼接、留分支”）；
 *   O3-3 title 与正文同文（长 id 靠样式省略，不缺全文；两者共用同一 key）；
 *   O3-4 account-dialog.js 有只读统计元素 attachmentLegacyHint（纯 p，不带按钮）；
 *   O3-5 统计只在有值时才显示（dirs 或 files 大于 0 才去掉 hidden）；
 *   O3-6 zh-CN.js 的 legacyHint 含 {dirs} / {files}，并写明「0.9.19 起不再读取」；
 *   O3-7 后端 nas-attachments.mjs 提供 legacyStats（导出），layoutDirs 跳过日期顶层目录；
 *   O3-8 即便显式传旧的 `<YYYY-MM-DD>/...` relDir 也不读；
 *   O3-9 布局注释不再声称两套布局都能读。
 *
 * 旧布局是否真的读不到，由 `code/app/test/m919-o3-legacy-drop.test.mjs` 行为测试覆盖；
 * 像素与换行由用户真机看（口径 §0）；impeccable 结论见
 * design/0.9.19-O3-id与旧布局-impeccable.md。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(HERE, '..');
const APP = path.join(WEB, '..', 'app');

const MODAL = readFileSync(process.env.O3_MODAL_PATH || path.join(WEB, 'src', 'js', 'modal.js'), 'utf8');
const ACCOUNT = readFileSync(path.join(WEB, 'src', 'js', 'account-dialog.js'), 'utf8');
const I18N = readFileSync(path.join(WEB, 'src', 'i18n', 'zh-CN.js'), 'utf8');
const NAS = readFileSync(path.join(APP, 'lib', 'nas-attachments.mjs'), 'utf8');

describe('0.9.19 O3 事件 id 显示与旧布局下线', () => {
  it('O3-1 详情卡的 id 只取事件 id（有附件时插在附件回调里）', () => {
    expect(MODAL).toContain('text: `id：${key}`');
    expect(MODAL).toContain('title: `id：${key}`');
    expect(MODAL).not.toContain('res.relDir');
  });

  it('O3-2 旧写法「id · 相对目录」彻底消失', () => {
    expect(MODAL).not.toContain('· ${res.relDir}');
    expect(MODAL).not.toContain("res.storage === 'library' && res.relDir");
  });

  it('O3-3 title 与正文同文（同一 key，长 id 靠样式省略）', () => {
    const idBlock = MODAL.slice(
      MODAL.indexOf('class: \'view__storage-id\''),
      MODAL.indexOf('class: \'view__storage-id\'') + 200,
    );
    expect(idBlock).toContain('text: `id：${key}`');
    expect(idBlock).toContain('title: `id：${key}`');
  });

  it('O3-4 设置页有只读统计元素，且是纯文本 p', () => {
    expect(ACCOUNT).toContain("const attachmentLegacyHint = el('p', { class: 'settings__hint' });");
    expect(ACCOUNT).toContain("t('settings.attachmentMigrate.legacyHint'");
  });

  it('O3-5 统计只在有旧目录或旧文件时才显示', () => {
    expect(ACCOUNT).toContain('if (legacyDirs || legacyFiles) {');
    expect(ACCOUNT).toMatch(/attachmentLegacyHint\.hidden = true;/);
  });

  it('O3-6 文案含条数与「0.9.19 起不再读取」', () => {
    expect(I18N).toContain("'settings.attachmentMigrate.legacyHint'");
    expect(I18N).toContain('{dirs}');
    expect(I18N).toContain('{files}');
    expect(I18N).toContain('0.9.19 起不再读取');
  });

  it('O3-7 后端有 legacyStats（导出），且 layoutDirs 跳过日期顶层目录', () => {
    expect(NAS).toContain('async function legacyStats({ root })');
    expect(NAS).toMatch(/legacyStats,\n/);
    expect(NAS).toContain('LEGACY_DATE_RE.test(top.name)) continue;');
  });

  it('O3-8 显式传旧日期 relDir 也不读', () => {
    // 判据：首段是旧日期就跳过、不拼进候选目录。A 批次（附件按用户分目录）在 0.9.30
    // 落地前后，这一行的收尾写法在 dirs.push(candidate) 与 dirs.push(path.join(root, String(relDir)))
    // 之间切换，所以只锁判据本身，不锁拼接写法。
    expect(NAS).toContain('!LEGACY_DATE_RE.test(first)');
  });

  it('O3-9 布局注释不再声称两套布局都能读', () => {
    expect(NAS).not.toContain('扫两套布局');
    expect(NAS).toContain('0.9.19 O3');
  });
});
