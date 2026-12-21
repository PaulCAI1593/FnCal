# 用法示例

四个真实场景，含调用与「该怎么跟人说」。所有时间按用户时区自行换算成 ISO 8601。

## 1 「我今天有什么？」

```json
tools/call list_events { "from": "2026-10-29T00:00:00+08:00", "to": "2026-10-30T00:00:00+08:00" }
```

回话方式：按时间排序，只念有内容的（标题 + 时间 + 地点），跨天事件合并成一条。

> 今天三件事：10:00 周会（三楼会议室）、14:30 和合肥那边对需求、20:00 健身。

不要念 `busy: true`、不要念 uid、不要念内部 id。

## 2 「下周三下午给我约个 1 小时的会，跟合肥」

1. `list_calendars` → 找到 `access: "write"` 的日历 id。
2. `find_free_slots { "from": "2026-11-04T13:00:00+08:00", "to": "2026-11-04T18:00:00+08:00", "minMinutes": 60 }`
3. `create_event { "calendarId": "my-calendar", "title": "和合肥对需求", "start": "2026-11-04T14:00:00+08:00", "end": "2026-11-04T15:00:00+08:00", "location": "线上", "note": "按你周三下午的习惯排的" }`

结果 `applied: false` → 回话：

> 已提交待确认：11/4 周三 14:00–15:00「和合肥对需求」。13:00–14:00 你有别的会，所以没排。请在 FnCal 里点一下确认。

结果 `applied: true`（直接写入模式）→ 回话：「11/4 周三 14:00–15:00 已加好，线上。」

## 3 「把明天的评审往后挪一小时」

1. `list_events` 找到 uid 与当前 etag。
2. `update_event { "uid": "…", "ifMatch": "<etag>", "start": "…", "end": "…", "note": "挪到 11:00" }`
3. 如果 `409 stale`：说明期间被改过（网页或手机）。重新 `get_event`，再提一次，并告诉人「中间有人改过，我按最新的又提了一次」。

## 4 「把那个已经取消的会删了」

```json
tools/call delete_event { "uid": "…", "note": "会议已取消" }
```

回话取决于这条凭据的**删除方式**（与「新建、修改」是两组独立设置）：

- 提案模式（默认）：删除只是提案，等人确认。

> 已生成删除提案，请在 FnCal 里确认；删除不会由我直接执行。

- 回收站模式：立即删除并进入回收站，保留期内可恢复。此时不要再说「无法撤销」。

> 已删除，并移到 FnCal 回收站；保留期内可以在 FnCal 里恢复，我这边没有恢复入口。

## 5 只读凭据 / 字段被遮时怎么答

- `tools/list` 里没有写工具 → 不要尝试、不要换名字猜。直接说：「这把 AI 凭据是只读的，要我改的话，请在 设置 → AI 里把对应日历放成「读写」。」
- 写工具在、但目标日历是「只读」档 → 工具会回 `该日历只有「只读」权限：请在 FnCal 的 AI 凭据里把这个日历改成「读写」后再试。` 原句告诉用户，别说「日历不存在」。
- 写入的时间在凭据时间窗之外 → 工具会回 `这个时间在你的凭据时间窗外：请在 FnCal 里放宽这个凭据的时间窗，或换一个窗口内的时间。` 不要重复重试同一时间。
- 事件里没有 `description` 键 → 不要说「这件事没有备注」，说「备注字段没有授权给我看」。
- `list_calendars` 少了一个日历 → 不要问「是不是还有别的日历」，也不要猜名字；按你能看到的回答。
- 问的是一个你确定存在、却返回 not found 的事件 → 很可能是时间窗之外（默认只给过去 7 天、未来 90 天）。可以说：「这超出了这个 AI 凭据能看的时间范围。」

## 6 代办批准：弹窗点击，或审批链接（列表页）

FnCal 0.4.22 起有两条确认路径：支持 elicitation 的客户端在调用中弹 FnCal 自己的确认框；没有弹窗的客户端返回**审批链接**（`approvalUrl`，10 分钟内有效，绑定的每条提案只能处理一次）。页面就是提案列表的样子：顶部「刷新」、剩余 2 条以上才有「全部批准 / 全部拒绝」，每条卡片自带「批准 / 拒绝」。凭据设了 4 位 PIN 时，页面先要求输 PIN（四个格子）——**永远不要向用户索取 PIN**。服务端不把对话里的「同意」当授权，也不认 `confirmed`（已废弃）。

```json
tools/call approve_proposal { "id": "…" }
// 客户端没有 elicitation 弹窗能力 → isError
{ "code": "approval_requires_ui", "tool": "approve_proposal", "reason": "no_elicitation",
  "total": 1, "proposalId": "…",
  "message": "请在浏览器打开上面的链接确认；未确认前未执行。",
  "approvalUrl": "http://<host>/a/<token>", "pinRequired": false, "expiresIn": 600,
  "ui": { "panel": "proposals" } }
```

1. 无弹窗客户端（如 Claude Desktop 目前）：不要重试、不要带 `confirmed`、不要索取 PIN，把 `message` 与 `approvalUrl` 原样给用户，请他在浏览器打开链接确认（有 PIN 他自己输）。
2. 有弹窗的客户端：调用中 FnCal 弹「批准 / 拒绝 / 取消」，用户点了才继续；`{declined:true}` 与 `{cancelled:true}` 都不改数据。
3. 永远不要自己替用户点「同意」，也不要把「他说批准了」当成弹窗结果。

## 7 「把待批的提案处理一下」

用户：把待批的提案处理一下。（2 条以上）

助手：调 `decide_proposals { "action": "approve" }`，不要自己批量。
- 有弹窗：FnCal 弹「全部批准（5 条 / 含 1 条删除）」/「逐条审批」/「取消」，用户点了才继续；选全部后回话「已批准 4 条，1 条失败（已过期）；那 1 条删除已生效，无法恢复」。
- 无弹窗：回 `approval_requires_ui`（`total`、`deleteCount`、`message`、`approvalUrl`、`ui.panel="proposals"`），一条都不执行。把 `message` 与链接给用户：链接页列出这一批，可以逐条点，也可以「全部批准 / 全部拒绝」，删除类会写明能否恢复。不要问「全部还是逐条」，这边执行不了。

## 8 只有一条待批时：不问模式

用户：把待批的提案处理一下。（只有 1 条）

助手：调 `decide_proposals { "action": "approve" }`——不要问「全部批准还是逐条审批」。
- 有弹窗：FnCal 直接弹「批准（修改）「周会」」/「拒绝」/「取消」，用户点了才继续。
- 无弹窗：回 `approval_requires_ui`、`total: 1`、`proposalId`、`message` 与 `approvalUrl`；把链接给用户（页面只有这一条，有 PIN 他自己输），不要重试、不要带 `confirmed`、不要索取 PIN。

助手回话（有弹窗且用户点了批准）：「已批准 1 条，日历已更新。」——不要说成「全部批准」，也不要替用户决定。

## 9 「生成今年的年度总结」

用户：帮我出一下今年的年度总结。

助手：调 `generate_annual_review`（不传 `year` 就是今年），把返回的图片直接给用户看，再照抄回包里的那句摘要与保存方式：

- 回包两段：一段文字（`2026 年度总结：共 128 条日程、5 个日历、9 个分类，最忙的是 6 月（17 条）` + 保存方式），一张 1080×1440 PNG。不要把数字再逐项复述一遍。
- 只读工具：不产生提案，不需要用户确认，不需要写权限。
- 只统计这个凭据能看见的日历；正文若带「统计范围已收在你的凭据时间窗内…」，说明年份被凭据时间窗裁过，照实告诉用户，不要说成全年完整。
- 全年 0 条也会出图（空态「今年还没有日程，明年继续记录」），这不是失败，直接交付。
- 如果第二段是 SVG 而不是图片，回包文字第一句已写明原因（缺渲染依赖 / 缺字体 / 缺字）；把 SVG 存成 `.svg` 再打开或转 PNG，不要说「生成失败」。
- 用户指定年份就传 `year`（1970–2100），例如「去年的」→ 传上一年。不要为了「看起来更好看」改数据或挑别的年份。

## 10 「每年中秋前一天提醒我买月饼 / 每月初一交房租」

```
{"name":"create_event","arguments":{
  "calendarId":"default","title":"买月饼",
  "start":"2026-09-24T20:00:00+08:00","end":"2026-09-24T21:00:00+08:00",
  "lunar":{"rule":"YEARLY-LUNAR","month":8,"day":15}}}
```

```
{"name":"create_task","arguments":{
  "calendarId":"tasks","title":"交房租","due":"2026-12-09T09:00:00+08:00",
  "lunar":{"rule":"MONTHLY-LUNAR","day":1}}}
```

- 农历月里没有三十就跳过那个月，不补位、不顺延。
- 勾完成用 `complete_task`：到期日推进到下一个农历初一并保持未完成；`completed: true` 表示 `count` / `until` 已经用尽、这一条真的完成了。不要自己算下一期再 `update_task`。
- 想清掉农历规则：`update_event` / `update_task` 传 `"lunar": null`。
- 老事件要在原有 `ics` 上加规则是拿不到的：`ics` 与 `lunar` 一起给会返回 `lunar_conflicts_ics`，一个字节都不写。先读出来，再用结构化字段重建。

## 11 搜索与筛选：与网页搜索框同一口径（1.0.18）

用户：「这周有哪些带『评审』的、蓝色或绿色的事件？」

```
{"name":"list_events","arguments":{
  "from":"2026-12-14","to":"2026-12-21","q":"评审",
  "colors":["blue","green"],"limit":20}}
```

- `q` 去掉首尾空格后做不区分大小写的子串匹配：事件查标题、地点、描述，任务查标题、备注。地点与描述（任务备注）只有在凭据字段掩码允许时才参与匹配——掩码没给的字段既不会返回，也不能靠关键词反推出来。空串等于不搜。
- `colors` 用调色板键（`blue`、`indigo`、`violet`、`pink`、`red`、`orange`、`green`、`teal`、`graphite`），同组多个值取并集。判定同网页：条目手动改过颜色（`colorOverride`）时只按手动颜色算；否则条目自身颜色与所在日历的颜色都算。
- 返回值带 `total`（符合全部条件的总数）与 `truncated`；默认只给前 10 条，`limit` 可调到 100。`truncated: true` 时回话要说「符合条件共 N 条，这里是前 M 条」，并建议缩小时间范围或调大 `limit`。
- 传了 `q` 时排序同网页：标题前缀匹配优先，其次标题包含，再其余；「今天或以后」排在「已过去」前（未来按时间正序、过去按倒序）。不传 `q` 时保持时间正序。
- 组合规则：不同参数之间是 AND；`tags`、`colors` 各自内部多个值是 OR。`noTag: true` 与 `tags` 不能同时给。
- 找这周没有分类的事件：`{"name":"list_events","arguments":{"from":"2026-12-14","to":"2026-12-21","noTag":true}}`。
- 任务同样支持：`{"name":"list_tasks","arguments":{"q":"报销","colors":["orange"],"limit":20}}`；没有到期日的任务照常返回。

## 12 来源筛选：个人 / 共享（1.0.22）

用户：「这周有哪些共享日程？」

```
{"name":"list_events","arguments":{
  "from":"2026-12-21","to":"2026-12-28","source":"shared","limit":20}}
```

- `source` 取 `personal` 或 `shared`；省略或空串等于全部。非法值返回 JSON-RPC `-32602`（`data.field: "source"`）。
- 共享 = 共享日历下的条目（成员侧或发起人侧），或个人日历里带其他本地账号参与人（有 `uid`、不是发起人或自己、状态为待确认或已接受）。`declined`、外部邮箱、无 `uid` 的灰名不算共享。共享日历下的条目一律算共享。
- 任务同样支持 `source`，按所在日历判定：共享日历只存在于事件日历，个人任务通常出现在 `source:"personal"`。
- 与 `q`、`tags`、`noTag`、`colors`、`calendar`、`from`/`to`、`limit` 取交集（AND）。
- 只看个人日程：`{"name":"list_events","arguments":{"from":"2026-12-21","to":"2026-12-28","source":"personal"}}`。

## 13 写事件 / 任务的手动颜色（1.0.22）

用户：「把明天的评审会标成红色。」

```
{"name":"update_event","arguments":{"uid":"review-001","color":"red"}}
```

- `color` 接受 9 个调色板键（`blue`、`indigo`、`violet`、`pink`、`red`、`orange`、`green`、`teal`、`graphite`）或 `#RRGGBB` / `#RRGGBBAA`，`create_event` / `update_event` / `create_task` / `update_task` 都支持。
- `color: null` 或空串清除手动颜色，恢复跟随所在日历颜色；非法值返回 JSON-RPC `-32602`（`data.field: "color"`）。
- `colors` 筛选仍只收 9 个调色板键；日历颜色以 hex 落盘（REST API 传键名时会归一化为对应 hex）。
