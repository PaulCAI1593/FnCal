// 1.0.22（E1）：后端测试临时目录的统一入口。
//
// 为什么改：以前约 100 个测试把临时数据写在 `code/build-tmp/`（项目目录、同步盘），
// 运行后残留目录既污染 `check-release-clean`，也容易被同步盘占用导致删除 EPERM。
// 现在默认根目录取 `os.tmpdir()`（系统临时目录），每个测试用自己的 `<根>/<名字>-<pid>`。
//
// 入口：
//   testTmp(name)  返回本次进程专用的临时目录 `<root>/<name>-<pid>`（不自动创建、不自动删除，
//                  调用方照旧自己 rmSync / mkdirSync；名字里的路径分隔符替换为 `_`）。
//   testTmpFile(name)  返回临时文件 `<root>/<name 主体>-<pid><扩展名>`（日志等单文件用途）。
//   testTmpRoot()  当前根目录；环境变量 `FNCAL_TEST_TMP` 可覆盖（排查时把临时文件留在指定磁盘）。
//
// 仍固定读 `code/build-tmp/annual-080`、`code/build-tmp/_cvwin` 的测试是**依赖已安装的
// 第三方 canvas 资产**，不是临时目录，按 E1 说明保留。
import os from 'node:os';
import path from 'node:path';

export function testTmpRoot() {
  const custom = String(process.env.FNCAL_TEST_TMP || '').trim();
  return custom || os.tmpdir();
}

function safeName(name) {
  return String(name).replace(/[^A-Za-z0-9._-]/g, '_');
}

/** 本次进程专用的临时目录：`<root>/<name>-<pid>`。 */
export function testTmp(name) {
  return path.join(testTmpRoot(), `${safeName(name)}-${process.pid}`);
}

/** 本次进程专用的临时文件：`<root>/<主体>-<pid><扩展名>`。 */
export function testTmpFile(name) {
  const safe = safeName(name);
  const ext = path.extname(safe);
  const base = ext ? safe.slice(0, -ext.length) : safe;
  return path.join(testTmpRoot(), `${base}-${process.pid}${ext}`);
}
