import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('0.9.6 备份加密界面', () => {
  it('U1 备份设置含加密开关与口令输入', () => {
    const source = read('src/js/backup-settings.js');
    expect(source).toContain("t('settings.advanced.backup.encrypt.toggle')");
    expect(source).toContain("t('settings.advanced.backup.encrypt.change')");
    expect(source).toContain("type: 'password'");
    expect(source).toContain('encryptionPassphrase: passphrase');
    expect(source).toContain('passphrase.length < 8');
  });

  it('U2 恢复把口令交给两个恢复接口', () => {
    const source = read('src/js/backup-settings.js');
    expect(source).toContain('const passphrase = restorePassInput.value.trim();');
    expect(source).toContain('restoreBackupUpload(file, { mode, confirm, passphrase })');
    expect(source).toContain('restoreBackupFile(fileSelect.value, { mode, confirm, passphrase })');
  });

  it('U3 口令走请求头且百分号编码，不进 URL', () => {
    const source = read('src/js/api-client.js');
    expect(source).toContain("'X-FnCal-Backup-Passphrase': encodeURIComponent(value)");
    expect(source).toContain("passphrase = '' } = {}");
    const queryLines = source
      .split('\n')
      .filter((line) => line.includes('&confirm=') && line.includes('const query'));
    expect(queryLines.length).toBe(1);
    expect(queryLines[0]).not.toContain('passphrase');
    expect(source).toContain("headers: passphraseHeaders(passphrase)");
    expect(source).toContain("...passphraseHeaders(passphrase)")
  });

  it('U4 关闭加密只送 enabled，不重传旧明文口令', () => {
    const source = read('src/js/backup-settings.js');
    expect(source).toContain('commitEncryption({ encryption: { enabled: on } })');
    expect(source).not.toContain('encryptionPassphrase: encryptionPassInput.value');
  });

  it('U5 i18n 有加密与恢复口令文案，且提示不含口令示例', () => {
    const i18n = read('src/i18n/zh-CN.js');
    for (const key of [
      'settings.advanced.backup.encrypt.toggle',
      'settings.advanced.backup.encrypt.needPassphrase',
      'settings.advanced.backup.encrypt.tooShort',
      'settings.advanced.backup.encrypt.on',
      'settings.advanced.backup.restore.passphrase',
      'settings.advanced.backup.restore.passphraseHint',
      'settings.advanced.backup.status.encrypted',
    ]) {
      expect(i18n).toContain(`'${key}'`);
    }
    expect(i18n).not.toContain('settings.advanced.backup.encrypt.placeholder\': \'12345678');
  });
});
