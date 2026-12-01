/**
 * 0.9.25 R18：NAS 备份目的地的 root/path 兼容
 *
 * 背景：前端 0.9.24 及更早提交 `destination.path`，服务端 normalizeDestination 只读 `root`，
 * 归一化后 root 为空，保存时报「NAS 文件夹必须是绝对路径」。
 * 本用例锁三件事：
 *  R18-B1 root 原样保留；
 *  R18-B2 历史 path 归一化成 root；
 *  R18-B3 校验同时接受 root 与 path，非绝对路径仍拒。
 */
import assert from 'node:assert/strict';
import { normalizeSettings, validateSettingsPatch, viewOf } from '../lib/backup-settings.mjs';

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`FAIL ${name}: ${err && err.message}`);
  }
}

ok('R18-B1 root 原样保留并去空白', () => {
  const s = normalizeSettings({ destination: { kind: 'nas', root: '  /vol1/备份/FnCal  ' } });
  assert.equal(s.destination.kind, 'nas');
  assert.equal(s.destination.root, '/vol1/备份/FnCal');
  assert.equal(s.destination.path, undefined);
});

ok('R18-B2 历史 path 归一化成 root', () => {
  const s = normalizeSettings({ destination: { kind: 'nas', path: '/vol2/old/FnCal' } });
  assert.equal(s.destination.root, '/vol2/old/FnCal');
  assert.equal(s.destination.path, undefined);
});

ok('R18-B2b root 优先于 path', () => {
  const s = normalizeSettings({ destination: { kind: 'nas', root: '/vol1/new', path: '/vol2/old' } });
  assert.equal(s.destination.root, '/vol1/new');
});

ok('R18-B3 校验接受 root', () => {
  assert.doesNotThrow(() => validateSettingsPatch({ destination: { kind: 'nas', root: '/vol1/备份' } }));
});

ok('R18-B3b 校验接受历史 path', () => {
  assert.doesNotThrow(() => validateSettingsPatch({ destination: { kind: 'nas', path: '/vol1/备份' } }));
});

ok('R18-B3c 非绝对路径仍拒', () => {
  assert.throws(
    () => validateSettingsPatch({ destination: { kind: 'nas', root: 'relative/backup' } }),
    /NAS 文件夹必须是绝对路径/,
  );
  assert.throws(
    () => validateSettingsPatch({ destination: { kind: 'nas', path: 'relative/backup' } }),
    /NAS 文件夹必须是绝对路径/,
  );
});

ok('R18-B4 空值仍拒', () => {
  assert.throws(() => validateSettingsPatch({ destination: { kind: 'nas', root: '' } }), /NAS 文件夹必须是绝对路径/);
  assert.throws(() => validateSettingsPatch({ destination: { kind: 'nas' } }), /NAS 文件夹必须是绝对路径/);
});

ok('R18-B5 视图只暴露 root', () => {
  const view = viewOf(normalizeSettings({ destination: { kind: 'nas', path: '/vol1/备份' } }));
  assert.equal(view.destination.root, '/vol1/备份');
  assert.equal(view.destination.path, undefined);
});

console.log(`SUMMARY: pass=${pass} fail=${fail}`);
if (fail) process.exitCode = 1;
