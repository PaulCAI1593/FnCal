// 0.9.2（任务书 §三·四）：备份目的地四种实现，统一 `test / put / list / remove / fetch`。
//
// - local：`<root>/<userId>/backups/`
// - nas：授权根内的 `<根>/FnCal-备份/<userId>/`，写入前真实探测（旧目录只读兼容）
// - webdav：PUT/GET/DELETE/PROPFIND，Basic，30 s 超时、失败重试 1 次；只在 `<path>/<userId>/` 内
// - s3：手写 SigV4（PUT/DELETE/GET/ListObjectsV2），默认 path-style；只在 `<prefix>/<userId>/` 内
//
// 0.9.30 R53（用户 2026-11-26 定「备份也是，用户之间分别隔离」）：四个目的地都按 userId
// 分子目录，子目录名用不可改的 userId、不用显示名；列表与读取只在本用户子目录内解析，
// 越界一律按「找不到备份包」处理，不 500、不泄漏别人的包名。
//
// 密钥只留在 `backup.json`（0600）；返回值与日志都不带密钥。

import fsp from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { createHash, createHmac, randomUUID } from 'node:crypto';

import { authorisedRoots } from './trim-acl.mjs';
import { resolveInsideRoots } from './folders.mjs';

const WEBDAV_TIMEOUT_MS = 30 * 1000;

export class DestinationError extends Error {
  constructor(code, message, detail = '') {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

function rootsFor(target) {
  const roots = authorisedRoots().map((item) => (typeof item === 'string' ? item : item && item.path)).filter(Boolean);
  return roots.length ? roots : [target];
}

/**
 * 0.9.30 R53：备份目的地统一按 userId 分子目录。
 * 取不到合法 userId 时直接拒绝——绝不回退到整目录，否则用户之间又会互相可见。
 */
function userSegment(userId) {
  const value = String(userId || '').trim();
  const bad = !value || value === '.' || value === '..' || /[\\/\u0000]/.test(value);
  if (bad) throw new DestinationError('backup_user_missing', '无法确定当前用户，备份已取消');
  return value;
}

/** 0.9.30 R53：只接受裸文件名，`..`、分隔符、绝对路径都压回同名文件，避免越出本用户子目录。 */
function bareName(value) {
  const text = String(value || '');
  const name = path.basename(text);
  if (!name || name === '.' || name === '..') return '';
  return name;
}

async function probeWritable(dir) {
  const probe = path.join(dir, `.fncal-probe-${process.pid}-${Date.now()}.tmp`);
  try {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(probe, 'fncal');
    const back = await fsp.readFile(probe, 'utf8');
    await fsp.unlink(probe);
    return back === 'fncal';
  } catch {
    await fsp.rm(probe, { force: true }).catch(() => {});
    return false;
  }
}

async function writeProbe(dir) {
  return probeWritable(dir);
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key, data, encoding) {
  return createHmac('sha256', key).update(data).digest(encoding);
}

/** S3 SigV4；payload 用 UNSIGNED-PAYLOAD（HTTPS 下合法，省去二次扫描）。 */
function signS3({ method, url, headers, accessKeyId, secretAccessKey, region, service = 's3' }) {
  const u = new URL(url);
  const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = 'UNSIGNED-PAYLOAD';
  const merged = { host: u.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  for (const [key, value] of Object.entries(headers || {})) merged[key.toLowerCase()] = value;
  const names = Object.keys(merged).sort();
  const canonicalHeaders = names.map((name) => `${name}:${String(merged[name]).trim()}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalQuery = [...u.searchParams.entries()]
    .map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalUri = u.pathname.split('/').map((part) => encodeURIComponent(part)).join('/') || '/';
  const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign, 'hex');
  return {
    ...merged,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function s3Url(settings, key = '') {
  const endpoint = String(settings.endpoint || '').replace(/\/+$/, '');
  if (!endpoint) throw new DestinationError('s3_unreachable', 'S3 地址未填写');
  const u = new URL(endpoint);
  const prefix = String(settings.prefix == null ? '' : settings.prefix).replace(/^\/+|\/+$/g, '');
  const objectKey = [prefix, key].filter(Boolean).join('/');
  if (settings.pathStyle !== false) {
    const base = `${u.origin}${u.pathname.replace(/\/+$/, '')}/${encodeURIComponent(settings.bucket)}`;
    return objectKey ? `${base}/${objectKey.split('/').map(encodeURIComponent).join('/')}` : base;
  }
  const base = `${u.protocol}//${settings.bucket}.${u.host}${u.pathname.replace(/\/+$/, '')}`;
  return objectKey ? `${base}/${objectKey.split('/').map(encodeURIComponent).join('/')}` : base;
}

function s3Request(settings, method, key, { body = null, query = null } = {}) {
  let target = s3Url(settings, key);
  if (query) {
    const u = new URL(target);
    for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    target = u.toString();
  }
  const headers = signS3({
    method,
    url: target,
    headers: body ? { 'content-length': String(body.length) } : {},
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
    region: settings.region || 'us-east-1',
  });
  return { url: target, headers };
}

function sendHttp({ url, method, headers = {}, timeoutMs = 30000, body = null }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new DestinationError('destination_unreachable', '连接备份位置超时')));
    req.on('error', (err) => {
      if (err instanceof DestinationError) return reject(err);
      reject(new DestinationError('destination_unreachable', '无法连接备份位置', err.code || err.message));
    });
    if (body) req.write(body);
    req.end();
  });
}

async function withRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err && err.code && err.code !== 'destination_unreachable' && err.code !== 's3_unreachable') throw err;
    return fn();
  }
}

/** 0.9.30 R53：WebDAV 对象路径固定是 `<base>/<path>/<userId>/<name>`，没有 userId 段不出路径。 */
function webdavUrl(settings, name = '', segment = '') {
  const base = String(settings.url || '').replace(/\/+$/, '');
  if (!base) throw new DestinationError('destination_unreachable', 'WebDAV 地址未填写');
  const folder = String(settings.path || '').replace(/^\/+|\/+$/g, '');
  const parts = [base];
  if (folder) parts.push(folder.split('/').map(encodeURIComponent).join('/'));
  if (segment) parts.push(encodeURIComponent(segment));
  if (name) parts.push(encodeURIComponent(name));
  return parts.join('/');
}

/** 0.9.30 R53：服务器不一定自动建目录，PUT 前尽力 MKCOL 一次；失败不阻断，交给 PUT 报状态码。 */
async function ensureWebdavDir(settings, segment) {
  try {
    return await sendHttp({
      url: webdavUrl(settings, '', segment),
      method: 'MKCOL',
      headers: { ...authHeader(settings), 'content-length': '0' },
      timeoutMs: WEBDAV_TIMEOUT_MS,
    });
  } catch {
    return null;
  }
}

function authHeader(settings) {
  const token = Buffer.from(`${settings.username || ''}:${settings.password || ''}`).toString('base64');
  return { authorization: `Basic ${token}` };
}

async function webdavTest(settings, segment = '') {
  const target = webdavUrl(settings, '', segment);
  const res = await withRetry(() => sendHttp({
    url: target,
    method: 'PROPFIND',
    headers: { ...authHeader(settings), depth: '0', 'content-length': '0' },
    timeoutMs: WEBDAV_TIMEOUT_MS,
  }));
  if (res.status >= 200 && res.status < 300) return { ok: true, message: '可写入' };
  if (res.status === 401 || res.status === 403) return { ok: false, message: 'WebDAV 用户名或密码不正确' };
  if (res.status === 404) {
    // 目录可能不存在：允许保存，PUT 时再建。
    return { ok: true, message: '服务器可达；目录将由备份创建' };
  }
  return { ok: false, message: `WebDAV 返回 ${res.status}` };
}

/** 按设置造一个目的地；`settings.destination` 形状见 `backup-settings.mjs`。 */
export function createDestination({ store, userId, owner, destination, logger = null }) {
  const kind = destination && destination.kind ? destination.kind : 'local';
  if (kind === 'local') {
    const userDir = store.userPaths(userId).userDir;
    const dir = path.join(userDir, 'backups');
    return {
      kind,
      display: '本机',
      dir,
      async test() {
        const ok = await writeProbe(dir);
        return ok ? { ok: true, message: '可写入' } : { ok: false, message: '目录不可写' };
      },
      async put(filePath, name) {
        await fsp.mkdir(dir, { recursive: true });
        const target = path.join(dir, name);
        await fsp.copyFile(filePath, target);
        return { name, path: target };
      },
      async list() {
        const names = await fsp.readdir(dir).catch(() => []);
        const out = [];
        for (const name of names) {
          if (!/\.tar\.gz(\.enc)?$/.test(name)) continue;
          const stat = await fsp.stat(path.join(dir, name)).catch(() => null);
          if (stat && stat.isFile()) out.push({ name, bytes: stat.size, mtimeMs: stat.mtimeMs });
        }
        return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
      },
      async remove(name) {
        await fsp.rm(path.join(dir, name), { force: true });
      },
      async fetch(name) {
        return path.join(dir, name);
      },
    };
  }
  if (kind === 'nas') {
    return createNasDestination({ store, userId, owner, destination, logger });
  }
  if (kind === 'webdav') {
    const settings = destination;
    // 0.9.30 R53：WebDAV 的一切读、写、列都在 `<path>/<userId>/` 子目录内。
    const segment = userSegment(userId);
    return {
      kind,
      display: 'WebDAV',
      async test() {
        try {
          return await webdavTest(settings, segment);
        } catch (err) {
          return { ok: false, message: err.message || '无法连接备份位置' };
        }
      },
      async put(filePath, name) {
        const safe = bareName(name);
        if (!safe) throw new DestinationError('backup_invalid', '备份文件名不合法');
        const body = await fsp.readFile(filePath);
        await ensureWebdavDir(settings, segment);
        const res = await withRetry(() => sendHttp({
          url: webdavUrl(settings, safe, segment),
          method: 'PUT',
          headers: { ...authHeader(settings), 'content-type': 'application/gzip', 'content-length': String(body.length) },
          body,
          timeoutMs: 10 * 60 * 1000,
        }));
        if (res.status < 200 || res.status >= 300) {
          throw new DestinationError('destination_unreachable', `WebDAV 上传失败（${res.status}）`);
        }
        return { name: safe };
      },
      async list() {
        try {
          const res = await withRetry(() => sendHttp({
            url: webdavUrl(settings, '', segment),
            method: 'PROPFIND',
            headers: { ...authHeader(settings), depth: '1', 'content-length': '0' },
            timeoutMs: WEBDAV_TIMEOUT_MS,
          }));
          if (res.status < 200 || res.status >= 300) return [];
          const hrefs = [...res.body.toString('utf8').matchAll(/<d:href>([^<]+)<\/d:href>/gi)].map((m) => decodeURIComponent(m[1]));
          const out = [];
          for (const href of hrefs) {
            const parts = href.split('?')[0].split('/').filter(Boolean);
            // 只收「本用户子目录里的对象」：userId 段必须正好在文件名前一段；
            // 服务器若回了父目录或别的目录，这里一律丢掉（越界按找不到处理）。
            if (parts.length < 2) continue;
            if (parts[parts.length - 2] !== segment) continue;
            const name = parts[parts.length - 1];
            if (name && /\.tar\.gz(\.enc)?$/.test(name)) out.push({ name });
          }
          return out;
        } catch {
          return [];
        }
      },
      async remove(name) {
        const safe = bareName(name);
        if (!safe) return;
        const res = await sendHttp({ url: webdavUrl(settings, safe, segment), method: 'DELETE', headers: authHeader(settings), timeoutMs: WEBDAV_TIMEOUT_MS });
        if (res.status >= 400 && res.status !== 404) throw new DestinationError('destination_unreachable', `WebDAV 删除失败（${res.status}）`);
      },
      async fetch(name) {
        const safe = bareName(name);
        if (!safe) throw new DestinationError('backup_not_found', '找不到这个备份包，请刷新列表后重选');
        const res = await sendHttp({ url: webdavUrl(settings, safe, segment), method: 'GET', headers: authHeader(settings), timeoutMs: 10 * 60 * 1000 });
        // 不存在与越界同口径：按「找不到备份包」返回，不 500、不泄漏别人的包名。
        if (res.status === 404 || res.status === 410) throw new DestinationError('backup_not_found', '找不到这个备份包，请刷新列表后重选');
        if (res.status !== 200) throw new DestinationError('destination_unreachable', `WebDAV 读取失败（${res.status}）`);
        const tmp = path.join(store.userPaths(userId).userDir, 'backups', '.download', `${randomUUID()}.tar.gz`);
        await fsp.mkdir(path.dirname(tmp), { recursive: true });
        await fsp.writeFile(tmp, res.body);
        return tmp;
      },
    };
  }
  if (kind === 's3') {
    const settings = destination;
    // 0.9.30 R53：S3 的读写只在 `<prefix>/<userId>/` 下解析，桶根与其他前缀不参与列表。
    const segment = userSegment(userId);
    const listPrefix = () => {
      const prefix = String(settings.prefix == null ? '' : settings.prefix).replace(/^\/+|\/+$/g, '');
      return `${prefix ? `${prefix}/` : ''}${segment}/`;
    };
    return {
      kind,
      display: 'S3',
      async test() {
        try {
          const { url, headers } = s3Request(settings, 'GET', '', { query: { 'list-type': '2', 'max-keys': '1', prefix: listPrefix() } });
          const res = await withRetry(() => sendHttp({ url, method: 'GET', headers, timeoutMs: 30000 }));
          if (res.status === 200) return { ok: true, message: '可写入' };
          if (res.status === 403) return { ok: false, message: 'S3 拒绝访问（检查密钥与桶权限）' };
          return { ok: false, message: `S3 返回 ${res.status}` };
        } catch (err) {
          return { ok: false, message: err.message || '无法连接备份位置' };
        }
      },
      async put(filePath, name) {
        const safe = bareName(name);
        if (!safe) throw new DestinationError('backup_invalid', '备份文件名不合法');
        const body = await fsp.readFile(filePath);
        const { url, headers } = s3Request(settings, 'PUT', `${segment}/${safe}`, { body });
        const res = await withRetry(() => sendHttp({ url, method: 'PUT', headers: { ...headers, 'content-type': 'application/gzip' }, body, timeoutMs: 30 * 60 * 1000 }));
        if (res.status < 200 || res.status >= 300) {
          throw new DestinationError('s3_unreachable', `S3 上传失败（${res.status}）`, String(res.body).slice(0, 200));
        }
        return { name: safe };
      },
      async list() {
        try {
          const prefix = listPrefix();
          const { url, headers } = s3Request(settings, 'GET', '', { query: { 'list-type': '2', prefix } });
          const res = await withRetry(() => sendHttp({ url, method: 'GET', headers, timeoutMs: 30000 }));
          if (res.status !== 200) return [];
          const xml = res.body.toString('utf8');
          const out = [];
          for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
            const block = match[1];
            const key = (block.match(/<Key>([^<]+)<\/Key>/) || [])[1];
            const size = Number((block.match(/<Size>(\d+)<\/Size>/) || [])[1] || 0);
            if (!key || !key.startsWith(prefix)) continue;
            // 只要本用户子目录的直接子对象；更深层的 key 与别的前缀一律丢掉。
            const name = key.slice(prefix.length);
            if (!name || name.includes('/')) continue;
            if (/\.tar\.gz(\.enc)?$/.test(name)) out.push({ name, key, bytes: size });
          }
          return out;
        } catch {
          return [];
        }
      },
      async remove(name) {
        const safe = bareName(name);
        if (!safe) return;
        const { url, headers } = s3Request(settings, 'DELETE', `${segment}/${safe}`);
        const res = await withRetry(() => sendHttp({ url, method: 'DELETE', headers, timeoutMs: 30000 }));
        if (res.status >= 400 && res.status !== 404) throw new DestinationError('s3_unreachable', `S3 删除失败（${res.status}）`);
      },
      async fetch(name) {
        const safe = bareName(name);
        if (!safe) throw new DestinationError('backup_not_found', '找不到这个备份包，请刷新列表后重选');
        const { url, headers } = s3Request(settings, 'GET', `${segment}/${safe}`);
        const res = await sendHttp({ url, method: 'GET', headers, timeoutMs: 30 * 60 * 1000 });
        // 不存在与越界同口径：按「找不到备份包」返回，不 500、不泄漏别人的包名。
        if (res.status === 404) throw new DestinationError('backup_not_found', '找不到这个备份包，请刷新列表后重选');
        if (res.status !== 200) throw new DestinationError('s3_unreachable', `S3 读取失败（${res.status}）`);
        const tmp = path.join(store.userPaths(userId).userDir, 'backups', '.download', `${randomUUID()}.tar.gz`);
        await fsp.mkdir(path.dirname(tmp), { recursive: true });
        await fsp.writeFile(tmp, res.body);
        return tmp;
      },
    };
  }
  throw new DestinationError('destination_unreachable', '备份目的地类型不支持');
}

/**
 * 0.9.16 B12 修（本地实测发现）：本函数此前声明为 `async`，但函数体只定义方法、
 * 没有任何顶层 await，于是 `createDestination()` 对 NAS 返回 Promise，调用方同步取
 * `.put/.list` 全是 undefined——NAS 备份目的地实际从未可用。改为同步返回对象；
 * 方法内部的异步逻辑不变。
 */
function createNasDestination({ store, userId, owner, destination, logger }) {
  const rawRoot = String(destination.root || '').trim();
  let base = '';
  async function resolveBase() {
    if (!rawRoot || !path.isAbsolute(rawRoot)) {
      throw new DestinationError('backup_root_unusable', 'NAS 备份文件夹必须是绝对路径');
    }
    let located;
    try {
      located = await resolveInsideRoots(rawRoot, rootsFor(rawRoot));
    } catch {
      throw new DestinationError('backup_root_unusable', '该目录不在允许的文件夹内：请在 fnOS 的 FnCal 应用设置 →「可访问的文件」里添加，改完授权请重启 FnCal');
    }
    return path.join(located.real, 'FnCal-备份');
  }
  const baseDir = async () => {
    if (!base) base = await resolveBase();
    return base;
  };
  /**
   * 0.9.30 R53（用户 2026-11-26 定「备份也是，用户之间分别隔离」）：
   * 包目录从 `<根>/FnCal-备份/<用户名>/` 换成 `<根>/FnCal-备份/<userId>/`。
   * 旧目录仍参与列出/下载/retention（只读兼容）：0.9.16–0.9.29 的 `<用户名>/`
   * 目录，以及 0.9.15 及更早回落成 userId 的目录（现在与 userId 目录同名）。
   * 新写入只进 userId 目录。只扫这两层，不递归、不跟随符号链接，避免列出其他用户的目录。
   */
  const writeSegment = userSegment(userId);
  async function dirs() {
    const root = await baseDir();
    const out = [path.join(root, writeSegment)];
    // 旧布局用显示名做目录名；只认裸名字，避免经显示名带分隔符跳出备份根。
    const legacyName = String(owner || '').trim();
    if (legacyName && legacyName !== writeSegment && path.basename(legacyName) === legacyName) {
      out.push(path.join(root, legacyName));
    }
    return out;
  }
  const dir = async () => (await dirs())[0];
  /** 按文件名定位：优先当前用户名目录，其次旧 uuid 目录；都找不到时返回当前目录路径（调用方得 ENOENT）。 */
  async function locate(name) {
    const value = String(name || '');
    const all = await dirs();
    // 只接受裸文件名：带分隔符/`..` 的输入压回当前目录内的同名文件，避免越出备份目录。
    const safeName = path.basename(value);
    if (!value || value !== safeName) return path.join(all[0], safeName);
    for (const folder of all) {
      const candidate = path.join(folder, safeName);
      const stat = await fsp.stat(candidate).catch(() => null);
      if (stat && stat.isFile()) return candidate;
    }
    return path.join(all[0], safeName);
  }
  return {
    kind: 'nas',
    display: 'NAS 文件夹',
    async test() {
      try {
        const target = await dir();
        const ok = await writeProbe(target);
        if (!ok) {
          return { ok: false, message: '目录不可写：请在 fnOS 的 FnCal 应用设置 →「可访问的文件」里给 FnCal 运行用户读写权限，改完重启 FnCal' };
        }
        return { ok: true, message: '可写入（备份放在该目录的 FnCal-备份 子目录，按用户分开存放）' };
      } catch (err) {
        return { ok: false, message: err.message || '目录不可写' };
      }
    },
    async put(filePath, name) {
      const safe = bareName(name);
      if (!safe) throw new DestinationError('backup_invalid', '备份文件名不合法');
      const target = await dir();
      await fsp.mkdir(target, { recursive: true });
      const dest = path.join(target, safe);
      await fsp.copyFile(filePath, dest);
      return { name: safe, path: dest };
    },
    async list() {
      const seen = new Map();
      for (const folder of await dirs().catch(() => [])) {
        const entries = await fsp.readdir(folder, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (!entry.isFile() || !/\.tar\.gz(\.enc)?$/.test(entry.name)) continue;
          if (seen.has(entry.name)) continue;
          const stat = await fsp.stat(path.join(folder, entry.name)).catch(() => null);
          if (stat && stat.isFile()) seen.set(entry.name, { name: entry.name, bytes: stat.size, mtimeMs: stat.mtimeMs });
        }
      }
      return [...seen.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
    },
    async remove(name) {
      const target = await locate(name);
      await fsp.rm(target, { force: true });
    },
    async fetch(name) {
      return locate(name);
    },
  };
}

export { writeProbe };

export function describeDestination(destination, { forClient = false } = {}) {
  const kind = destination && destination.kind ? destination.kind : 'local';
  const out = { kind };
  if (kind === 'nas') out.root = destination.root || '';
  if (kind === 'webdav') {
    out.url = destination.url || '';
    out.username = destination.username || '';
    out.path = destination.path || '';
    if (forClient) out.hasPassword = Boolean(destination.password);
  }
  if (kind === 's3') {
    out.endpoint = destination.endpoint || '';
    out.region = destination.region || 'us-east-1';
    out.bucket = destination.bucket || '';
    out.prefix = destination.prefix || '';
    out.accessKeyId = destination.accessKeyId || '';
    out.pathStyle = destination.pathStyle !== false;
    if (forClient) out.hasSecret = Boolean(destination.secretAccessKey);
  }
  return out;
}

export function redactDestination(destination) {
  const copy = { ...(destination || {}) };
  delete copy.password;
  delete copy.secretAccessKey;
  return copy;
}

