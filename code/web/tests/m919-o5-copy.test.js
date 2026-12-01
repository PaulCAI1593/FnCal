/**
 * 0.9.19 O5（2026-11-25 派单；用户 m00592 第 5 条）：附件页文案精简。
 *
 * 断言四件事：
 *   1. 三条新文案在 zh-CN.js；
 *   2. 三条旧文案消失；
 *   3. 全文件不再出现「授权根：」渲染、不再有 `authPaths` 键，src 全树无 `authPaths` 引用；
 *   4. account-dialog.js 不再有 `folderAuthPaths` 元素（授权行只渲染一条）。
 *
 * 红证据用 `O5_I18N_PATH` 指向「还原旧文案的快照副本」跑一次，不还原源码。
 * 文案属界面文字：impeccable 结论见 design/0.9.19-O5-文案-impeccable.md。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const I18N_DEFAULT = path.join(SRC, 'i18n', 'zh-CN.js');
const I18N = readFileSync(process.env.O5_I18N_PATH || I18N_DEFAULT, 'utf8');
const ACCOUNT = readFileSync(path.join(SRC, 'js', 'account-dialog.js'), 'utf8');

const NEW = {
  // 0.9.22 R8（口径 §2 R8）：hint 合并 .ics 导出说明、aiHint 再收紧；
  // rootHint 已删除（并入 restartHint），O5 的「三条」随之收成两条。
  hint: '附件随 FnCal 备份，不随 .ics 导出；直接拷进目录的未登记文件不算附件。',
  aiHint: 'AI 读写的附件也会复制进附件库。',
};

const OLD = {
  hint: 'NAS 文件夹里的附件不在 FnCal 备份与 .ics 导出里，请自行备份。',
  rootHint: '文件夹必须在「允许的文件夹」内，并且可以写入。',
  aiHint: 'AI 只能读取该目录内的文件（只读）。',
};

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

describe('0.9.19 O5 附件页文案精简', () => {
  it('O5-1 新文案都在（hint / aiHint；rootHint 已并入 restartHint）', () => {
    expect(I18N).toContain(`'settings.attachmentStorage.hint': '${NEW.hint}'`);
    expect(I18N).toContain(`'settings.attachmentStorage.aiHint': '${NEW.aiHint}'`);
    expect(I18N).not.toContain("'settings.attachmentStorage.rootHint'");
  });

  it('O5-2 三条旧文案彻底消失', () => {
    for (const value of Object.values(OLD)) expect(I18N).not.toContain(value);
  });

  it('O5-3 不再渲染「授权根：{paths}」，authPaths 键已删且全文件无残留', () => {
    expect(I18N).not.toContain('授权根：');
    expect(I18N).not.toContain('authPaths');
  });

  it('O5-4 src 全树无 authPaths 引用', () => {
    const hits = walk(SRC).filter((file) => /\.(js|css|html)$/.test(file) && readFileSync(file, 'utf8').includes('authPaths'));
    expect(hits).toEqual([]);
  });

  it('O5-5 account-dialog.js 不再有 folderAuthPaths 元素', () => {
    expect(ACCOUNT).not.toContain('folderAuthPaths');
    expect(ACCOUNT).toContain('folderAuthState');
  });

  it('O5-6 editor.folderHint 原文不动（只在 O5 之外）', () => {
    expect(I18N).toContain("'editor.folderHint': '绑定一个 NAS 文件夹后");
  });
});
