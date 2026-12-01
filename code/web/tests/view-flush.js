/**
 * 0.9.29 R41（用户 2026-11-26）：详情卡改成**先取附件列表再挂载**，
 * 卡片第一次绘制就是最终高度，打开后不再长高。
 *
 * 代价是 `openView()` 之后 DOM 要到下一个微任务（真实环境里是那一次附件请求）
 * 才出现。所有「打开详情卡立刻断言 DOM」的用例都要先 await 一次这个 flush。
 *
 * 取不到列表（测试里没有 fetch）时 `loadViewAttachments` 会立刻按「无附件」
 * 返回，所以一个宏任务足够；250ms 兜底路径只在列表迟迟不返回时才会走到。
 */
export async function flushView() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

export default flushView;
