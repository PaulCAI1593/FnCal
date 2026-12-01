#!/usr/bin/env node
/**
 * 0.9.30 R53（用户 2026-11-26 定「备份也是，用户之间分别隔离」）：
 * WebDAV / S3 / NAS 三个备份目的地都必须只在「本用户子目录」内读写。
 *
 * 本套件用本地 http mock 跑真实请求，断言的是「请求路径」而不是内部变量：
 *   - WebDAV：MKCOL / PUT / PROPFIND / GET / DELETE 的路径都必须含 `/<path>/<userId>/`；
 *     服务器把别的用户目录的 href 一起回上来时，列表必须丢掉；
 *     取不到的包（不存在 / 越界）必须回 backup_not_found，不是 500。
 *   - S3：对象 key 必须是 `<prefix>/<userId>/<name>`；列表 query 的 prefix 必须带 userId；
 *     返回里别的用户 key、以及本用户下更深层的 key 都必须丢掉。
 *   - NAS：A 列出、下载、删除都碰不到 B 的包（反证）。
 *   - 三个目的地都：拿不到 userId 时直接拒绝（backup_user_missing），不回退整目录。
 *
 * 跑法（cwd 必须是 `code`）：`node app/test/backup-r53-user-dirs.test.mjs`
 *
 * 说明：`app/lib/trim-acl.mjs` 的授权根是模块加载时快照，所以先在进程里设置
 * `TRIM_DATA_ACCESSIBLE_PATHS`，再动态 import `backup-destinations.mjs`。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const TMP = path.join(process.cwd(), 'build-tmp', `tmp-r53-user-dirs-${process.pid}`);
if (!/code[\\/]build-tmp$/.test(path.dirname(TMP))) {
  throw new Error(`临时目录必须在 code/build-tmp 下，实际=${TMP}｜请从 code 目录运行本测试`);
}
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const OWNER_A = 'alice';
const OWNER_B = 'bob';

process.env.TRIM_DATA_ACCESSIBLE_PATHS = TMP;
const { createDestination, DestinationError } = await import('../lib/backup-destinations.mjs');

let checks = 0;
let failed = 0;
function ok(label, cond, detail) {
  checks += 1;
  if (!cond) {
    failed += 1;
    console.log(`[FAIL] ${label}${detail === undefined ? '' : ` | ${detail}`}`);
  }
}
const store = { userPaths: (userId) => ({ userDir: path.join(TMP, 'users', String(userId)) }) };
for (const id of [USER_A, USER_B]) fs.mkdirSync(path.join(TMP, 'users', id), { recursive: true });

const srcFile = path.join(TMP, 'payload.tar.gz');
fs.writeFileSync(srcFile, 'GZIPBYTES');

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/* ---------------------------------------------------------------- WebDAV mock */
const WEBDAV_BASE = '/dav/backups';
const davFiles = new Set();
const davSeen = [];
function davHandler(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  davSeen.push(`${req.method} ${p}`);
  req.resume();
  req.on('end', () => {
    if (req.method === 'MKCOL') {
      res.statusCode = davFiles.has(`${p}/`) ? 405 : 201;
      res.end('');
      return;
    }
    if (req.method === 'PUT') {
      davFiles.add(p);
      res.statusCode = 201;
      res.end('');
      return;
    }
    if (req.method === 'DELETE') {
      if (!davFiles.delete(p)) {
        res.statusCode = 404;
        res.end('');
        return;
      }
      res.statusCode = 204;
      res.end('');
      return;
    }
    if (req.method === 'PROPFIND') {
      // 故意把「别的用户目录」和「父目录」的 href 一起回上来，验证列表会丢掉它们。
      const own = [...davFiles].filter((item) => item.startsWith(`${p}/`));
      const hrefs = [
        `${p}/`,
        ...own,
        `${WEBDAV_BASE}/${USER_B}/leak.tar.gz`,
        `${WEBDAV_BASE}/bob/leak2.tar.gz`,
      ];
      res.statusCode = 207;
      res.setHeader('content-type', 'application/xml; charset=utf-8');
      res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${hrefs
        .map((href) => `<d:response><d:href>${href}</d:href></d:response>`)
        .join('')}</d:multistatus>`);
      return;
    }
    if (req.method === 'GET') {
      if (!davFiles.has(p)) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      res.statusCode = 200;
      res.end('GZIPBYTES');
      return;
    }
    res.statusCode = 405;
    res.end('');
  });
}

const { server: davServer, port: davPort } = await listen(davHandler);
try {
  const dav = createDestination({
    store,
    userId: USER_A,
    owner: OWNER_A,
    destination: {
      kind: 'webdav',
      url: `http://127.0.0.1:${davPort}/dav`,
      path: 'backups',
      username: 'u',
      password: 'p',
    },
  });

  const test = await dav.test();
  ok('WebDAV test 探的是本用户子目录', davSeen.includes(`PROPFIND ${WEBDAV_BASE}/${USER_A}`), JSON.stringify(davSeen));
  ok('WebDAV test 通过', test.ok === true, JSON.stringify(test));

  const put = await dav.put(srcFile, 'FnCal-backup-alice-20261125-010000-manual.tar.gz');
  const putPath = `${WEBDAV_BASE}/${USER_A}/FnCal-backup-alice-20261125-010000-manual.tar.gz`;
  ok('WebDAV put 路径带 userId 段', davSeen.includes(`PUT ${putPath}`), JSON.stringify(davSeen.filter((x) => x.startsWith('PUT'))));
  ok('WebDAV put 前先建目录', davSeen.includes(`MKCOL ${WEBDAV_BASE}/${USER_A}`), JSON.stringify(davSeen.filter((x) => x.startsWith('MKCOL'))));
  ok('WebDAV put 回原名', put.name === path.basename(putPath), put.name);

  const list = await dav.list();
  const names = list.map((item) => item.name);
  ok('WebDAV 列表只收本用户子目录的对象', names.length === 1 && names[0] === path.basename(putPath), JSON.stringify(names));
  ok('WebDAV 列表丢掉别的用户目录的 href', !names.some((n) => n.startsWith('leak')), JSON.stringify(names));

  let missingCode = '';
  try {
    await dav.fetch('leak2.tar.gz');
  } catch (err) {
    missingCode = err.code || '';
  }
  ok('WebDAV 取不到的包回 backup_not_found（不是 500）', missingCode === 'backup_not_found', missingCode);
  ok('WebDAV 取包只走本用户子目录', davSeen.includes(`GET ${WEBDAV_BASE}/${USER_A}/leak2.tar.gz`), JSON.stringify(davSeen.filter((x) => x.startsWith('GET'))));

  const traversal = await dav.put(srcFile, '../escape.tar.gz');
  ok('WebDAV 名字带 .. 压回本用户子目录', davSeen.includes(`PUT ${WEBDAV_BASE}/${USER_A}/escape.tar.gz`), JSON.stringify(davSeen.filter((x) => x.includes('escape'))));
  ok('WebDAV 越界名回原名', traversal.name === 'escape.tar.gz', traversal.name);

  await dav.remove(path.basename(putPath));
  ok('WebDAV 删除只删本用户子目录对象', davSeen.includes(`DELETE ${putPath}`), JSON.stringify(davSeen.filter((x) => x.startsWith('DELETE'))));
} finally {
  await new Promise((resolve) => davServer.close(resolve));
}

/* ---------------------------------------------------------------- S3 mock */
const S3_PREFIX = 'fncal';
const s3Objects = new Set();
const s3Seen = [];
function s3Handler(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  s3Seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
  req.resume();
  req.on('end', () => {
    const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+\//, ''));
    if (req.method === 'PUT') {
      s3Objects.add(key);
      res.statusCode = 200;
      res.end('');
      return;
    }
    if (req.method === 'DELETE') {
      if (!s3Objects.delete(key)) {
        res.statusCode = 404;
        res.end('');
        return;
      }
      res.statusCode = 204;
      res.end('');
      return;
    }
    if (req.method === 'GET') {
      if (url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') || '';
        // 故意混入：别的用户 key、本用户下更深层的 key、前缀相近的 key。
        const keys = [
          `${prefix}own.tar.gz`,
          `fncal/otheruser/leak.tar.gz`,
          `${prefix}sub/deep.tar.gz`,
          `fncalx/${USER_A}/lookalike.tar.gz`,
        ];
        res.statusCode = 200;
        res.setHeader('content-type', 'application/xml; charset=utf-8');
        res.end(`<?xml version="1.0"?><ListBucketResult>${keys
          .map((k) => `<Contents><Key>${k}</Key><Size>9</Size></Contents>`)
          .join('')}</ListBucketResult>`);
        return;
      }
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.statusCode = 405;
    res.end('');
  });
}

const { server: s3Server, port: s3Port } = await listen(s3Handler);
try {
  const s3 = createDestination({
    store,
    userId: USER_A,
    owner: OWNER_A,
    destination: {
      kind: 's3',
      endpoint: `http://127.0.0.1:${s3Port}`,
      bucket: 'bkt',
      prefix: S3_PREFIX,
      region: 'us-east-1',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      pathStyle: true,
    },
  });

  const test = await s3.test();
  const testReq = s3Seen.find((item) => item.method === 'GET' && item.query['list-type'] === '2');
  ok('S3 test 的列表 prefix 带 userId', Boolean(testReq) && testReq.query.prefix === `${S3_PREFIX}/${USER_A}/`, JSON.stringify(testReq));
  ok('S3 test 通过', test.ok === true, JSON.stringify(test));

  await s3.put(srcFile, 'FnCal-backup-alice-20261125-020000-manual.tar.gz');
  const putKey = `${S3_PREFIX}/${USER_A}/FnCal-backup-alice-20261125-020000-manual.tar.gz`;
  ok('S3 put 的 key 带 userId 段', s3Seen.some((item) => item.method === 'PUT' && item.path === `/bkt/${putKey}`), JSON.stringify(s3Seen.filter((x) => x.method === 'PUT')));

  const list = await s3.list();
  const names = list.map((item) => item.name);
  ok('S3 列表只收本用户子目录的直接子对象', names.length === 1 && names[0] === 'own.tar.gz', JSON.stringify(names));
  ok('S3 列表丢掉别的用户 key', !names.includes('leak.tar.gz'), JSON.stringify(names));
  ok('S3 列表丢掉本用户下更深层的 key', !names.includes('deep.tar.gz'), JSON.stringify(names));

  let s3Missing = '';
  try {
    await s3.fetch('leak.tar.gz');
  } catch (err) {
    s3Missing = err.code || '';
  }
  ok('S3 取不到的包回 backup_not_found', s3Missing === 'backup_not_found', s3Missing);
  ok('S3 取包 key 只在本用户子目录', s3Seen.some((item) => item.method === 'GET' && item.path === `/bkt/${S3_PREFIX}/${USER_A}/leak.tar.gz`), JSON.stringify(s3Seen.filter((x) => x.method === 'GET')));

  await s3.remove('FnCal-backup-alice-20261125-020000-manual.tar.gz');
  ok('S3 删除只删本用户子目录 key', s3Seen.some((item) => item.method === 'DELETE' && item.path === `/bkt/${putKey}`), JSON.stringify(s3Seen.filter((x) => x.method === 'DELETE')));
} finally {
  await new Promise((resolve) => s3Server.close(resolve));
}

/* ---------------------------------------------------------------- NAS 反证：A 碰不到 B */
const NAS = path.join(TMP, 'nas');
fs.mkdirSync(NAS, { recursive: true });
const B_NAME = 'FnCal-backup-bob-20261125-030000-manual.tar.gz';
const destB = createDestination({ store, userId: USER_B, owner: OWNER_B, destination: { kind: 'nas', root: NAS } });
await destB.put(srcFile, B_NAME);
const bPath = path.join(NAS, 'FnCal-备份', USER_B, B_NAME);
ok('NAS B 的包落在 B 的 userId 目录', fs.existsSync(bPath), bPath);

const destA = createDestination({ store, userId: USER_A, owner: OWNER_A, destination: { kind: 'nas', root: NAS } });
const aNames = (await destA.list()).map((item) => item.name);
ok('NAS A 的列表里没有 B 的包', !aNames.includes(B_NAME), JSON.stringify(aNames));
const aFetch = await destA.fetch(B_NAME);
ok('NAS A 用 B 的包名取，只能落在 A 自己的目录', aFetch.startsWith(path.join(NAS, 'FnCal-备份', USER_A)), aFetch);
ok('NAS A 用 B 的包名取不到真实文件', !fs.existsSync(aFetch), aFetch);
await destA.remove(B_NAME);
ok('NAS A 删不掉 B 的包', fs.existsSync(bPath));

/* ---------------------------------------------------------------- 拿不到 userId 一律拒绝 */
for (const kind of ['nas', 'webdav', 's3']) {
  let code = '';
  try {
    createDestination({
      store,
      userId: '',
      owner: OWNER_A,
      destination: kind === 'nas'
        ? { kind, root: NAS }
        : kind === 'webdav'
          ? { kind, url: 'http://127.0.0.1:1', path: 'backups' }
          : { kind, endpoint: 'http://127.0.0.1:1', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK' },
    });
  } catch (err) {
    code = err.code || '';
  }
  ok(`${kind} 拿不到 userId 时拒绝（backup_user_missing）`, code === 'backup_user_missing', code);
}
ok('backup_user_missing 是 DestinationError', new DestinationError('backup_user_missing', 'x') instanceof Error);

/* ------------------------------------------------ 服务层反证：A 用 B 的包名下载/恢复必失败 */
const { createStore } = await import('../store/file-store.mjs');
const { createBackupService } = await import('../lib/backup-service.mjs');
const calRoot = path.join(TMP, 'calendars');
fs.mkdirSync(calRoot, { recursive: true });
const store2 = createStore({ root: calRoot, logger: null });
const accounts = {
  findById: async (id) => {
    if (id === USER_A) return { id: USER_A, displayName: OWNER_A };
    if (id === USER_B) return { id: USER_B, displayName: OWNER_B };
    return null;
  },
};
const svc = createBackupService({ store: store2, accounts, version: '0.9.30' });
for (const id of [USER_A, USER_B]) {
  await svc.settingsStore.write(id, { destination: { kind: 'nas', root: NAS } });
}
const aList = (await svc.listBackups(USER_A)).map((item) => item.name);
ok('服务层：A 的备份列表看不到 B 的包', !aList.includes(B_NAME), JSON.stringify(aList));
let svcCode = '';
try {
  await svc.download(USER_A, B_NAME);
} catch (err) {
  svcCode = err.code || '';
}
// 恢复的来源只有「自己列出的包」（走 service.download）或自己上传的包体；
// download 拿不到包，恢复就拿不到包，所以这条等价于「A 用 B 的包恢复必失败」。
ok('服务层：A 用 B 的包名下载必失败（backup_not_found）', svcCode === 'backup_not_found', svcCode);
const bOwn = await svc.download(USER_B, B_NAME);
ok('服务层：B 自己的包仍能取到', bOwn === bPath, bOwn);

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`SUMMARY checks=${checks} failed=${failed}`);
process.exit(failed ? 1 : 0);
