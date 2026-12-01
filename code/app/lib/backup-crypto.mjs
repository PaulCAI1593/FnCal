// 0.9.6（任务书 §一·4）：备份包可选口令加密。
//
// 格式（后缀 `.tar.gz.enc`，整体是一个容器）：
//   magic "FNCALENC"(8) + version(1) + headerLen(uint32 BE) + header(JSON, UTF-8)
//   + ciphertext(AES-256-GCM) + tag(16)
//
// 明文就是原来的 tar.gz：先 gzip 再加密，恢复时先解密回 tar.gz 再走旧解析器，
// 所以 0.9.5 及更早的明文包（首字节 0x1f 0x8b）不需要任何转换也能恢复。
//
// 派生：口令 --scrypt(settings salt, N/r/p 见 header)--> 主键 MK（只存派生键，不存口令）
//       MK --HKDF-SHA256(每份备份独立 salt)--> 文件键。
// 每份备份独立 salt、独立 IV；scrypt 参数与格式版本都写进 header，以后能换参数。
// 口令与派生键不进日志、错误信息与 backup-status.json。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const BACKUP_ENC_MAGIC = Buffer.from('FNCALENC', 'ascii');
export const BACKUP_ENC_FORMAT = 'fncal-backup-enc/1';
export const BACKUP_ENC_SUFFIX = '.enc';
export const MIN_PASSPHRASE = 8;
export const MAX_PASSPHRASE = 256;

/** scrypt 参数：内存 128*N*r = 16 MB，Node 默认 maxmem 32 MB，留足余量。 */
export const SCRYPT_DEFAULTS = Object.freeze({ N: 16384, r: 8, p: 1 });
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const FILE_INFO = 'fncal-backup-enc/1/file';

export class BackupCryptoError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BackupCryptoError';
    this.code = code;
  }
}

function maxmemFor({ N, r }) {
  return Math.max(64 * 1024 * 1024, 128 * N * r * 2);
}

export function normalizeScryptParams(value) {
  const base = SCRYPT_DEFAULTS;
  if (!value || typeof value !== 'object') return { ...base };
  const N = Number.isInteger(value.N) && value.N >= 1024 && value.N <= 1 << 20 ? value.N : base.N;
  const r = Number.isInteger(value.r) && value.r >= 1 && value.r <= 32 ? value.r : base.r;
  const p = Number.isInteger(value.p) && value.p >= 1 && value.p <= 16 ? value.p : base.p;
  return { N, r, p };
}

export function assertPassphrase(passphrase) {
  if (typeof passphrase !== 'string') throw new BackupCryptoError('backup_passphrase_required', '请输入备份口令');
  if (passphrase.length < MIN_PASSPHRASE) {
    throw new BackupCryptoError('backup_passphrase_too_short', `备份口令至少 ${MIN_PASSPHRASE} 位`);
  }
  if (passphrase.length > MAX_PASSPHRASE) {
    throw new BackupCryptoError('backup_passphrase_too_long', `备份口令不能超过 ${MAX_PASSPHRASE} 位`);
  }
  return passphrase;
}

/** sha256(文件键) 前 16 字节，用十进制字符串存，只用于提前识别错口令。 */
export function keyCheckOf(key) {
  return createHash('sha256').update(key).digest('hex').slice(0, 32);
}

export function newSalt() {
  return randomBytes(SALT_BYTES);
}

function scryptKey(passphrase, salt, params) {
  return scryptSync(passphrase, salt, KEY_BYTES, { ...params, maxmem: maxmemFor(params) });
}

/** 口令 → 主键。settings 里存 salt/key/keyCheck，不存口令。 */
export function deriveMasterKey(passphrase, params = SCRYPT_DEFAULTS, salt = null) {
  const kdf = normalizeScryptParams(params);
  const saltBuf = Buffer.isBuffer(salt)
    ? salt
    : (typeof salt === 'string' && salt ? Buffer.from(salt, 'base64') : newSalt());
  const key = scryptKey(passphrase, saltBuf, kdf);
  return {
    kdf,
    salt: saltBuf.toString('base64'),
    key: key.toString('base64'),
    keyCheck: keyCheckOf(key),
  };
}

export function masterKeyOf(settingsLike) {
  const value = settingsLike && typeof settingsLike === 'object' ? settingsLike : {};
  const raw = typeof value.key === 'string' ? value.key : '';
  if (!raw) return null;
  try {
    const key = Buffer.from(raw, 'base64');
    return key.length === KEY_BYTES ? key : null;
  } catch {
    return null;
  }
}

export function verifyKeyCheck(key, expected) {
  if (!expected || typeof expected !== 'string') return true;
  const actual = Buffer.from(keyCheckOf(key), 'utf8');
  const target = Buffer.from(String(expected), 'utf8');
  if (actual.length !== target.length) return false;
  return timingSafeEqual(actual, target);
}

/** 每份备份独立 salt：主键 + 文件 salt → 文件键。 */
export function fileKeyOf(masterKey, fileSalt) {
  return Buffer.from(hkdfSync('sha256', masterKey, fileSalt, Buffer.from(FILE_INFO, 'utf8'), KEY_BYTES));
}

function uint32(value) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(value, 0);
  return buf;
}

export async function isEncryptedFile(filePath) {
  let handle;
  try {
    handle = await fsp.open(filePath, 'r');
    const buf = Buffer.alloc(BACKUP_ENC_MAGIC.length);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    await handle.close();
    handle = null;
    return bytesRead === buf.length && buf.equals(BACKUP_ENC_MAGIC);
  } catch {
    if (handle) await handle.close().catch(() => {});
    return false;
  }
}

/** 读容器头，返回 { header, payloadOffset, payloadLength, tagOffset, size }。 */
export async function readContainer(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const fixed = Buffer.alloc(BACKUP_ENC_MAGIC.length + 1 + 4);
    const head = await handle.read(fixed, 0, fixed.length, 0);
    if (head.bytesRead !== fixed.length || !fixed.subarray(0, 8).equals(BACKUP_ENC_MAGIC)) {
      throw new BackupCryptoError('backup_invalid', '不是 FnCal 加密备份包');
    }
    const version = fixed[8];
    if (version !== 1) throw new BackupCryptoError('backup_invalid', `不支持的备份包版本：${version}`);
    const headerLen = fixed.readUInt32BE(9);
    if (headerLen <= 0 || headerLen > 64 * 1024) throw new BackupCryptoError('backup_invalid', '备份包文件头异常');
    const headerBuf = Buffer.alloc(headerLen);
    const got = await handle.read(headerBuf, 0, headerLen, fixed.length);
    if (got.bytesRead !== headerLen) throw new BackupCryptoError('backup_invalid', '备份包文件头不完整');
    let header;
    try {
      header = JSON.parse(headerBuf.toString('utf8'));
    } catch {
      throw new BackupCryptoError('backup_invalid', '备份包文件头无法解析');
    }
    if (!header || header.format !== BACKUP_ENC_FORMAT) {
      throw new BackupCryptoError('backup_invalid', '不是 FnCal 加密备份包');
    }
    const payloadOffset = fixed.length + headerLen;
    if (size < payloadOffset + TAG_BYTES) throw new BackupCryptoError('backup_invalid', '备份包不完整');
    const tagOffset = size - TAG_BYTES;
    return { header, payloadOffset, payloadLength: tagOffset - payloadOffset, tagOffset, size };
  } finally {
    await handle.close().catch(() => {});
  }
}

/** 加密 src（tar.gz）→ dest（.tar.gz.enc）。返回 { bytes, header }。 */
export async function encryptFileTo(src, dest, { masterKey, scrypt, createdAt = new Date() } = {}) {
  if (!masterKey || masterKey.length !== KEY_BYTES) throw new BackupCryptoError('backup_passphrase_required', '开启备份加密需要先设置口令');
  const kdf = normalizeScryptParams(scrypt);
  const fileSalt = newSalt();
  const iv = randomBytes(IV_BYTES);
  const key = fileKeyOf(masterKey, fileSalt);
  const header = {
    format: BACKUP_ENC_FORMAT,
    version: 1,
    cipher: 'aes-256-gcm',
    createdAt: createdAt instanceof Date ? createdAt.toISOString() : String(createdAt),
    kdf: {
      name: 'scrypt+hkdf-sha256',
      version: 1,
      scrypt: { ...kdf, salt: (scrypt && scrypt.salt) || '' },
      hkdf: { salt: fileSalt.toString('base64'), info: FILE_INFO },
    },
    iv: iv.toString('base64'),
    keyCheck: keyCheckOf(key),
  };
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const out = fs.createWriteStream(dest, { mode: 0o600 });
  const write = (chunk) => new Promise((resolve, reject) => {
    if (!out.write(chunk)) {
      out.once('drain', resolve);
      out.once('error', reject);
    } else {
      resolve();
    }
  });
  try {
    await write(Buffer.concat([BACKUP_ENC_MAGIC, Buffer.from([1]), uint32(headerBuf.length), headerBuf]));
    for await (const chunk of fs.createReadStream(src)) {
      const enc = cipher.update(chunk);
      if (enc.length) await write(enc);
    }
    const last = cipher.final();
    if (last.length) await write(last);
    await write(cipher.getAuthTag());
    await new Promise((resolve, reject) => {
      out.end(() => resolve());
      out.once('error', reject);
    });
    const stat = await fsp.stat(dest);
    return { bytes: stat.size, header };
  } catch (err) {
    out.destroy();
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * 解密 src → dest（tar.gz）。给 masterKey 直接解；给 passphrase 先按 header 的
 * scrypt 参数派生（口令换过也能解开老包）。口令错回 `backup_bad_passphrase`，
 * GCM tag 失败按损坏回 `backup_invalid`。
 */
export async function decryptFileTo(src, dest, { masterKey = null, passphrase = null } = {}) {
  const { header, payloadOffset, payloadLength, tagOffset } = await readContainer(src);
  const cipherName = String(header.cipher || '');
  if (cipherName !== 'aes-256-gcm') throw new BackupCryptoError('backup_invalid', `不支持的加密算法：${cipherName || '未知'}`);
  const kdf = header.kdf && header.kdf.hkdf && typeof header.kdf.hkdf.salt === 'string' ? header.kdf : null;
  if (!kdf) throw new BackupCryptoError('backup_invalid', '备份包缺少密钥参数');
  let key;
  if (masterKey) {
    key = fileKeyOf(masterKey, Buffer.from(kdf.hkdf.salt, 'base64'));
  } else {
    if (!passphrase) throw new BackupCryptoError('backup_passphrase_required', '这个备份包已加密，请输入备份口令');
    const scryptParams = normalizeScryptParams(kdf.scrypt);
    const salt = typeof kdf.scrypt.salt === 'string' && kdf.scrypt.salt ? Buffer.from(kdf.scrypt.salt, 'base64') : null;
    if (!salt) throw new BackupCryptoError('backup_invalid', '备份包缺少盐值');
    const master = scryptKey(String(passphrase), salt, scryptParams);
    key = fileKeyOf(master, Buffer.from(kdf.hkdf.salt, 'base64'));
  }
  if (!verifyKeyCheck(key, header.keyCheck)) {
    throw new BackupCryptoError('backup_bad_passphrase', '备份口令不正确');
  }
  const iv = Buffer.from(String(header.iv || ''), 'base64');
  if (iv.length !== IV_BYTES) throw new BackupCryptoError('backup_invalid', '备份包 IV 异常');
  const tagHandle = await fsp.open(src, 'r');
  let tag;
  try {
    tag = Buffer.alloc(TAG_BYTES);
    const got = await tagHandle.read(tag, 0, TAG_BYTES, tagOffset);
    if (got.bytesRead !== TAG_BYTES) throw new BackupCryptoError('backup_invalid', '备份包校验值缺失');
  } finally {
    await tagHandle.close().catch(() => {});
  }
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const out = fs.createWriteStream(dest, { mode: 0o600 });
  const write = (chunk) => new Promise((resolve, reject) => {
    if (!out.write(chunk)) {
      out.once('drain', resolve);
      out.once('error', reject);
    } else {
      resolve();
    }
  });
  try {
    if (payloadLength > 0) {
      const input = fs.createReadStream(src, { start: payloadOffset, end: tagOffset - 1 });
      for await (const chunk of input) {
        const plain = decipher.update(chunk);
        if (plain.length) await write(plain);
      }
    }
    const last = decipher.final();
    if (last.length) await write(last);
    await new Promise((resolve, reject) => {
      out.end(() => resolve());
      out.once('error', reject);
    });
    return { header };
  } catch (err) {
    out.destroy();
    await fsp.rm(dest, { force: true }).catch(() => {});
    if (err && err.code === 'ERR_OSSL_BAD_DECRYPT') {
      throw new BackupCryptoError('backup_invalid', '备份包校验失败，可能已损坏');
    }
    if (err instanceof BackupCryptoError) throw err;
    throw new BackupCryptoError('backup_invalid', '备份包校验失败，可能已损坏');
  }
}
