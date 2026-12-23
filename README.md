<p align="center"><img src="docs/logo/fncal-256.png" width="96" height="96" alt="FnCal 图标"></p>

# FnCal

**本地优先的日历，跑在飞牛OS（fnOS）上。自带 CalDAV 服务，也能让 AI 助手安全地读写你的日程；数据只存放在你自己的 NAS。**

![FnCal 主界面：年视图、左侧日历列表与顶部工具栏](docs/screenshots/main.webp)

当前版本：**1.0.27**（1.0.23 已撤回，1.0.25、1.0.26 未发布，请升级到 1.0.27）

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/PaulCAI1593/FnCal)](https://github.com/PaulCAI1593/FnCal/releases)
[![Platform](https://img.shields.io/badge/platform-fnOS%20%C2%B7%20Linux-4D6BFE)](https://www.fnnas.com/)

**项目页面**：<https://paulcai1593.github.io/FnCal/>

**下载**：网页安装包与安卓 APK 在 GitHub 发布页 <https://github.com/PaulCAI1593/FnCal/releases>。AI 技能包单独发版，见 [技能包发布页](https://github.com/PaulCAI1593/FnCal/releases/tag/mcp-skill-v1.0.22)。

*国内访问慢时可用 [Gitee 镜像](https://gitee.com/Paul1593/FnCal/releases)，内容与 GitHub 相同。*

---

## 两条 AI 能力

接上 MCP 之后，AI 能做的就两件事：读日程、改日程。

- **读懂日程、提炼习惯、推荐行程**：读你授权范围内的日历，找出空档与规律（例如工作日上午开会、周三晚跑步），给出可采纳的建议。只读凭据连写工具都看不到。
- **改日程走审批**：AI 提出改期，写明与哪条日程冲突；你在提案里点「批准」才写入，拒绝就丢弃。删除类提案会红字写明「批准后无法恢复」，回收站保留期内可从「最近删除」还原。

这两条都在下面的四步里落定：边界怎么划、改动怎么批、谁点最后一下。

---

## AI 助手：提案与审批，决定权在你

AI 客户端（Claude、ChatGPT、Cursor 等支持自定义 MCP 的客户端）可以接入 FnCal。默认情况下它**只能看、不能改**；能改的写入也默认走提案，要你点头才落库。

**第一步：定边界。** 一个 AI 客户端一个凭据，单独签发、单独吊销、单独限流。每个日历可设「不可见 / 只读 / 读写」，默认全部不可见——对 AI 来说，不可见的日历等于不存在。可读时间窗默认过去 7 天 / 未来 90 天；地点、描述、参与者可按字段开关。

**第二步：AI 只提案。** 新建与修改默认「提案」，删除默认「提案」（也可选回收站，删除立即生效但可还原）。提案模式下 AI 返回 `applied: false`，你的日历没有变化。

**第三步：链接交给你。** 不能弹确认框的客户端，会拿到一条一次性审批链接（`…/a/<token>`，10 分钟有效，每条只能决定一次）。页面就是提案队列，可设 4 位 PIN：**PIN 不要告诉 AI 助手**。

**第四步：你点才算数。** 支持弹窗的客户端，批准只认 FnCal 自己弹的确认框；没有弹窗的一律返回 `approval_requires_ui`，一条都不执行。AI 转述的「用户已同意」不算数。0.5.8 起你点完批准或拒绝，服务端会向该凭据推送一条结果通知，AI 不必再回读。

**待确认提案看顶栏铃铛。** AI 接入关闭时铃铛隐藏；开启后一直显示——没有待确认是描边图标，有待确认变主题色实心，悬停与读屏标签报条数。设置里不再有红点。

*AI 接入设置：日历授权三档与写入模式*

![AI 接入设置：日历授权与写入模式](docs/screenshots/ai-credentials.webp)

*在 AI 客户端里添加自定义 MCP：名称、连接地址、Bearer 令牌*

![添加自定义 MCP：名称、连接地址、Bearer 令牌](docs/screenshots/mcp-client.webp)

---

---

## 六条特色

### 1. 数据主权在自己手里

账号、日历、事件、任务全部落在 NAS 本机（默认 `/vol1/@appdata/FnCal/`）。运行期不请求任何第三方服务：没有遥测、没有统计脚本、构建产物不含 CDN 依赖。备份就是备份那个目录，换机器把目录带过去再装即可。不注册外部账号，装好即用。

### 2. 标准 CalDAV 多端同步

内置 CalDAV 服务器，按 RFC 4791 实现，事件（VEVENT）与任务（VTODO）都支持。Windows「邮件和日历」、macOS、iOS、安卓上的标准日历客户端填上地址就能读写同一批数据；网页端是 PWA，加到桌面像本地应用。每个日历在客户端里是独立集合，颜色与只读标记会被识别。导出是标准 `.ics`，时区与重复规则不丢。

### 3. 多日历多视图

可建多个日历，各自有名称、颜色、描述与显示开关，也能只显示某一个。事件颜色默认继承所属日历，单条事件可另行覆盖。日历可删（非空会提示将删除多少条，并给 10 秒撤销）；「我的日历」「任务」两个内置日历不可删、可改名。

同一批数据有六个视图：年 / 月 / 周 / 四日 / 日 / 日程。左侧迷你月历点年月可快速跳转；年视图用色块呈现一整年的安排；日程视图在标题下显示地点，长地点单行省略；每周开始日可在设置里切换，月视图与年度总结一起跟着换。手机上六个视图保留桌面元素，只按宽度缩放排布。

### 4. 标签系统

给日程和任务挂一个 emoji 标签：标签在设置里分组管理，可新建、改名、拖动排序，分组可折叠；一个日程或任务只挂一个标签。月视图、周 / 四日 / 日、日程列表与搜索结果都显示「emoji + 名称」，窄到放不下名称时只留 emoji。筛选面板可按标签多选、也能只看「无标签」，与日历、颜色、时间条件叠加。导出时标签写进 `CATEGORIES`，标准客户端也能看到。

### 5. 桌面卡片

安卓外壳直连你自己的 NAS，填地址就能用，不经过任何中转。桌面卡片从 0.4.1 起有九款：小月历、今日日程、大月历、四日、日程列表、当月热度、当月分类、一周节奏、时段分析；支持 2×2 / 4×2 / 4×4，颜色跟设置里的主题色走，跟随登录态自动刷新。大月历的日期下面放徽章，全天与多日日程用日历色实底，定时日程用半透明底加细边；统计四款与年度总结共用同一套口径，一周开始日读设置。

**安卓下载**：0.4.3 已发布，在 [Release 页](https://github.com/PaulCAI1593/FnCal/releases)的「全部版本」里下载；同一签名可直接覆盖 0.3.8。0.4.2 已撤下。

*国内访问慢时可用 [Gitee 发行版](https://gitee.com/Paul1593/FnCal/releases) 下载同一个包。*

### 6. 年度总结

点一下生成一张 **1080 × 1440** 的卡片：日热度、日历占比、分类分布、一周节奏、时段分布、全年时长，底部带二维码。年份取当前视图所在那一年；主题色、一周开始日、日历显示开关都跟着设置走。图在本地渲染，桌面上直接下载，安卓走落盘保存，不上传任何服务器。

![FnCal 年度总结卡片：日热度、日历占比、分类分布、一周节奏、时段分布、全年时长](docs/screenshots/annual-summary.webp)

AI 客户端也能要一张：说「给我 2026 年度总结」或「只要工作日历的 2026 年度总结」即可。不能显示图片的 AI 客户端会额外收到一个 **30 分钟有效的图片链接**，打开后可保存原图 PNG；能显示图片的客户端仍直接收到图片。分类统计只算有标签的日程，没打标签的不进分类图；日历占比按全部日程算。

**还有这些**

- 事件与任务分开：待办用独立的「任务」日历，同样以 VTODO 暴露给 CalDAV 客户端。
- 中国法定节日与二十四节气可开关：同一天只显示一个，节日优先，不标调休、不联网，节气按北京时间离线推算。
- 重复与提醒：支持 RRULE 重复、全天事件与多时区；提醒可设默认值与全天默认值。
- 导入导出：`.ics` 可导入为新日历或并入现有日历，也可按日历导出，保留时区、重复规则与提醒。
- 搜索可按关键词、时间范围与「来源」（全部 / 个人 / 共享）筛选；MCP 另有 `q`、`colors`、`noTag` 参数；重复事件可选「整个系列」或「此事件及以后」。
- 设置项：时区、每周开始日、是否显示周数、事件默认提醒与默认全天提醒、公共假日与节气开关、主题色。
- 头像菜单里有「检查更新」：先查 Gitee 镜像，再查 GitHub；发现新版本可直达下载。
- 多端一致：网页、安卓外壳、标准 CalDAV 客户端读写同一批数据。

---

---

## 共享与协作

- **共享日历**：可把日历共享给同一台设备上的其他本地账号，权限分「读写 / 只读」两档。对方在铃铛里接受或拒绝邀请，也可以主动退出；邀请与移除成员由发起人管理。
- **成员能做什么**：读写成员可编辑已有日程，不能新建或删除；只读成员只能查看。日历属性、成员与共享设置由发起人管理；显示与颜色是各用户自己的本地视图偏好。
- **共享日程**：共享日历可以整本交接发起人，共享日程可交接发起人；共享日历下的单条日程不单独交接。交接需对方同意，生效后原发起人降为读写成员。
- **退回个人日历**：成员全部离开、只剩发起人时，该共享日历退回个人日历分组。
- **订阅日历不可共享**；任务不单独共享。
- **AI 也能处理共享**：AI 可查看待处理的共享邀请与交接请求并处理（默认提案）；主动邀请或移除成员需要打开「主动共享」开关，并走一次性审批。
- **一眼认出共享**：共享标记用菱形色点，自己的日历用圆点；共享日历与共享日程带浅色斜线纹理。

---

## 安装

**系统要求**：飞牛OS（fnOS）≥ 1.2.0401，x86 / arm，依赖 `nodejs_v22`。

1. 下载 `FnCal-1.0.27.fpk`：<https://github.com/PaulCAI1593/FnCal/releases>（国内慢可用 [Gitee 镜像](https://gitee.com/Paul1593/FnCal/releases)）；
2. 先核对哈希（见下），再在 fnOS 应用中心安装；
3. 安装向导里填一个未被占用的空闲端口（建议 1024 以上，避开系统保留端口；不要填 5232，那是 Radicale 的默认端口），并设定管理员用户名与密码；
4. 装完后点桌面图标，会在浏览器新标签打开 `http://<NAS-IP>:<端口>/`，用刚设的账号登录。

**核对哈希**

```bash
sha256sum FnCal-1.0.27.fpk
# Windows: Get-FileHash .\FnCal-1.0.27.fpk -Algorithm SHA256
```

期望值也写在发布页附带的 `SHA256SUMS.txt` 里（83 B，一行：本版安装包）。

```bash
sha256sum -c SHA256SUMS.txt
# Windows: 逐行比对，或 Get-FileHash .\FnCal-1.0.27.fpk -Algorithm SHA256
```

1.0.27 安装包（22,537,908 B）：

```
6D2C3EF2282308C9C91208B6626FA1FAB3B3E06479C013A5AB414C32EEF7CD43
```

AI 技能包（48,107 B）：

```
CEDD2E653FEDD1DBC074387499C6EB74DEF4E09AAA4CC12CF4EA9B472AE092BC
```

**升级**

- **0.8.0 及以后的版本**：在应用中心覆盖安装即可，数据保留。
- **早于 0.8.0 的版本不能直接覆盖升级**：0.8.0 起应用账号体系有变更。做法是先在应用中心**卸载，卸载时选「保留资料」**，再重新安装 1.0.27，安装向导里**填入与原来完全相同的管理员账号、密码与端口**，数据与设置都会接着用，等于无损更新。卸载时若没有选「保留资料」，数据目录会被一起删掉。

账号数据里若已存在 TOTP 种子，升级后会自动转成密文（AES-256-GCM）。

**回滚注意**：0.2.36 及更早版本读不懂加密后的 TOTP 字段；从 0.2.37+ 回滚前需先重置相关账号的两步验证；0.4.0 起这一步可以在「安全设置 → 我的安全」里做。

---

## 数据与备份

数据全部落在 NAS 本机的应用数据目录（默认 `/vol1/@appdata/FnCal/`，随安装的存储卷不同而变化）：

- `accounts.json`：账号与安全设置；
- `secret.key`：本机会话与加密密钥，别删（删了所有会话失效，加密字段也无法解密）；
- `ai-settings.json`：AI 接入的实例级设置；
- `calendars/`：各账号的日历与事件文件；AI 凭据、提案与回收站放在各账号目录的 `.data/` 下（`ai-credentials.json`、`ai-proposals.json`、`ai-trash.json`），令牌只存哈希，明文不落盘；
- `logs/`：审计日志与访问日志。

备份用 fnOS 应用中心的备份功能，或直接备份该目录。

---

## CalDAV 客户端配置

| 项 | 值 |
|---|---|
| 服务器地址 | `http://<NAS-IP>:<端口>/`（套了 HTTPS 反代就用反代地址） |
| 用户名 | 登录 FnCal 的用户名 |
| 密码 | 登录密码；也可在「安全设置 → 我的安全」创建 CalDAV 专用密码（可单独吊销，推荐） |

配置后，各日历会作为独立集合出现在客户端里。客户端写入的 `VALARM`（提醒）会原样保存，但 FnCal 自身不触发提醒——提醒由客户端负责。DAVx5、Thunderbird、eM Client 等按 RFC 4791 实现的客户端可用；实际兼容性以你的客户端实测为准，iOS / macOS 系统日历未做真机验收。

### 第三方客户端与生态

以下项目由社区独立开发与维护，不在 FnCal 仓库内，也不随安装包分发。它们通过 FnCal 的 CalDAV 接口接入：

| 项目 | 平台 / 类型 | 说明 |
|---|---|---|
| **[FnCal Desktop](https://github.com/dionverse/fncal-desktop)** | Windows 桌面客户端（MIT） | 社区开发的桌面客户端，提供月历与任务小组件，通过 CalDAV 同步 FnCal 的日程与任务。客户端 0.7.3 新建的日程与任务 UID 带 `@fncal-desktop` 后缀，需搭配 FnCal 1.0.25 及以上版本（建议 1.0.27）。 |
| **各类按 RFC 4791 实现的 CalDAV 客户端** | 通用 CalDAV 客户端 | FnCal 1.0.25 起日程与任务 UID、CalDAV 资源名支持 `@`（客户端常把 UID 写成 UUID 后接 `@` 与客户端域名），修复了这类客户端无法新建日程的问题（见 [Issue #11](https://github.com/PaulCAI1593/FnCal/issues/11)）。 |

欢迎在 [Issues](https://github.com/PaulCAI1593/FnCal/issues) 分享其他客户端或反馈兼容问题；第三方客户端自身的问题请先反馈给对应作者。生态项目见 [Issue #12](https://github.com/PaulCAI1593/FnCal/issues/12)。

---

## AI 助手配置（MCP）

**这套能力默认是关的，只有管理员能打开。**

1. 打开 设置 → **AI** 页签 → 打开「服务」开关（改完点底部的「应用」）；
2. 「凭据」里点「新建凭据」：填名称、勾选每个日历的权限（默认全「不可见」）、按需设时间窗与字段开关，再按两组选「操作方式」——新建、修改（提案 / 直接通过，默认提案）与删除（提案 / 回收站，默认提案）；标签另有「新建与编辑」「删除」两组，同样选提案或直接通过，默认提案；
3. 保存后**令牌只显示一次**，立刻复制走（丢了只能删除后重建）；
4. 把「MCP 连接地址」或旁边的「MCP 配置片段」交给 AI 客户端，按客户端要求填：
   - 客户端有单独的 **Bearer Token / 访问令牌** 输入框：只填令牌本体（`fncal_ai_` 开头那串），**不要带 `Bearer` 前缀**，地址填到 URL 字段；
   - 客户端只让你写原始 HTTP 头：写成 `Authorization: Bearer <令牌>`（`Bearer` 与空格都要有）。

| 项 | 值 |
|---|---|
| 连接地址 | `http(s)://<你的地址>/mcp`（直连用 http，套 HTTPS 反代用 https；地址在 AI 页的「服务」块里，可复制） |
| 认证 | `Authorization: Bearer fncal_ai_…` |
| 协议 | MCP Streamable HTTP。普通请求回 JSON；需要弹窗确认时走 SSE 下行流，`initialize` 后返回 `Mcp-Session-Id`（会话 30 分钟过期、上限 500）。不带会话头的客户端照常可用；批准时返回审批链接（`approval_requires_ui` + `approvalUrl`，10 分钟、每条一次） |
| 工具 | 读：`list_calendars` / `list_events` / `get_event` / `find_free_slots` / `list_pending`；写：`create_event` / `update_event` / `delete_event`（**只读凭据连写工具都看不到**）；搜索：`list_events` 与 `list_tasks` 支持 `q`、`colors`、`noTag`、`source`（全部 / 个人 / 共享）；标签：`create_tag` / `update_tag` / `delete_tag`（受「新建与编辑」「删除」两组控制）；提案：`list_proposals` / `decide_proposals` / `approve_proposal` / `reject_proposal`（后四个只在凭据开启「对话内代办批准」后可用）；共享：`handle_share_requests`（处理收到的共享邀请与交接，提案或直接），`invite_calendar_share` / `remove_calendar_member`（打开「主动共享」后经一次性审批页执行） |

附一份 **MCP 技能包**，独立发版，当前 1.0.22：`FnCal-MCP-Skill-1.0.22.zip`（48,107 B / `CEDD2E653FEDD1DBC074387499C6EB74DEF4E09AAA4CC12CF4EA9B472AE092BC`），从 [技能包 Release](https://github.com/PaulCAI1593/FnCal/releases/tag/mcp-skill-v1.0.22) 下载，交给 AI 客户端当使用说明。技能包与 FnCal 分开升级：源文件在仓库 `skills/fncal-mcp/`，你说「升级技能包」时 AI 会从 Gitee 镜像与 GitHub 两个地址依次拉最新版并比对版本号，拉不到就用本地版本、不阻塞对话。细节与排错见技能包里的 `reference/setup.md`。

---

## 与 AI 协作的细节

**凭据与授权**

- 一个 AI 客户端一个凭据：单独签发、单独吊销、单独限流；令牌形如 `fncal_ai_…`，只显示一次。
- 每个日历三档：不可见 / 只读 / 读写。默认新建的凭据对所有日历都是「不可见」。
- 「不可见」等于不存在：日历列表里没有它，搜索、空闲检测、冲突检测、单条查询与按 id 访问一律按不存在处理（返回 404，不泄露它存在）。
- 读受时间窗限制：默认过去 7 天 / 未来 90 天，两侧可单独设「不限制」；窗外的事件同样表现为不存在。
- 字段级开关：标题与时间必给；地点、描述、参与者可选（默认只给地点）。

**写操作与回收站**

- 新建、修改：两档，按凭据选——「提案」或「直接通过」，默认提案。提案 24 小时有效，接受时做版本冲突检测。
- 删除：两档，按凭据选——「提案」或「回收站」。回收站档下 AI 删除立即生效，日程进入回收站，保留期内可在提案面板「最近删除」还原；保留期默认 7 天，可选 3 / 7 / 14 / 30 天。两种档位切换都要二次确认。

**对话内代办批准（可选，默认关）**

- 打开后 AI 可以在对话里处理提案，但批准只认 FnCal 自己弹的确认框；没有弹窗能力的客户端一律返回 `approval_requires_ui`、一条都不执行，也不接受 AI 转述的「用户已同意」。
- 这类客户端会拿到审批链接：`…/a/<token>`，10 分钟内有效、每条提案只能处理一次。页面就是提案列表的样子——顶部「刷新」、剩余 2 条以上有「全部批准 / 全部拒绝」，每条卡片自带「批准 / 拒绝」，不暴露 API。
- PIN 只在凭据开启「对话内代办批准」且新建修改或删除至少一项为提案时可设 4 位数字：页面先输 PIN，没设 PIN 打开链接即可批（**PIN 不要告诉 AI 助手**）。
- 有弹窗时：1 条待确认不问模式，直接弹单条确认；2 条以上由 FnCal 弹「全部批准 / 逐条审批」，以你点的为准；AI 不得替你做选择。「全部批准」一次最多 100 条，逐条执行，部分失败不中断，最后给成功 / 失败汇总。
- 0.5.8 起你点完「批准」或「拒绝」，服务端向该凭据已打开的 MCP 连接推送通知（`notifications/fncal/approval-decision`）；AI 也可以调用 `wait_for_approval` 短暂等你点完；下次读取回包里带一次 `receipts`（同一条只给一次，保留 24 小时，不含令牌、PIN、链接）。

**审计与限流**

- 按凭据限流（默认 60 次/分钟，可按凭据调整）；审计只记工具名与时间，不记令牌与事件正文。

---

## 安全

- 本地账号密码登录，密码用 bcrypt（cost 12）哈希，升级时自动重哈希；
- 登录失败限流与账号锁定、CSRF 双提交校验、会话失效、安全审计日志；
- 安全响应头（nosniff / Referrer-Policy / Permissions-Policy）；
- 默认按 TCP 对端地址判定来源，不采信客户端自称的转发头。

> 两步验证（TOTP）、CalDAV 专用密码、反向代理与真实来源、登录活动概览、证书与审计这些高级安全能力，
> 现在都有界面入口：点右上角头像 → **我的安全**（所有用户）；管理员另有 **安全设置**，分四个页签：
> 我的安全 / 登录访问 / 加密证书 / 审计。
>
> 加密证书页有一项「通过反向代理提供 HTTPS」。它只在**当前请求确实经可信反向代理以 HTTPS 到达**时才允许开启，
> 避免把你自己关在门外；开启后浏览器用 HTTP 访问会被 301 到 443，证书由反向代理负责。

> FnCal 不做来源 IP 白名单。谁能访问到这个端口，谁就能看到登录页；暴露面取决于你的网络、端口映射与防火墙。**对公网开放时请务必套 HTTPS 反向代理。**

---

## 从源码构建

源码结构与构建步骤见 [`BUILD.md`](./BUILD.md)。需要 Node.js 22。前端 Vite 构建，后端是零第三方运行期依赖的 Node 服务（仅内置模块 + 应用内 vendored 的 `ical` / `bcryptjs`）。测试用 Vitest；发布前跑前端全量与五项静态审计（i18n / 生命周期 / 零云 / 图标 / 文案长度）。

---

## 用 Docker 部署

仓库根目录提供 `Dockerfile`、`docker-compose.yml`、`entrypoint.sh`、`.dockerignore`，完整说明见 [`DOCKER.md`](./DOCKER.md)：

```bash
docker compose up -d --build      # 然后在 http://<NAS-IP>:5581/ 登录
```

也可以直接拉取 GitHub Actions 构建推送的预构建镜像（支持 linux/amd64 与 linux/arm64）：

```bash
docker pull ghcr.io/paulcai1593/fncal:1.0.27
docker compose -f docker-compose.ghcr.yml pull && docker compose -f docker-compose.ghcr.yml up -d
```

镜像地址为 `ghcr.io/paulcai1593/fncal:1.0.27`（另有 `latest` 标签）。完整说明见 [`DOCKER.md`](./DOCKER.md)。

数据放在 `/data` 卷（`accounts.json`、`secret.key`、`calendars/`、`logs/`）。首启可用 `CALDAV_ADMIN_PASSWORD` 直接设定管理员密码；留空则生成随机密码并写入容器内 `/data/admin-initial-password.txt`（0600，首次登录后请立即修改）。容器以 root 进入，入口脚本按 `PUID`/`PGID` 修正 `/data` 属主后降权运行。HTTPS 端口默认 `5243`。

---

## 版本记录

每个版本的完整改动见 [`CHANGELOG.md`](./CHANGELOG.md)。以下按大版本简写，未发布测试版的内容已并入相邻正式版本。

<details>
<summary><strong>1.0.x</strong> — 共享协作与外部 CalDAV 接入</summary>

- **共享日历与日程（1.0.0–1.0.24）**：同设备本地账号共享（读写 / 只读）、邀请接受与退出、整本日历与日程交接发起人、菱形标记与浅色斜线纹理、参与者胶囊与 AI 共享审批。
- **农历与 MCP**：农历重复修复与循环任务历史（1.0.16）；MCP 搜索筛选（1.0.18）与搜索「来源」筛选（1.0.22）。
- **第三方客户端兼容（1.0.25，随 1.0.26 发布）**：日程与任务 UID、CalDAV 资源名支持 `@`，修复无法新建日程的问题。
- **外部 CalDAV 接入修复（1.0.26）**：只读共享成员经影子集合删除、隐藏日历经 REPORT / multiget / sync-collection 与 home 列表泄露、影子共享日历 home `calendar-query` 返回 400。
- **共享日历增量同步（1.0.27）**：成员在非影子集合路径执行 `sync-collection`、读取 `ctag` / `sync-token` 不再 403。

</details>

<details>
<summary><strong>0.9.x</strong> — 附件、备份与设置收口</summary>

- 日程附件与 NAS 附件库、按用户备份与恢复、备份可翻页（0.9.0–0.9.34）。
- 设置页统一排版与暂存、控件与文案统一（0.9.6–0.9.33）；手动颜色刷新后保留、导出日期框自绘与日历色点（0.9.38）。
- 应用包改用开发者证书签名（0.9.39）。

</details>

<details>
<summary><strong>0.8.x</strong> — 年度总结、农历与同步增强</summary>

- 年度总结卡片与 MCP 年度总结工具、桌面卡片摘要接口（0.8.30–0.8.34）。
- 农历开关与农历 / 待办重复、MCP 农历与待办工具（0.8.35–0.8.41）。
- 全站下拉浮层、在线 ICS 订阅、任务合并同步、权限表「类型」胶囊；月视图弹层与手机日程视图修正（0.8.42–0.8.55）。

</details>

<details>
<summary><strong>0.7.x</strong> — 标签系统与排版修正</summary>

- 标签系统（分组、排序、按标签筛选、导出写进 `CATEGORIES`）与 AI 标签权限 / 提案（0.7.10–0.7.13）。
- 月格名称按宽度显示、全天 emoji、折叠按实测高度、周 / 日视图跨天裁切、时间两列选择与历史候选（0.7.10）。
- 新应用图标与文档站点换新，运行账号改为 `fncal`。

</details>

<details>
<summary><strong>0.6.x</strong> — 设置收拢、手机与节气</summary>

- 设置页签收拢与诊断包迁移、登录设备管理、权限独立提示、桌面卡片接口、安装包与首屏变小、更新源收成 GitHub 与 Gitee。
- 手机日号行与节日 / 节气、跨天条几何修正、日程列表节日与节气色。

</details>

<details>
<summary><strong>0.5.x</strong> — 手机形态与 AI 审批链路</summary>

- 手机导航与屏幕适配、月视图长按与触屏交互、键盘弹出不抬日历（0.5.0–0.5.14）。
- 项目介绍页与 AI 协作说明、审批回执与提案显示统一（0.5.0–0.5.2）。

</details>

<details>
<summary><strong>0.4.x</strong> — 安全、AI 审批与 Docker</summary>

- 安全能力上界面、重复事件换日历、反代自锁防护（0.4.0）；Docker 部署随仓库正式发布（0.4.1）；修复日历色点与 Node.js 运行时定位（0.4.4）。
- AI 提案逐条 / 批量审批与一次性审批链接（凭据可设 PIN），无弹窗客户端改用审批页（0.4.13–0.4.27）。

</details>

<details>
<summary><strong>0.3.x</strong> — AI 助手接入</summary>

- AI 助手接入（MCP）首次公开（0.3.4）。

</details>

<details>
<summary><strong>0.2.x</strong> — 首次公开发布</summary>

- 首次公开发布（0.2.38）：多日历、任务、设置、中国节日与 CalDAV 服务；随后修复搜索筛选日期弹层与月视图七列列宽，CalDAV 未认证 OPTIONS 返回能力头（0.2.40–0.2.42）。

</details>

---

## 致谢

**特别感谢 [HeyPuter/everything](https://github.com/HeyPuter/everything/tree/main/src/calendar) 项目。**

FnCal 的前端界面与日历逻辑起点就是它的 `src/calendar`：六个视图的信息架构、日历网格与日程渲染、
事件与重复规则的交互骨架，都来自这个项目。感谢 HeyPuter / Puter Technologies 团队把这套代码以
MIT 许可证开放出来——没有它，这个项目不会存在。FnCal 在此基础上删掉了全部云耦合、重写了认证与
数据层、加了中文与多日历 / 任务 / 中国节日，最终把它做成一个「装在自己 NAS 上、数据完全属于自己」
的形态。

同时感谢这些开源项目：

- **[bcryptjs](https://github.com/dcodeIO/bcrypt.js)** — 纯 JS 的 bcrypt 实现，让应用不必编译原生模块；
- **[Vite](https://vite.dev/)** / **[Vitest](https://vitest.dev/)** / **[jsdom](https://github.com/jsdom/jsdom)** — 前端构建与测试；
- **[Node.js](https://nodejs.org/)** — 后端运行时。

同样感谢社区的第三方客户端与反馈：[FnCal Desktop](https://github.com/dionverse/fncal-desktop) 作者 dionverse，以及各位通过 Issues（[#11](https://github.com/PaulCAI1593/FnCal/issues/11)、[#12](https://github.com/PaulCAI1593/FnCal/issues/12)）反馈兼容问题的开发者；你们的实际接入与测试帮助 FnCal 改进 CalDAV 兼容性。

完整第三方代码清单、版本与来源见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。

本项目在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的多 Bot 团队协作下开发与发布：

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

---

## 许可

MIT License，Copyright (c) 2026 **PaulCAI1593** <https://github.com/PaulCAI1593/>。

前端源自 [HeyPuter/everything](https://github.com/HeyPuter/everything) 的 `src/calendar`（MIT，版权归 Puter Technologies Inc.），已剥离全部云依赖并重写认证与数据层。完整第三方声明见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。

---

## 链接

- 仓库（GitHub）：<https://github.com/PaulCAI1593/FnCal>
- 仓库（Gitee 镜像，国内更快）：<https://gitee.com/Paul1593/FnCal>
- 问题反馈：<https://github.com/PaulCAI1593/FnCal/issues>
