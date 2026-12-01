/**
 * 0.9.20 文案批次（A1 + A2 + D1；2026-11-25 03:20 派单）。
 *
 * 只做静态断言，不启动浏览器：
 *   A1-1 编辑器不再有 `editor.attachmentNoExport` 与 .ics 常驻提示；
 *   A1-2 `editor.attachmentNasNoBackup` 删除，NAS 存放态只说存放与清理；
 *   A1-3 设置页新增 `settings.attachmentStorage.exportHint` 并挂到 account-dialog；
 *   A2  三条文案按文案审查 E1/E3/E4 改；
 *   D1  `editor.folderReadonlyNote` 删除，与 `editor.folderReadOnly` 合并成一行。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const I18N = readFileSync(path.join(SRC, 'i18n', 'zh-CN.js'), 'utf8');
const MODAL = readFileSync(path.join(SRC, 'js', 'modal.js'), 'utf8');
const ACCOUNT = readFileSync(path.join(SRC, 'js', 'account-dialog.js'), 'utf8');

describe('0.9.20 A1 附件 .ics 说明移位', () => {
  it('A1-1 编辑器文案 key 与节点都已删除', () => {
    expect(I18N).not.toContain('editor.attachmentNoExport');
    expect(MODAL).not.toContain('attachmentNote');
    expect(MODAL).not.toContain("t('editor.attachmentNoExport')");
  });

  it('A1-2 NAS 存放态不再说「备份与 .ics 导出不含」', () => {
    expect(I18N).not.toContain('editor.attachmentNasNoBackup');
    expect(MODAL).not.toContain('attachmentNasNoBackup');
    expect(I18N).toContain("'editor.attachmentNasManaged': '附件存放在 NAS 文件夹，清理请到 NAS 上做'");
  });

  it('A1-3 导出说明在设置页可见（0.9.22 R8 起并入 hint，独立 exportHint 已删）', () => {
    expect(I18N).toContain("'settings.attachmentStorage.hint': '附件随 FnCal 备份，不随 .ics 导出；直接拷进目录的未登记文件不算附件。'");
    expect(I18N).not.toContain("'settings.attachmentStorage.exportHint'");
    expect(ACCOUNT).not.toContain('settings.attachmentStorage.exportHint');
  });
});

describe('0.9.20 A2 设置页三条文案', () => {
  it('E1 limitsHint：应用文件夹与 NAS 库共用限额、都支持视频（0.9.29 R42）', () => {
    expect(I18N).toContain("'settings.attachment.limitsHint': '应用内附件与 NAS 附件库共用同一套限额，都支持视频；关联文件夹只做只读预览。'");
    expect(I18N).not.toContain('NAS 附件库与关联文件夹不受此限制');
  });

  it('E3 aiHint：AI 读写的附件复制进附件库（0.9.22 R8 收紧）', () => {
    expect(I18N).toContain("'settings.attachmentStorage.aiHint': 'AI 读写的附件也会复制进附件库。'");
    expect(I18N).not.toContain('AI 可读写该目录内的附件');
  });

  it('E4 hint：说清未登记文件不算附件（0.9.22 R8 并入 .ics 导出）', () => {
    expect(I18N).toContain("'settings.attachmentStorage.hint': '附件随 FnCal 备份，不随 .ics 导出；直接拷进目录的未登记文件不算附件。'");
    expect(I18N).not.toContain('手工放入的文件除外');
  });
});

describe('0.9.20 D1 绑定文件夹只读说明合并', () => {
  it('旧 key 与节点删除', () => {
    expect(I18N).not.toContain('editor.folderReadonlyNote');
    expect(MODAL).not.toContain('folderReadonlyNote');
    expect(MODAL).not.toContain('attach__folder-readonly');
  });

  it('只读文案只剩一条合并句', () => {
    expect(I18N).toContain("'editor.folderReadOnly': '只读：附件跟随 NAS 目录增删；要上传或删除，请在 NAS 上做。'");
    expect(I18N).not.toContain('文件夹附件只读');
  });
});
