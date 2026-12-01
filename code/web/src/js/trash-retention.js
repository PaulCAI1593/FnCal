/**
 * 0.9.4（S6 · R1 / E3）：AI 回收站保留期（天）的前端回退值。
 *
 * 口径：
 *   - 服务端返回值优先（`settings.trashRetentionDays` / 回收站接口的 `retentionDays`）；
 *   - 只有后端没给（老版本、字段缺失、非法值）时才回退到这里；
 *   - 前端不再散落裸 `7`，设置页与提案面板共用本常量，避免两处漂移。
 */
export const TRASH_RETENTION_FALLBACK_DAYS = 7;
