/**
 * 循环任务完成留痕的服务端迁移（与 code/web/src/js/store.js 同口径）。
 *
 * 完成一个仍活跃的重复实例：
 *   1. 原实例 id / UID 继续作为下一期活跃任务（推进 DUE，记录 lastCompleted）；
 *   2. 新 UID 保存一条已完成的历史实例（原 DUE、无活动 RRULE/RDATE）。
 * 最终一期（next === null）原地完成，不新建历史实例。
 *
 * 归档实例的 completedAt / updatedAt 与后继的 lastCompleted / updatedAt 用同一个
 * 时间戳；ICS 的 COMPLETED / LAST-MODIFIED / X-FNCAL-LAST-COMPLETED 都只到秒，
 * 三者在 DAV 往返时同步截断，因此仍可判断后继是否是「未编辑的自动后继」。
 */
import { randomUUID } from 'node:crypto';
import { dateDigitsInZone, taskFromIcs, taskToIcs, uidDomain } from './ical.mjs';

export function completionStamp(ms = Date.now()) {
  const value = Number(ms);
  return Math.round(Number.isFinite(value) ? value : Date.now());
}

/** 归档历史实例（新 id / UID）；规则存入 archived*，不作为活动重复展开。 */
export function archivedOccurrenceRecord(existing, stamp, next, makeId = () => randomUUID()) {
  const id = makeId();
  const archived = {
    ...existing,
    id,
    uid: `${id}@${uidDomain()}`,
    done: true,
    status: 'COMPLETED',
    percentComplete: 100,
    completedAt: stamp,
    updatedAt: stamp,
    archivedOccurrence: true,
    nextOccurrenceId: existing.id || existing.uid,
    nextOccurrenceAt: next,
    archivedRecurrence: existing.recurrence || null,
    archivedLunarRule: existing.lunarRule || null,
    archivedLunarInterval: existing.lunarInterval,
    archivedLunarUntil: existing.lunarUntil,
  };
  delete archived.recurrence;
  delete archived.lunarRule;
  delete archived.lunarInterval;
  delete archived.lunarUntil;
  // 上一期完成时间不属于这条历史实例；去掉避免被写成 X-FNCAL-LAST-COMPLETED。
  delete archived.lastCompleted;
  return archived;
}

/** 原 UID 的下一期活跃实例（由 DAV 标准完成请求重建时使用）。 */
export function nextOccurrenceRecord(existing, stamp, next) {
  const active = {
    ...existing,
    done: false,
    status: 'NEEDS-ACTION',
    due: next,
    repeatAnchor: Number.isFinite(existing.repeatAnchor) ? existing.repeatAnchor : existing.due,
    lastCompleted: stamp,
    updatedAt: stamp,
  };
  delete active.completedAt;
  delete active.percentComplete;
  delete active.archivedOccurrence;
  delete active.nextOccurrenceId;
  delete active.nextOccurrenceAt;
  delete active.archivedRecurrence;
  delete active.archivedLunarRule;
  delete active.archivedLunarInterval;
  delete active.archivedLunarUntil;
  if (active.allDay) active.dueDate = dateDigitsInZone(next, active.timezone || '+08:00');
  return active;
}

/** 取消归档完成：还原活动规则与待办状态，返回新的对象（原 id / UID 不变）。 */
export function restoredOccurrenceRecord(existing, stamp) {
  const restored = {
    ...existing,
    done: false,
    status: 'NEEDS-ACTION',
    updatedAt: stamp,
    recurrence: existing.archivedRecurrence || null,
    lunarRule: existing.archivedLunarRule || null,
    lunarInterval: existing.archivedLunarInterval,
    lunarUntil: existing.archivedLunarUntil,
  };
  delete restored.archivedOccurrence;
  delete restored.nextOccurrenceId;
  delete restored.nextOccurrenceAt;
  delete restored.archivedRecurrence;
  delete restored.archivedLunarRule;
  delete restored.archivedLunarInterval;
  delete restored.archivedLunarUntil;
  delete restored.completedAt;
  delete restored.percentComplete;
  delete restored.lastCompleted;
  return restored;
}

/** 自动后继是否未被编辑：完成戳、更新时间都与归档实例相同，且仍活跃未完成。 */
export function isUntouchedSuccessor(archived, successor) {
  return Boolean(
    successor && successor.id !== archived.id && !successor.done && !successor.archivedOccurrence
    && successor.lastCompleted === archived.completedAt
    && successor.updatedAt === archived.completedAt,
  );
}

/** 归档记录 → 独立 VTODO 资源（同 UID 为归档记录自身）。 */
export function archivedOccurrenceIcs(existing, stamp, next, makeId) {
  return taskToIcs(archivedOccurrenceRecord(existing, stamp, next, makeId));
}

/** 兼容旧版桌面组件：它在完成重复任务时原地推进 DUE 并写入新的 LAST-COMPLETED。 */
export function isLegacyAdvance(existing, incoming, expectedNext) {
  if (!existing || !incoming || existing.done || incoming.done || existing.archivedOccurrence) return false;
  const before = Number.isFinite(existing.lastCompleted) ? existing.lastCompleted : 0;
  const after = Number.isFinite(incoming.lastCompleted) ? incoming.lastCompleted : 0;
  if (!(after > before)) return false;
  return expectedNext != null && incoming.due === expectedNext;
}

export function parseTaskResource(ics) {
  try {
    return taskFromIcs(ics);
  } catch {
    return null;
  }
}
