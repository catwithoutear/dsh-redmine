# dsh-redmine 插件架构与核心接口设计规范（v1.1 实机探针校准版）

* **适用宿主与运行时**：`@deepseek-ai/dsh` `0.3.0-rc.1` / `0.3.0-rc.2`（Node `>=22.12.0`，兼容本地开发机 Node `22.22.3` 与宿主 Node `24.22+` / `26.13+`；`@deepseek-ai/cordis@4.2.0`，`@deepseek-ai/schemastery@3.20.0`）
* **目标实例**：`https://redmine.scutech.com/redmine/`（项目 `DBackup`，`id=13`，`identifier="dbackup2"`）
* **评审与校准状态**：已完成 EGM 第 1–3 阶段两轮零上下文（Goldfish）交叉复审（`Decision: Proceed`，0 阻塞项），并基于 `2026-12-21` Phase 0 实机只读探针（`probe-scutech-instance.mjs`）遥测结果完成全量契约校准

## 1. 概述与问题定义 (Overview & Problem Statement)

在 `DBackup`（`dbackup2`）日常研发中，单据分诊、上下游任务查看、状态流转、提测子单创建与工时填报分散在浏览器端 Redmine 与多个独立脚本之间，存在四类工程摩擦：

1. **上下文割裂**：在 DSH 编码会话中排查代码时，无法同屏查看当前任务及其父任务的接口约定、设计文档、`cf_56` 开发分支与阻塞依赖，也无法从工作台带任务上下文一键进入会话。
2. **服务端隐性契约易踩坑**：公司实例（`https://redmine.scutech.com/redmine/`）实机状态名为英文（`New` / `In Progress` / `Feedback` / `On Hold` / `Resolved` / `Closed`），多人指派存储在自定义字段 `cf_106`（`指派给(多人)`）而非顶层 `assigned_to`，列表批量查询忽略 `include=children`，在解决/重开单据与创建 `Test` 单时强制校验自定义字段（HTTP `422`），对无工作流权限的目标状态可能返回 `204` 静默忽略，且二进制流附件上传（`406`）与超 `100` 单分页截断（实测本人相关单据达 `236` 单）均需专门适配。
3. **富文本宏损坏与安全风险**：研发与大模型习惯输入 Markdown，而实例依赖 Scutech 定制版 Textile（含 `{{kroki}}`、`{{html}}`、`{{drawio_attach}}` 及 `@term@`）；缺少占位保护或误用正则替换特殊符会破坏原生宏与代码，直接内联第三方 SVG 或代理附件则存在脚本注入隐患。
4. **只增不改删工时误写风险**：工时接口对普通研发账号仅开放创建权限（`POST /time_entries.json`），不支持修改或删除；缺少待提交预览、并发飞行锁、跨用户隔离分页回查与重试幂等保护极易产生不可逆脏数据。

`dsh-redmine` 构建原生运行于 DeepSeek Harness（DSH `0.3.x`）内的全栈插件：前端提供用词自然克制的双模界面（全屏工作台：看板 / 列表 / 层级三视图 + `1120px` 自适应详情面板；会话顶部 `44px` 关联条），后端内聚协议代理、宏安全转译、层级批量聚合、工时防重核销与 Agent 工具集。

## 2. 实机已验证事实与硬性外部约束 (Verified Live Facts & Hard Constraints)

| 约束维度 | Phase 0 实机已验证事实 `[Live-Verified]` | 架构强制不变量 |
| :--- | :--- | :--- |
| 实例路由、TLS 与鉴权 | 实机端点 `https://redmine.scutech.com/redmine/`（标准有效 TLS 证书，`tlsVerifyEnabled: true`）；`GET /users/current.json` 返回 `200`；非管理员访问 `/custom_fields.json` 返回 `403` | 所有上游请求由 DSH 服务端代理并强制保留 `/redmine/` 尾部斜杠；禁止依赖管理员元数据接口；写接口强制执行宿主鉴权与 fail-closed 同源及自定义头校验 |
| 实机状态枚举与 `allowed_statuses` | 单据详情原生支持 `include=allowed_statuses`（`supportsAllowedStatuses: true`），返回 **6 个英文状态**：`1 New`、`2 In Progress`、`3 Resolved`、`4 Feedback`、`5 Closed`、`17 On Hold`；响应**不含 `lock_version`**（`detailHasLockVersion: false`） | 看板列映射与流转校验**一律以数值 `status.id` 为主键**（禁止硬编码中文状态名匹配），内置中英双语状态别名解析表供 Agent 工具调用；乐观并发控制统一比对 `updated_on`（`expectedUpdatedOnUtc`） |
| 多人指派（`cf_106`）、分页与版本规模 | `assigned_to_id=me` 实测 `236` 单，`just_assigned_to_id=me` 实测 `181` 单（`55` 单为多人协作）；顶层 `assigned_to` 恒为单对象 `{id, name}`，多人指派存储在 **`cf_106` `指派给(多人)`（`multiple: true`, `string[]`）**；列表原生返回 `spent_hours` 与 `total_spent_hours`；`projects/13/versions.json` 共 `75` 个版本（`8 open`、`6 locked`、`61 closed`） | 列表必须按 `limit=100` 循环翻页拉齐（单页最多 100 条，不翻页将漏掉 >57% 单据）；`sole` / `collab` 筛选直接下推上游 `just_assigned_to_id=me` / `assigned_to_id=me` 并合并 `assigned_to` 与 `cf_106`；顶栏版本选择器默认仅展示 `status === 'open'` 的活跃版本，提供折叠开关查看历史版本 |
| 自定义字段真实字典 | 实机样本捕获 24 项 `dbackup2` 字段：核心流转与研发字段含 `cf_56` 分支名称、`cf_90` 实际完成日期、`cf_106` 指派给(多人)、`cf_127` 测试任务类型（Test 必填）、`cf_137` 进度说明、`cf_142..144` 三项评审时间、**`cf_146` `"Reopened 原因 "`（实机字段名末尾含 1 个尾随空格）**，以及缺陷/版本字段 `cf_2, 4, 30..32, 36, 37, 39, 41..43, 64, 95, 102, 125` | 自定义字段读写与 `422` 缺失诊断一律以数值 `cf.id` 为权威索引（避免 `cf_146` 尾随空格导致名称匹配失效）；未索引 `cf_*` 搜索在已拉齐的迭代内存池中执行；重开流转（`Resolved/Closed → In Progress/New/Feedback`）预置 `cf_146` 诊断映射 |
| 层级与批量水合差异 | `GET /issues.json` 批量查询原生支持 `include=relations`（`batchQueryHonorsIncludeRelations: true`），但**忽略 `include=children`**（`batchQueryHonorsIncludeChildren: false`），仅在各单顶层返回 `parent: { id }`；关系项键为 `{id, issue_id, issue_to_id, relation_type, delay}` | **禁止依赖批量 `GET /issues.json` 的 `include=children`**；向上溯源按 `parent.id` 收集祖先并以 `80` 单分块 `issue_id=...&status_id=*&include=relations` 水合；向下展开优先走内存池 `parent.id` 反向索引，池外子单通过 `GET /issues.json?parent_id=<id>&status_id=*&include=relations&limit=100`（或详情 `children` ID 列表）补齐 |
| 工时 `user_id=me`、活动字典与 `UTC+8` 日期 | `GET /time_entries.json?user_id=me` 服务端原生生效（`serverNativelyHonorsUserIdMe: true`，本人 14 天返回 `24` 条且他人记录为 `0`，未过滤项目池则含他人记录）；实机活动字典含 `8, 9, 17, 22, 27, 29, 31, 32, 34, 36, 39, 41, 43, 56, 59` 共 15 项；`small-icu` Node 下 `Intl.DateTimeFormat('en-CA')` 会退化为 `MM/DD/YYYY` | 请求携带 `user_id=me` 并保留服务端 `entry.user.id === currentUser.id` 双重过滤；业务日期严禁依赖 `Intl` 区域格式字符串，统一使用确定性算术 `new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)` 计算 `Asia/Shanghai (UTC+8)` 的 `YYYY-MM-DD` |
| Textile、附件与 UI 无障碍 | 支持 `{{kroki}}`、`{{html}}`、`{{drawio_attach}}`、`@term@`、`%{color}%`、`[[Wiki]]`；`POST /uploads.json` 须传 `application/octet-stream`；深浅双主题对比度 `>= 4.5:1` / `>= 3.0:1`，零 `<select>`、零易缺字符号、自然中文界面文案 | `OpaqueRegions` 采用 128 位随机盐值与函数替换器 `() => region.text`；Kroki SVG 转 Base64 `data:` URI 由 `<img>` 隔离渲染；附件代理强制 `attachment` + `nosniff` + `CSP: sandbox`；单层栈式 `Esc` 与 `isComposing` 守卫 |

## 3. 设计目标与非目标 (Goals & Non-Goals)

### 目标 (Goals)

* **G1（工作台与会话双向同步）**：通过 `sessionProjections` 实时同步会话绑定任务、关联上下游任务组与带乐观版本号 `rev` 的会话计时器。
* **G2（双语状态流转、HTTP 422 自愈且无假预填）**：Web 端与 Agent 工具共享以 `status.id` 与 `cf.id` 驱动的 `TransitionValidator`，空字段保持真实空值，仅提供可显式点击的推导建议，并在 `PUT` 后读回确认目标状态真正生效（同时识别部分字段/评论已落库场景）。
* **G3（安全内联阅读、附件闭环与本地排查笔记）**：详情面板（详情 / 关联任务 / 设计文档 / 排查笔记 / 评论）内完成任务描述、隔离渲染的 Kroki 流程图、受鉴权代理的附件上传与下载、关联 Wiki 页面及本地工作区 `.changes/{id}/research.md` 排查笔记的查看与编辑，支持提交前 Redmine 格式实时预览。
* **G4（两阶段防误写工时核销与周度补齐）**：前端内置实机 15 项工时活动与 8 项常用公共事项预设，维护带 `clientEntryId` 的待提交工时列表；后端提供按周缺口查询、in-flight 重试幂等锁、疑似重复二次确认、整批原子超额预检、部分失败精确对账与写后 `from/to` 全量回查。
* **G5（工程级无障碍与键盘体验）**：深浅双主题对比度达标、单层栈式 `Esc`、WAI-ARIA 焦点环、语义化按钮卡片标题、`J/K` 自动跟随滚动、按单号隔离草稿及中文输入法防误触。
* **G6（有界父子任务层级与依赖检查）**：支持看板、列表、层级三视图与详情上下游任务关系图，深度上限 `3`、节点上限 `40`，自动检查父子开发分支（`cf_56`）一致性与未解除阻塞源。

### 非目标 (Non-Goals)

* **NG1**：不做跨项目后台管理、工作流配置器或通用甘特图报表。
* **NG2**：不通过网页 Cookie 爬虫修改或删除已落库的 Redmine 工时记录。
* **NG3**：不内嵌 `draw.io` 画布编辑器。
* **NG4**：不引入外部数据库、Redis 或第三方运行时 npm 包（进程重启后内存幂等表清空，自动降级由远端 `potentialDuplicates` 查重兜底）。
* **NG5**：首版仅读取和可视化单据 `relations`（阻塞/前后置/关联），不提供关联关系的创建或删除写接口。

## 4. 工程假设 (Engineering Assumptions)

* **A1（宿主与本地开发运行时基线）**：目标宿主为 `@deepseek-ai/dsh` `0.3.0-rc.1` / `0.3.0-rc.2`（`@deepseek-ai/cordis@4.2.0` + `@deepseek-ai/schemastery@3.20.0`），Node 引擎声明放宽为 `>=22.12.0` 以同时兼容开发者本地 Node `22.22.3` 与宿主 Node `24.22+` / `26.13+`，`private: true` 本地 `.tgz` 分发，零运行时第三方 npm 依赖。JSON 写路由显式声明 `{ requestBody: 'buffered' }`（上限 `1MB`）；`POST /api/redmine/uploads` 优先流式转发（若宿主路由要求 buffered，则在 DSH 联调期显式配置 `20MB` 上限）。
* **A2（宿主鉴权继承与 fail-closed 同源保护）**：`/api/redmine/*` 注册在 DSH 宿主受鉴权保护的 API 路由层下（无合法宿主会话返回 `401`；本地免密开发模式下基于底层 socket `remoteAddress` 严格限制 `127.0.0.1` / `::1` 并校验 `Host` 属于 `localhost`、`127.0.0.1`、`[::1]` 白名单防 DNS Rebinding，忽略 `X-Forwarded-For`）。所有 `POST` / `PUT` / `PATCH` / `DELETE` 写请求均受 fail-closed CSRF 校验：若携带 `Origin` 必须为合法同源 HTTP(S) 来源（不含凭据、路径与查询串，兼容 HTTPS 反向代理终止 TLS 后的 `X-Forwarded-Proto: https`），若携带 `Sec-Fetch-Site` 仅允许 `same-origin` / `none`，重复的 `host` / `origin` / `sec-fetch-site` / `x-dsh-redmine-client` 请求头一律拒绝；当 `Origin` 与 `Sec-Fetch-Site` 同时缺失（或 `Sec-Fetch-Site: none` 且无 `Origin`）时，携带非简单请求头 `X-DSH-Redmine-Client: 1` 即视为有效证明并放行，否则返回 `403 CSRF_REJECTED`。
* **A3（受控 Kroki 代理）**：`krokiBaseUrl` 仅由服务端静态配置，限制 `http:` / `https:`（禁止 URL 内嵌凭据）、`redirect: 'error'`、超时 `3000ms`、响应体上限 `2MB`、响应 `Content-Type` 必须以 `image/svg+xml` 开头、图表类型白名单 `mermaid|plantuml|graphviz|ditaa`。
* **A4（本地排查笔记软链防护与无会话兜底）**：读写 `.changes/{issueId}/research.md` 时，在执行任何目录创建或文件打开前先校验 `.changes` 的 `lstat` 与 `realpath` 前缀；在全屏工作台未关联具体会话（未传 `sessionId`）时，读写自动路由至插件进程级内存暂存表（`storageMode: 'memory_fallback'`）。

## 5. 四层单向架构与核心组件职责 (Layered Architecture)

依赖方向严格单向向下：**双模前端 / Agent 工具入口 → 宿主接入与投影层 → 领域护栏协调层 → 协议与存储适配层**。

### 5.1 双模前端展现层 (`web/`)

* 承载全屏工作台（看板 / 列表 / 层级三视图 + `1120px` 响应式并排/遮罩详情面板）与会话顶部 `44px` 单行关联条；顶栏版本下拉器默认展示 `8` 个 `open` 活跃版本，支持按需展开 `closed` / `locked` 历史版本。
* 看板固定 4 列（待处理：`1 New` + `17 On Hold` 带挂起徽章；进行中：`2 In Progress`；待验证/反馈：`3 Resolved` + `4 Feedback`；已关闭：`5 Closed`），确保窄屏不横向膨胀，同时在卡片与流转菜单中精确呈现真实状态名。
* 维护纯前端瞬态交互：单层栈式 `Esc` 关闭链、焦点环与触发点焦点恢复、输入法 `isComposing` / `229` 合成期拦截、按单号隔离的本地评论草稿箱 `draftCommentsByIssue`（遇到 `422`、`409` 或后台评论流刷新时均原地保留未发送草稿，仅在当前评论提交返回 `200` 后清空），以及携带唯一 `clientEntryId` 的待提交工时列表 `stagedTimesheet`。
* Kroki 图表统一通过 `<img>` 标签加载服务端返回的 `data:image/svg+xml;base64,...` 数据 URI 隔离渲染，绝不将上游 SVG 字符串直接注入 DOM。

### 5.2 宿主接入与投影层 (`src/routes.ts`, `src/projections.ts`, `src/tools.ts`)

* **`RouteSecurityGuard`**：统一执行 A2 宿主身份、底层 socket 回环与 `Host` 白名单校验，以及写路由 fail-closed CSRF 防护。
* **`RedmineProjectionService`**：插件启动时调用 `GET /users/current.json` 缓存当前 API Key 所属的 `currentUser`（含数值 `id`、`login`、`firstname`、`lastname`）；通过 `await ctx.sessionProjections.register('redmineSession', ...)` 注册会话级状态句柄，所有投影变更均受单调递增版本号 `rev` 保护。当切换会话 `boundIssueId` 且 `timer.running === true` 时，服务端自动先执行 `pause` 冻结并结算旧任务已累计秒数，防止工时串单。
* **`RedmineToolBridge`**：从 DSH 工具调用上下文直接读取受信任的 `toolCtx.session`（不采信模型自行构造的会话 ID），将 5 个工具委派至 `DomainGuardrailService`，并将上游 `403` / `404` / `502` 统一封装为结构化 `ToolCommonError`。

### 5.3 领域护栏协调层 (`src/domain/`)

1. **`HierarchyAggregator`（实机校准的有界层级与双向关系归一化）**：
   * 以 `parent_id`（列表项 `issue.parent?.id`）为唯一无环树主干：维护 `visitedTreeIds` 集合防异常环路，向上溯源祖先与向下展开子孙总深度 `<= 3`，单次连通节点总数上限 `40`（超限置 `hierarchyTruncated: true`）。
   * **向上溯源与关系水合**：收集池外缺失的 `parent.id` 祖先单号与池内待补齐 `relations` 的单号，按每批最多 `80` 个分块调用 `GET /issues.json?issue_id=...&status_id=*&include=relations&limit=100`（强制保留 `status_id=*` 以防已关闭父单或阻塞源漏拉；**不传在列表接口无效的 `include=children`**）。
   * **向下子单发现**：优先在已拉齐的当前迭代单据池内存中按 `issue.parent?.id` O(N) 反向构建子单映射；当单据详情页或会话子树请求需要跨迭代/跨经办人发现池外子单（如 QA 名下的 `Test` 子单）时，针对目标父单调用 `GET /issues.json?parent_id=<parentId>&status_id=*&include=relations&limit=100`（受控并发 `<= 4`，受 `depth <= 3` 与 `nodes <= 40` 总预算约束）。
   * **无权限占位与关系方向归一化**：对批量 `issue_id` 未返回的单号（跨项目 `403` 或已删除）生成 `isAccessible: false` 占位节点（不计入 `subtreeProgress.done`；父节点不可访问时子节点 `branchCheck` 固定为 `state: 'unknown', canSyncFromParent: false`；作为阻塞源时保守置 `isResolved: false`）。关系归一化先将原始 `relation_type === 'blocked'` 映射为 `'blocked_by'`，随后当 `rel.issue_to_id === selfId` 时取 `targetId = rel.issue_id` 并执行对称翻转（`blocks ↔ blocked_by`、`precedes ↔ follows`、`duplicates ↔ duplicated`、`copied_to ↔ copied_from`，`relates` 不变），最后按 `${type}:${targetId}` 去重。

2. **`TransitionValidator`（双语状态解析、必填诊断与写后生效核查）**：
   * **实机状态字典与双语别名表**：以实机 6 个状态 ID 为权威主键，支持英文原名与中文自然别名双向解析（若同时传入 `statusId` 与 `statusName` 且解析后 ID 不一致，直接返回 `400 INVALID_STATUS_PARAMS`）：
     * `1`: `New`（别名：`新建` / `待处理`）→ `columnKey: 'todo'`, `isClosed: false`
     * `2`: `In Progress`（别名：`进行中` / `处理中`）→ `columnKey: 'doing'`, `isClosed: false`
     * `3`: `Resolved`（别名：`已解决` / `待验证`）→ `columnKey: 'review'`, `isClosed: false`
     * `4`: `Feedback`（别名：`反馈` / `待反馈`）→ `columnKey: 'review'`, `isClosed: false`
     * `5`: `Closed`（别名：`已关闭` / `完成`）→ `columnKey: 'done'`, `isClosed: true`
     * `17`: `On Hold`（别名：`挂起` / `暂停`）→ `columnKey: 'todo'`, `isClosed: false`, `isOnHold: true`
   * **`allowed_statuses` 与乐观并发门禁**：单据详情请求 `GET /issues/:id.json?include=journals,children,attachments,relations,allowed_statuses`（实机已验证原生返回 `allowed_statuses`，保留静态表仅作异常降级兜底）。由于实机无 `lock_version`，传入 `expectedUpdatedOnUtc` 且与远端最新 `updated_on` 不一致时，拒绝覆盖并返回 `409 { code: 'STALE_ISSUE', latestIssue, partiallyApplied: false }`。
   * **按 `cf.id` 精确映射 `422` 缺失字段**：覆盖解决流转必填项（`cf_90` 实际完成日期、`cf_137` 进度说明、`cf_56` 分支名称）、`Test` 子单必填项（`cf_127` 测试任务类型）以及重开流转必填项（**`cf_146` `"Reopened 原因 "`**，按数值 `146` 读写以免疫字段名尾随空格）。
   * **写后状态核查与部分落库识别**：每次携带目标状态的 `PUT /issues/:id.json` 返回后立即重新 `GET` 读回 `latestIssue`；若 `latestIssue.status.id` 未变更为目标状态 ID（触发了 Redmine 工作流 `204` 静默拒绝，但同次提交的评论或自定义字段可能已生效），主动失效缓存并返回 `409 { code: 'WORKFLOW_TRANSITION_DENIED', latestIssue, partiallyApplied: Boolean(commentMd || customFields) }`。

3. **`TimesheetLedger`（确定性 `UTC+8` 账本与四步原子提交流水线）**：
   * **确定性 `Asia/Shanghai` 日期算术**：严禁使用依赖 Node ICU 编译选项的 `Intl.DateTimeFormat('en-CA')`，统一使用 `formatShanghaiDate(ms = Date.now()) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)` 与 `(Math.floor((ms + 8 * 3600_000) / 86_400_000) + 4) % 7` 计算上海自然日与星期，保证在任何精简 ICU 容器与开发机上 100% 输出 `YYYY-MM-DD`。
   * **原生 `user_id=me` 分页与服务端二次隔离**：所有 `GET /time_entries.json` 携带 `from=YYYY-MM-DD&to=YYYY-MM-DD&user_id=me&limit=100&offset=0` 循环拉取（实机已验证 `user_id=me` 原生有效），遇到 `entries.length === 0` 或 `offset >= total_count` 时停止（硬上限 `20` 页 / `2000` 条），并在服务端保留 `entry.user?.id === currentUser.id` 强校验防回归污染。
   * **实机 15 项工时活动字典（`VERIFIED_ACTIVITIES`）**：内置实机已验证活动列表（`8 概要设计`、`9 前端编码`、`17 测试用例执行`、`22 研发评审`、`27 后端编码`、`29 缺陷回归`、`31 综合管理`、`32 需求编写`、`34 技术预研`、`36 缺陷根因分析`、`39 请假`、`41 产研会议`、`43 培训`、`56 专利撰写`、`59 公司会议/活动`）及 8 项常用公共事项单（`#157040`、`#73110`、`#80743`、`#132842`、`#73261`、`#66093`、`#79279`、`#66095`）。
   * **双口径工时直出**：得益于实机 `GET /issues.json` 原生返回 `spent_hours` 与 `total_spent_hours`，摘要 DTO 零额外请求同时提供本人迭代工时 `mySprintSpentHours` 与单据全员累计工时 `issueTotalSpentHours`（详情与层级节点另提供 `subtreeTotalSpentHours`）。
   * **带 In-flight 锁的四步提交流水线**：进程内幂等表（`24h` TTL，上限 `1000` 条，键 `${currentUser.id}:${batchIdempotencyKey}:${clientEntryId}`）记录 `in_flight` Promise 或 `committed` 结果，**仅缓存成功落库项**。单用户互斥锁内严格按四步执行：
     1. **幂等命中分离**：已命中 `committed` 缓存的条目直接记入 `committed[]`（`dedupedRetry: true`），不计入新增预估工时。
     2. **疑似重复拦截**：对比远端本人已填记录及同批次内前序条目，凡未设 `forceCreate: true` 且 `(spentOn, issueId, round(hours, 2), activityId)` 重合者移入 `potentialDuplicates[]`。
     3. **整批原子定额预检**：**仅对经过前两步后实际待 `POST` 的条目**按上海自然日汇总；若任一日 `loggedHours + toPostHours > quotaHours + 1e-6` 且 `allowOverQuota !== true`，在发出任何上游 `POST` 前整批返回 `409 OVER_DAILY_QUOTA`。
     4. **顺序写入与强制回查**：逐笔 `POST /time_entries.json`（成功写入幂等表，异常记入 `failed[]`），结束后无条件执行一次 `from/to` 全量分页回查生成权威 `verifiedDayTotals` 并失效相关缓存。

4. **`TriageNoteStore`（读写双向 `realpath` 防软链逃逸与原子替换）**：
   * 严格校验正整数单号；无 `sessionId` 或会话未挂载本地工作区时读写内存兜底表（`storageMode: 'memory_fallback'`）。
   * 有工作区时：先取 `realRoot = await fs.promises.realpath(workspaceRoot)`；**在 `mkdir` 之前**若 `.changes` 已存在，先通过 `lstat` 与 `realpath` 确认其非越界符号链接且位于 `realRoot` 下；创建 `.changes/${issueId}` 后再次验证子目录 `realpath`；`GET` 读取时同样对 `research.md` 执行 `lstat`（拒绝软链文件）与 `realpath` 校验；`PUT` 写入限制 `256KB`，按 `(realRoot, issueId)` 加锁写入同目录临时文件后通过 `fs.promises.rename` 原子替换。

### 5.4 协议与宏转译适配层 (`src/adapters/`)

* **`ScutechRedmineClient`**：强制保留 `/redmine/` 尾部斜杠；`scope === 'sole'` 下推 `just_assigned_to_id=me`，`scope === 'collab'` 下推 `assigned_to_id=me`，`scope === 'all'` 拉取当前版本全项目单据；合并顶层 `assigned_to` 与 `cf_106`（`指派给(多人)`）构建完整经办人列表（启动时按需缓存项目成员 ID→姓名映射表，未命中回退显示 `User #<id>`）；迭代池按 `limit=100` 全量分页（上限 `10` 页 / `1000` 单，标记 `poolTruncated`），缓存 `TTL = 60s`，写成功后立即失效；上传文件名剥离路径分隔符与控制字符后 `encodeURIComponent`；私有附件流式下载代理响应强制覆写 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: sandbox`。
* **`TextileMacroCodec`**：每次调用生成 128 位随机十六进制 `nonce`，剥离输入中的空字节后以 `\u0000OPAQUE_${nonce}_${idx}\u0000` 冻结已有宏、Mermaid 块、围栏代码块与行内代码；还原阶段强制使用函数替换器 `() => region.text`（防止代码内 `$&`、`$$` 被展开）；未闭合宏按纯文本安全保留；Kroki 响应校验 `image/svg+xml` 后转为 Base64 `data:` URI。

## 6. 核心状态不变量与故障恢复矩阵 (State Invariants & Failure Modes)

### 系统状态不变量

* **`INV-1`**：`X-Redmine-API-Key` 零出境；`/api/redmine/*` 写接口必过宿主鉴权、socket 回环/`Host` 白名单与 fail-closed 同源证明（合法 `Origin` / `Sec-Fetch-Site: same-origin`）或非简单请求头 `X-DSH-Redmine-Client: 1` 校验；附件下载代理强制 `attachment` + `nosniff` + `CSP: sandbox`。
* **`INV-2`**：迭代单据池按 `limit=100` 全量分页拉齐（实机本人协作池 `236` 单分 3 页拉齐，空页早停，超 `1000` 单标记 `poolTruncated`）；`sole`/`collab` 精确对应上游 `just_assigned_to_id=me` / `assigned_to_id=me` 并合并 `cf_106`；顶栏完成比与 6 类 Tracker 计数严格由同一过滤候选集实时派生。
* **`INV-3`**：评论草稿按 `issueId` 独立存储，在 `422`、`409` 及后台投影刷新时绝不清空；必填补齐弹窗空字段初始值必为空字符串；自定义字段一律按数值 `cf.id` 索引（免疫 `cf_146` `"Reopened 原因 "` 尾随空格）。
* **`INV-4`**：工时查询携带 `user_id=me` 拉满分页并在服务端二次过滤 `entry.user.id === currentUserId`；日期计算采用纯算术 `UTC+8` 转换（零 `Intl` 区域格式依赖）；`in_flight` 幂等锁与四步流水线保证超时重试不双写、疑似重复不误杀且不误触超额 `409`，写后必经 `from/to` 回查对账。
* **`INV-5`**：`parent_id` 经 `visitedTreeIds` 构建深度 `<= 3` 的无环树；向上祖先与关系走 `80` 单分块 `issue_id=...&status_id=*&include=relations`，向下池外子单走 `parent_id=...&status_id=*&include=relations`（不依赖无效的批量 `include=children`）；无权限单生成 `isAccessible: false` 占位，`'blocked'` 先归一再按方向翻转，总节点 `<= 40`。
* **`INV-6`**：`Esc` 严格逐层弹出栈顶浮层；`sessionProjections` 全部写操作受 `expectedRev` 保护，切单自动暂停运行中计时器，清零计时器前强校验 `expectedRev`、非运行态与 `stagedIssueId`。

### 故障恢复矩阵

| 故障场景 | 触发条件 | 恢复与降级策略 | 可观测反馈 |
| :--- | :--- | :--- | :--- |
| 状态流转 `422` 或 `204` 静默拒绝 | 解决缺 `cf_90`/`cf_137`、重开缺 `cf_146` 返回 `422`，或工作流禁止流转却返回 `204` 旧状态 | `422` 按 `cf.id` 诊断返回 `missingFields`；`204` 写后读回发现 `status.id` 未变则返回 `409 WORKFLOW_TRANSITION_DENIED`（附 `latestIssue` 与 `partiallyApplied`） | 弹出必填补齐框聚焦首项，或提示状态流转无权限（若评论已部分落库则同步刷新详情防重发） |
| 单据或会话投影并发冲突 | 远端 `updated_on` 变化，或另一标签页已推进会话 `rev` | 返回 `409 STALE_ISSUE`（附 `latestIssue`）或 `409 STALE_PROJECTION_REV`（附最新 `projection`） | 保留用户本地未提交草稿与输入值，刷新基准状态后由用户核对重提 |
| 批量工时部分失败或疑似重复 | 中途网络中断，或与本人当日既有同额同活动记录重合 | 立即执行 `from/to` 全量回查；前端仅按 `committed[].clientEntryId` 移除已成功项，其余原地保留在待提交列表 | 逐笔标注已提交、疑似重复（可勾选强制新增）或失败原因，原批次键安全重发 |
| Kroki 超时或非 SVG 响应 | 超 `3000ms`、超 `2MB` 或响应非 `image/svg+xml` | 放弃数据 URI 生成，记录入 `krokiFallbackBlocks` | 正文照常展示，图表位退化为带一键复制的 Mermaid 源码块 |
| 跨项目无权限关联单 | 父单或阻塞源无访问权限，批量 `issue_id` 未返回 | 生成 `isAccessible: false` 占位节点，子单分支检查标 `unknown`，阻塞保守置未解除 | 层级树与关系图显示 `#单号（无访问权限）`，不中断整棵树渲染 |

## 7. 核心接口契约 (Core Interface Contracts)

### 7.1 插件配置与完整领域 DTO (`src/config.ts`, `src/types.ts`)

```ts
export interface RedminePluginConfig {
  baseUrl: string;                       // 默认 'https://redmine.scutech.com/redmine/'（自动补齐尾部 '/'）
  apiKey: string;                        // 仅驻留服务端内存
  defaultProjectId: number;              // 默认 13
  defaultProjectKey: string;             // 默认 'dbackup2'
  defaultQaAssigneeId?: number;          // 可选默认测试负责人用户 ID
  allowInsecureTls?: boolean;            // 默认 false（实机证书标准有效，保持严格 TLS 校验）
  krokiBaseUrl?: string;                 // 仅服务端配置，限 http/https，redirect:'error'，3000ms，2MB 上限
  cacheTtlMs: number;                    // 默认 60_000
  dailyQuota: {
    monToThuHours: number;               // 默认 8.0
    fridayHours: number;                 // 默认 6.0
    weekendHours: number;                // 默认 0.0
    quotaOverrides?: Record<string, number>; // 'YYYY-MM-DD' 调休/节假日定额覆盖
  };
}

// 实机已验证状态 ID 联合类型：1=New, 2=In Progress, 3=Resolved, 4=Feedback, 5=Closed, 17=On Hold
export type KnownScutechStatusId = 1 | 2 | 3 | 4 | 5 | 17 | (number & {});
export type KanbanColumnKey = 'todo' | 'doing' | 'review' | 'done';
export type AssigneeScope = 'sole' | 'collab' | 'all';
export type TriageReadiness = 'needs-info' | 'diagnose-first' | 'plan-ready' | 'review-ready' | 'no-code';
export type ChangeProposalFlag = 'yes' | 'no' | 'unknown';
export type NormalizedRelationType =
  | 'blocks' | 'blocked_by'
  | 'precedes' | 'follows'
  | 'duplicates' | 'duplicated'
  | 'copied_to' | 'copied_from'
  | 'relates';

export interface IssueRelationDto {
  id: number;
  type: NormalizedRelationType;          // 先 'blocked'->'blocked_by'，再按 issue_id / issue_to_id 翻转归一化
  targetId: number;
  targetSubject?: string;
  targetStatusName?: string;
  isAccessible: boolean;
  isResolved: boolean;                   // status.id 为 3 (Resolved) 或 5 (Closed) 时为 true；不可访问时保守为 false
}

export interface IssueCustomFieldsDto {
  cf_56: string;                         // 分支名称
  cf_90: string;                         // 实际完成日期 ('YYYY-MM-DD' | '')
  cf_106: string[];                      // 指派给(多人) — 实机 multiple:true 用户 ID 字符串数组
  cf_127: string;                        // 测试任务类型（Test 必填）
  cf_137: string;                        // 进度说明
  cf_142: string;                        // 需求&设计评审时间 ('YYYY-MM-DD' | '')
  cf_143: string;                        // 测试方案评审时间 ('YYYY-MM-DD' | '')
  cf_144: string;                        // 测试用例评审时间 ('YYYY-MM-DD' | '')
  cf_146: string;                        // "Reopened 原因 "（实机字段名带尾随空格，按数值 id=146 索引）
  extraFields?: Record<number, string | string[]>; // 其余环境/缺陷字段 (cf_2,4,30..32,37,64,95,102,125 等) 按需透传
}

export interface RedmineAssigneeDto {
  id: number;
  name: string;
  isPrimary: boolean;                    // true=顶层 assigned_to，false=来自 cf_106 指派给(多人)
  isMe: boolean;
}

export interface RedmineIssueSummaryDto {
  id: number;
  isAccessible: boolean;
  projectId: number;
  tracker: { id: 1 | 2 | 3 | 5 | 6 | 26; name: string };
  subject: string;
  status: {
    id: KnownScutechStatusId;
    name: string;                        // 实机英文原名，如 'In Progress'
    displayLabelZh: string;              // 前端自然中文展示标签，如 '进行中'
    columnKey: KanbanColumnKey;
    isClosed: boolean;
    isOnHold: boolean;                   // status.id === 17
  };
  priority: { id: number; name: string };
  version?: { id: number; name: string };
  assignees: RedmineAssigneeDto[];       // 合并顶层 assigned_to 与 cf_106
  parentId: number | null;
  customFields: IssueCustomFieldsDto;
  relations: IssueRelationDto[];
  mySprintSpentHours: number;            // 当前迭代周期内本人在此单已登记工时
  issueTotalSpentHours: number;          // 实机列表直出 spent_hours（单据全员累计工时）
  subtreeTotalSpentHours: number;        // 实机列表直出 total_spent_hours（含子任务全员累计工时）
  updatedOnUtc: string;
}

export interface KrokiFallbackBlockDto {
  index: number;
  diagramType: string;
  source: string;
}

export interface RedmineAttachmentDto {
  id: number;
  filename: string;
  filesize: number;
  contentType: string;
  createdOnUtc: string;
  authorName: string;
  proxyDownloadUrl: string;              // 同源受控代理地址 '/api/redmine/attachments/:id'
}

export interface RedmineIssueDetailDto extends RedmineIssueSummaryDto {
  rawDescriptionTextile: string;
  renderedDescriptionHtml: string;       // Kroki 图已替换为 <img src="data:image/svg+xml;base64,...">
  krokiFallbackBlocks: KrokiFallbackBlockDto[];
  attachments: RedmineAttachmentDto[];
  journals: Array<{
    id: number;
    user: { id: number; name: string };
    createdOnUtc: string;
    rawNotesTextile: string;
    renderedNotesHtml: string;
    propertyChanges: Array<{ property: string; name: string; oldValue?: string; newValue?: string }>;
  }>;
  allowedStatuses: Array<{ id: KnownScutechStatusId; name: string; displayLabelZh: string }>;
  allowedStatusesSource: 'upstream' | 'static_fallback'; // 实机默认命中 'upstream'
  linkedWiki?: {
    pageTitle: string;
    version: number;
    updatedOnUtc: string;
    authorName: string;
    rawTextile: string;
    renderedHtml: string;
  };
  triageNote: TriageNoteDto;
}

export interface TriageNoteDto {
  issueId: number;
  storageMode: 'workspace' | 'memory_fallback';
  readiness: TriageReadiness;
  changeProposal: ChangeProposalFlag;
  contentMd: string;
  updatedAtMs: number | null;
}

export interface HierarchyNodeDto {
  issue: RedmineIssueSummaryDto;
  depth: number;                         // 0..3
  isAncestorContext: boolean;
  myOwnHours: number;
  mySubtreeHours: number;
  subtreeProgress: { done: number; totalAccessible: number; inaccessibleCount: number };
  branchCheck: {
    state: 'root' | 'aligned' | 'subbranch' | 'mismatch' | 'missing' | 'unknown';
    parentBranch?: string;
    canSyncFromParent: boolean;
  };
  activeBlockerIds: number[];
  children: HierarchyNodeDto[];
}

export interface TimeActivityOptionDto {
  id: number;
  name: string;                          // 实机 15 项工时活动（如 27 '后端编码', 9 '前端编码', 34 '技术预研' 等）
}

export interface ContainerIssuePresetDto {
  issueId: number;
  title: string;
  activityId: number;
  activityName: string;
  defaultHours: number;
}

export interface TimeEntryItemDto {
  id: number;
  spentOn: string;
  issueId: number;
  issueSubject?: string;
  hours: number;
  activityId: number;
  activityName: string;
  comments: string;
}

export interface TimesheetDaySummaryDto {
  spentOn: string;
  weekdayLabel: string;
  quotaHours: number;
  loggedHours: number;
  gapHours: number;
  entries: TimeEntryItemDto[];
}

export interface WeeklyBackfillSuggestionDto {
  spentOn: string;
  weekdayLabel: string;
  issueId: number;
  subject: string;
  hours: number;
  activityId: number;
  activityName: string;
  reason: string;
}

export interface BootstrapResponseDto {
  currentUser: { id: number; login: string; name: string };
  openVersions: Array<{ id: number; name: string; status: 'open'; dueDate?: string }>; // 默认展示的 8 个活跃版本
  archivedVersionsCount: number;         // 实机 67 个 closed/locked 版本计数，按需展开
  allVersions?: Array<{ id: number; name: string; status: 'open' | 'locked' | 'closed'; dueDate?: string }>;
  trackers: Array<{ id: 1 | 2 | 3 | 5 | 6 | 26; name: string }>;
  activities: TimeActivityOptionDto[];   // 实机 15 项活动字典
  containerIssues: ContainerIssuePresetDto[];
  activeDaySummary: TimesheetDaySummaryDto;
}

export interface IssueListResponseDto {
  issues: RedmineIssueSummaryDto[];
  trackerCounts: Record<number, number>; // key 为 trackerId (0 代表当前过滤集总数)
  sprintProgress: { doneCount: number; totalCount: number };
  hierarchyRoots?: HierarchyNodeDto[];
  hierarchyTruncated: boolean;
  poolTruncated: boolean;
  totalUpstreamCount: number;
}

export interface TimesheetRangeResponseDto {
  days: TimesheetDaySummaryDto[];
  weeklyBackfillPlan: WeeklyBackfillSuggestionDto[];
}

export interface MissingFieldDiagnosticDto {
  key: string;                           // 如 'cf_137' | 'cf_90' | 'cf_127' | 'cf_146'
  cfId?: number;
  label: string;                         // 去除尾随空格后的干净展示名，如 'Reopened 原因'
  suggestion?: string;
}

export interface IssueConflictErrorResponse {
  code: 'STALE_ISSUE' | 'WORKFLOW_TRANSITION_DENIED';
  message: string;
  partiallyApplied: boolean;
  latestIssue: RedmineIssueDetailDto;
}
```

### 7.2 会话投影契约与计时器安全状态机 (`src/projections.ts`)

```ts
export interface RedmineSessionProjection {
  rev: number;                           // 单调递增乐观版本号，从 1 开始，保护所有投影写操作
  hasWorkspace: boolean;
  boundIssue: {
    id: number;
    trackerName: string;
    subject: string;
    statusId: KnownScutechStatusId;
    statusName: string;
    statusLabelZh: string;
    branchCf56: string;
    readiness: TriageReadiness;
    parentSummary?: { id: number; subject: string; branchCf56: string };
  } | null;
  linkedTaskGroup: Array<{
    id: number;
    trackerName: string;
    subject: string;
    statusName: string;
    statusLabelZh: string;
    branchCf56: string;
    relationRole: 'root' | 'self' | 'child' | 'sibling' | 'blocker';
  }>;
  timer: {
    running: boolean;
    accumulatedSec: number;
    lastResumedAtMs: number | null;
    serverNowMs: number;
  };
}
```

* **计时器安全折算与清零三步规则**：
  1. 点击「记工时」时，前端先携带当前 `expectedRev` 调用 `timerAction: 'pause'` 冻结计时并拿到最新投影 `p`（需 `p.boundIssue` 非空）。
  2. **零时长早退拦截**：若 `p.timer.accumulatedSec <= 0`，直接提示“当前累计时长为 0，无需生成待提交工时”并终止；仅当 `> 0` 时，按 `Math.min(12.0, Math.max(0.5, Math.round(p.timer.accumulatedSec / 1800) * 0.5))` 生成待提交条目，同时记录快照版本 `stagedFromRev = p.rev` 与 `stagedIssueId = p.boundIssue.id`，日期取 `new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)`。
  3. 仅当该 `clientEntryId` 在 `POST /api/redmine/timesheet/commit` 返回 `committed` 后，前端携带 `expectedRev: stagedFromRev` 与 `stagedIssueId` 调用 `timerAction: 'reset'`：服务端强校验 `projection.rev === expectedRev && !projection.timer.running && projection.boundIssue?.id === stagedIssueId`；若期间其他标签页已恢复计时或切换了绑定任务，返回 `409 STALE_PROJECTION_REV` 而不清零新产生的时长。

### 7.3 同源 HTTP RPC 路由契约 (`/api/redmine/*`)

所有路由均受宿主鉴权保护；所有 `POST` / `PUT` / `PATCH` / `DELETE` 写路由校验 `X-DSH-Redmine-Client: 1` 与同源 `Origin` / `Sec-Fetch-Site`：`Origin` 与 `Sec-Fetch-Site` 均缺失时由 `X-DSH-Redmine-Client: 1` 放行，两者皆无或任何一项非法时返回 `403 CSRF_REJECTED`。

| 方法与路径 | 请求入参（Query / Body） | 成功响应（200 / 201） | 错误状态码与结构化载荷 |
| :--- | :--- | :--- | :--- |
| `GET /api/redmine/bootstrap` | Query: `activeDay?: YYYY-MM-DD`、`includeClosedVersions?: '0'\|'1'` | `200 BootstrapResponseDto` | `401` 未鉴权；`502` 上游连接失败 |
| `GET /api/redmine/issues` | Query: `versionId`（版本 ID 或 `'all'`）、`scope?`（默认 `'sole'`）、`q?`、`includeHierarchy?: '0'\|'1'` | `200 IssueListResponseDto` | `400` 参数非法；`502` 上游超时 |
| `GET /api/redmine/issues/:id` | Query: `wikiPage?: string`、`sessionId?: string` | `200 { issue: RedmineIssueDetailDto }` | `403` 无该单访问权限；`404` 单据不存在 |
| `PUT /api/redmine/issues/:id` | Body (`buffered`, `<=1MB`): `{ statusId?, statusName?, customFields?, commentMd?, appendAiNote?`（默认 `false`）`, uploads?, expectedUpdatedOnUtc? }` | `200 { issue: RedmineIssueDetailDto }` | `400 INVALID_STATUS_PARAMS`；`422 { code: 'MISSING_REQUIRED_FIELDS', missingFields }`；`409 IssueConflictErrorResponse` |
| `POST /api/redmine/issues/:id/test-subissue` | Body (`buffered`): `{ subject, cf_56, cf_127, assigneeId? }` | `201 { createdIssue: RedmineIssueDetailDto }` | `422 { code: 'MISSING_REQUIRED_FIELDS', missingFields }` |
| `GET /api/redmine/issues/:id/triage-note` | Query: `sessionId?: string` | `200 { triageNote: TriageNoteDto }` | `400` 单号非法；`403` 软链路径越界 |
| `PUT /api/redmine/issues/:id/triage-note` | Body (`buffered`): `{ sessionId?, readiness, changeProposal, contentMd }`（无 `sessionId` 写内存兜底区） | `200 { triageNote: TriageNoteDto }` | `400` 超 `256KB`；`403` 软链越界；`404` 指定会话不存在 |
| `POST /api/redmine/uploads` | Query: `filename`；Body: `application/octet-stream`（上限 `20MB`） | `201 { token, filename, sizeBytes }` | `413` 超 `20MB`；`415` 非二进制流；`502` 上游失败 |
| `GET /api/redmine/attachments/:id` | Path: `id`（数字附件 ID） | `200` 二进制流（强制 `attachment`、`nosniff`、`CSP: sandbox`） | `401` 未鉴权；`403` / `404` 无权限或不存在 |
| `POST /api/redmine/preview` | Body (`buffered`, `<=1MB`): `{ markdown, appendAiNote? }` | `200 { textile, renderedHtml, krokiFallbackBlocks }` | `400` 超 `1MB` 文本上限 |
| `GET /api/redmine/timesheet` | Query: `from: YYYY-MM-DD`、`to: YYYY-MM-DD`（跨度 `<= 31` 天） | `200 TimesheetRangeResponseDto` | `400` 日期或跨度非法；`502 UPSTREAM_PAGINATION_OVERFLOW` |
| `POST /api/redmine/timesheet/commit` | Body (`buffered`): `CommitTimesheetRequest` | `200 CommitTimesheetResponse` | `409 OverQuotaErrorResponse` |
| `PUT /api/redmine/sessions/:sid/binding` | Body (`buffered`): `{ expectedRev, boundIssueId?, stagedIssueId?, includeSubtree?, timerAction?: 'start'\|'pause'\|'reset' }` | `200 { projection: RedmineSessionProjection }` | `404 SESSION_NOT_FOUND`；`409 { code: 'STALE_PROJECTION_REV', projection }` |

```ts
export interface CommitTimesheetRequest {
  batchIdempotencyKey: string;
  allowOverQuota?: boolean;
  entries: Array<{
    clientEntryId: string;
    spentOn: string;
    issueId: number;
    hours: number;
    activityId: number;
    comments?: string;
    forceCreate?: boolean;
  }>;
}

export interface CommitTimesheetResponse {
  committed: Array<{ clientEntryId: string; timeEntryId: number; dedupedRetry: boolean }>;
  potentialDuplicates: Array<{
    clientEntryId: string;
    existingTimeEntryId: number;
    spentOn: string;
    issueId: number;
    hours: number;
    activityId: number;
    existingComments: string;
  }>;
  failed: Array<{ clientEntryId: string; httpStatus?: number; errorCode: string; message: string }>;
  verifiedDayTotals: Record<string, { loggedHours: number; quotaHours: number; gapHours: number }>;
}

export interface OverQuotaErrorResponse {
  code: 'OVER_DAILY_QUOTA';
  message: string;
  days: Array<{
    spentOn: string;
    quotaHours: number;
    loggedHours: number;
    proposedHours: number;
    projectedHours: number;
  }>;
}
```

### 7.4 会话内 Agent 工具集契约 (`src/tools.ts`)

```ts
export type ToolCommonError = {
  ok: false;
  code: 'NO_BOUND_ISSUE' | 'FORBIDDEN' | 'NOT_FOUND' | 'UPSTREAM_ERROR' | 'INVALID_PARAMS';
  message: string;
};

export interface DshRedmineAgentTools {
  redmine_get_issue_context(input: {
    issueId?: number;
    includeSubtree?: boolean;
    includeWiki?: boolean;
  }): Promise<{ ok: true; detail: RedmineIssueDetailDto; subtree?: HierarchyNodeDto } | ToolCommonError>;

  redmine_update_issue(input: {
    issueId?: number;
    statusId?: KnownScutechStatusId;
    statusName?: string;                 // 支持实机英文名 ('Resolved') 或中文自然别名 ('已解决')
    customFields?: Partial<IssueCustomFieldsDto>;
    expectedUpdatedOnUtc?: string;
  }): Promise<
    | { ok: true; issue: RedmineIssueDetailDto }
    | { ok: false; code: 'MISSING_REQUIRED_FIELDS'; missingFields: MissingFieldDiagnosticDto[] }
    | (IssueConflictErrorResponse & { ok: false })
    | ToolCommonError
  >;

  redmine_add_comment(input: {
    issueId?: number;
    markdown: string;
    appendAiNote?: boolean;              // Agent 调用默认 true
  }): Promise<{ ok: true; journalId: number; textile: string } | ToolCommonError>;

  redmine_create_test_subissue(input: {
    parentIssueId?: number;
    subject: string;
    cf_56: string;
    cf_127: string;
    assigneeId?: number;
  }): Promise<
    | { ok: true; createdIssueId: number; subject: string }
    | { ok: false; code: 'MISSING_REQUIRED_FIELDS'; missingFields: MissingFieldDiagnosticDto[] }
    | ToolCommonError
  >;

  redmine_log_time(input: {
    issueId?: number;
    spentOn?: string;                    // 默认取确定性 UTC+8 今日 YYYY-MM-DD
    hours: number;
    activityId: number;
    comments?: string;
    allowOverQuota?: boolean;
    forceCreate?: boolean;
  }): Promise<
    | { ok: true; timeEntryId: number; verifiedDayTotal: number; quotaHours: number }
    | { ok: false; code: 'POTENTIAL_DUPLICATE'; existingTimeEntryId: number; message: string }
    | { ok: false; code: 'OVER_DAILY_QUOTA'; spentOn: string; loggedHours: number; requestedHours: number; quotaHours: number }
    | ToolCommonError
  >;
}
```

## 8. 关键备选方案权衡 (Alternatives Considered & Trade-offs)

| 架构议题 | 否决方案 | 选定方案 | 核心取舍依据与重评触发条件 |
| :--- | :--- | :--- | :--- |
| 前后端通信与鉴权位置 | 浏览器端直接携带 API Key 跨域请求 Redmine | DSH 服务端统一代理 `/api/redmine/*` + fail-closed 同源保护 | 直连将高权限 `X-Redmine-API-Key` 暴露至前端存储且受内网跨域阻断，也无法跨标签页共享单用户工时互斥锁与 `60s` 迭代池缓存 |
| 前端技术栈与打包形态 | 引入 React/Vite 独立前端运行时依赖 | 零运行时第三方 npm 依赖（`dependencies: {}`），原生模块化 ES/DOM 组件 + 语义 CSS 变量挂载 | 对齐现有 DSH `0.3.x` 内部插件轻量分发约束（`.tgz` 体积控制在 `150KB` 内），避免供应链版本漂移；仅当未来视图复杂度超出单页工作台 3 倍以上时再评估编译期打包框架 |
| 子单发现与批量水合方式 | 在批量 `GET /issues.json?issue_id=...` 上依赖 `include=children` | 内存池 `parent.id` 反向索引 + 池外父单 `GET /issues.json?parent_id=<id>&status_id=*&include=relations` | Phase 0 实机探针证实 `GET /issues.json` 会静默忽略 `include=children`（`batchQueryHonorsIncludeChildren: false`），改用 `parent.id` 反向索引与定向 `parent_id` 查询可 100% 可靠还原父子拓扑 |
| 多人指派过滤口径 | 拉全表后仅按顶层 `assigned_to` 数组长度区分独担与协作 | 下推上游 `just_assigned_to_id=me`（`181` 单）与 `assigned_to_id=me`（`236` 单），并在 DTO 合并 `assigned_to` + `cf_106` | 实机探针证实顶层 `assigned_to` 恒为单对象，多人协作存储在 `cf_106`（`指派给(多人)`）；委托上游原生过滤器既精准又省去全项目千单扫描 |
| Kroki SVG 安全渲染 | 零依赖手写正则清洗内联 `<svg>` | 服务端校验 `image/svg+xml` 后转 `data:image/svg+xml;base64,...`，前端统一用 `<img>` 渲染 | 正则清洗 SVG 极易被 `<foreignObject>`、`onload`、`<animate>` 绕过触发存储型 XSS；浏览器对 `<img>` 内的 SVG 内核级禁用一切脚本与外部请求 |
| 只增工时防重策略 | 按 `(spent_on, issue_id, hours)` 无条件静默跳过 | `in_flight` 批次幂等锁 + `potentialDuplicates` 提示 + `forceCreate: true` 显式放行 | 无条件静默跳过会误杀研发同日同单“上午排查 1h + 下午单测 1h”的合法分段工时；双层机制同时防住超时重发双写与误点重复 |

## 9. 插件源码目录结构与清单契约 (Source Directory Structure)

### 9.1 `package.json` 关键声明

```json
{
  "name": "dsh-redmine",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.js",
  "engines": {
    "node": ">=22.12.0",
    "dsh": ">=0.3.0-rc.1 <0.3.1-0"
  },
  "dependencies": {},
  "peerDependencies": {
    "@deepseek-ai/cordis": "^4.2.0",
    "@deepseek-ai/schemastery": "^3.20.0"
  }
}
```

### 9.2 模块路径与职责划分表

| 模块路径 | 所属分层 | 核心职责与对外导出 |
| :--- | :--- | :--- |
| `src/index.ts` | 宿主入口 | Cordis 插件主入口：`name = 'dsh-redmine'`，按序初始化配置、适配器、领域护栏、投影、路由与工具，并在 `dispose` 时清理缓存与定时器 |
| `src/config.ts` | 宿主接入层 | 基于 `@deepseek-ai/schemastery` 定义 `RedminePluginConfig`，执行 `baseUrl` 尾部 `/redmine/` 规范化与 `krokiBaseUrl` 协议校验 |
| `src/types.ts` | 跨层契约 | 集中声明 `§7.1–§7.4` 所有 DTO、实机状态/活动常量枚举、错误码联合类型与内部领域接口 |
| `src/security.ts` | 宿主接入层 | `RouteSecurityGuard`：宿主会话鉴权检查、免密模式 `socket.remoteAddress` 回环与 `Host` 白名单校验、写接口 fail-closed 同源 `Origin` / `Sec-Fetch-Site` 或 `X-DSH-Redmine-Client: 1` 校验 |
| `src/projections.ts` | 宿主接入层 | `RedmineProjectionService`：封装 `await ctx.sessionProjections.register('redmineSession', ...)`，实现 `expectedRev` 乐观锁、切单自动暂停与三重守卫 `reset` |
| `src/routes.ts` | 宿主接入层 | 注册 13 条 `/api/redmine/*` HTTP 路由（JSON 写接口配置 `requestBody: 'buffered'` 及 `1MB` 上限，附件上传/下载走受控二进制通道）及静态前端资源路由 |
| `src/tools.ts` | 宿主接入层 | `RedmineToolBridge`：注册 5 个大模型工具，从 `toolCtx.session` 解析绑定单号并统一错误封装 |
| `src/domain/guardrail-service.ts` | 领域协调层 | 门面服务：聚合下属 4 个领域模块，对外向 `routes.ts` 与 `tools.ts` 提供同源业务方法 |
| `src/domain/hierarchy-aggregator.ts` | 领域协调层 | 有界父子森林构建（`visitedTreeIds` 防环、`parent.id` 池内反向索引 + `parent_id` 池外查询、`80` 单分块 `include=relations` 水合、`'blocked'` 归一与方向翻转、`isAccessible: false` 占位） |
| `src/domain/transition-validator.ts` | 领域协调层 | 实机 6 状态双语解析、`allowed_statuses` 读取与静态兜底、`expectedUpdatedOnUtc` 冲突拦截、按 `cf.id`（含 `cf_146`）的 `422` 必填诊断推导、写后 `GET` 状态生效验证与 `partiallyApplied` 判定 |
| `src/domain/timesheet-ledger.ts` | 领域协调层 | 纯算术 `UTC+8` 日期与工作日定额计算、实机 15 项活动字典、单用户互斥锁、`in_flight` 批次幂等表、四步提交流水线及 `user_id=me` 全量分页回查 |
| `src/domain/triage-note-store.ts` | 领域协调层 | `.changes/{id}/research.md` 读写前双向 `lstat`/`realpath` 防软链逃逸、临时文件 `rename` 原子写入与无工作区内存兜底 |
| `src/adapters/scutech-redmine-client.ts` | 协议适配层 | Node 原生 `fetch` 客户端：`limit=100` 自动翻页（空页早停）、`just_assigned_to_id=me` 与 `cf_106` 合并、`open` 版本筛选、`60s` 缓存与写穿失效、二进制附件上传与 `attachment+nosniff` 下载代理 |
| `src/adapters/textile-macro-codec.ts` | 协议适配层 | 128 位随机盐值 `OpaqueRegions` 双向保护、函数式替换还原、Markdown 转 Scutech Textile、Kroki `image/svg+xml` 校验与 Base64 数据 URI 封装 |
| `web/styles/tokens.css` | 双模展现层 | 深浅双主题 WCAG 2.1 AA 语义色彩令牌、`1120px` 自适应分栏布局、`any-pointer: coarse` 触控热区扩展与 `prefers-reduced-motion` 规则 |
| `web/core/overlay-stack.js` | 双模展现层 | 单层栈式 `Esc` 控制器、模态焦点环捕获与触发按钮焦点恢复、浮动菜单滚动/缩放自动收起、输入法 `isComposing`/`229` 统一守卫 |
| `web/views/workbench.js` | 双模展现层 | 顶栏活跃版本筛选与同源计数、4 列单行看板（含 `On Hold` 挂起态徽章与拖拽回滚）、列表、父子任务层级（`role="treegrid"` 方向键导航）及详情面板五大分栏 |
| `web/views/companion-bar.js` | 双模展现层 | DSH 会话顶部 `44px` 关联条、实时时钟校准计时器与快捷填报入口 |
| `scripts/probe-scutech-instance.mjs` | 工程脚本 | 自动脱敏的 Phase 0 实机只读探针脚本（已完成实机验证，支持 `--dsh-dir` 检查宿主包声明与 `--self-test` 离线自检） |
| `scripts/sync-dsh-version.mjs` | 工程脚本 | 对齐 `dsh-keystone` 习惯的上游 `@deepseek-ai/dsh` 版本兼容性自动巡检与回归验证脚本 |
| `test/**` | 自动化测试 | 基于 `node:test` + 本地 Mock Redmine/Kroki HTTP 服务器的单元、安全、并发与 Playwright 端到端无障碍测试集（兼容 Node `>=22.12.0`） |

## 10. 分阶段实施计划 (Phased Implementation Plan)

### Phase 0：实机环境只读探针验证（已完成 ✅ `2026-12-21`）

1. 已通过 `scripts/probe-scutech-instance.mjs` 完成实机只读探测并闭环校准：
   * 确认 `supportsAllowedStatuses: true`、实机 6 项英文状态（`1, 2, 3, 4, 5, 17`）及 `detailHasLockVersion: false`。
   * 确认 `serverNativelyHonorsUserIdMe: true`、列表直出 `spent_hours`、多人指派 `cf_106`、重开原因 `cf_146`、`75` 版本（`8 open`）及批量列表忽略 `include=children` 的行为边界。
   * **待联调小项**：进入 Phase 3 时在本地 DSH `0.3.0-rc.2` 仓库目录补跑一次 `--dsh-dir /path/to/dsh`（或直接对照宿主 `d.ts`）确认 `POST /api/redmine/uploads` 的 `20MB` 流式/缓冲路由声明参数。

### Phase 1：协议适配层与宏安全转译（1.5 天）

1. 实现 `ScutechRedmineClient`：封装带 `/redmine/` 尾部斜杠断言的 URL 构造器、通用 `paginateAll(limit=100, maxPages)` 分页器、`just_assigned_to_id=me` / `assigned_to_id=me` 与 `cf_106` 经办人合并、`open` 版本默认筛选、迭代单据池 `60s` 内存缓存及附件上传/下载安全头覆写代理。
2. 实现 `TextileMacroCodec`：移植并加固 128 位随机盐值 `OpaqueRegions`、函数替换器还原、`h1.`–`h4.` 空行补齐、`@term@` 行内代码转换及 Kroki `3000ms` / `2MB` / `image/svg+xml` Base64 数据 URI 代理。

### Phase 2：领域护栏与本地文件沙箱（2 天）

1. 实现 `HierarchyAggregator`：基于 `parent.id` 池内反向索引与定向 `parent_id` 查询构建有界无环森林、`80` 单分块 `status_id=*&include=relations` 水合、`'blocked' → 'blocked_by'` 先归一再翻转、`isAccessible: false` 占位及父子分支对比。
2. 实现 `TransitionValidator`：实机 6 状态中英双语解析、`expectedUpdatedOnUtc` 乐观并发检查、按 `cf.id`（含 `cf_146`）的 `422` 字段诊断与推导建议生成，以及 `PUT` 写后立即 `GET` 核验状态与 `partiallyApplied` 标记。
3. 实现 `TimesheetLedger`：确定性 `UTC+8` 日期算术、工作日定额与调休覆盖、实机 15 项活动字典、单用户异步互斥锁、带 `in_flight` Promise 的幂等账本及四步原子提交流水线。
4. 实现 `TriageNoteStore`：创建前与读取时双向 `lstat`/`realpath` 校验、`256KB` 限制、临时文件 `rename` 原子落盘与无工作区内存兜底。

### Phase 3：DSH `0.3.x` 宿主路由、投影与工具桥接（1.5 天）

1. 实现 `RouteSecurityGuard` 与 `src/routes.ts` 全部 13 条端点。
2. 实现 `RedmineProjectionService`（`ctx.sessionProjections.register`）与计时器乐观 `rev` 状态机。
3. 实现 `RedmineToolBridge` 5 个 Agent 工具并编写系统提示词上下文摘要模板。

### Phase 4：双模前端挂载与全链路验收（2 天）

1. 将已通过 `ui-ux-pro-max` 26 项审计与文案去黑话润色的 v3 界面拆分为 `web/` 模块，对齐实机 6 状态、8 个活跃版本筛选器、`cf_106` 多人协作展示与 15 项工时活动下拉框，接入 `/api/redmine/*` 客户端（统一注入 `X-DSH-Redmine-Client: 1` 头）与 `sessionProjections` 实时订阅。
2. 完成全套 `node:test` 后端契约测试与 Playwright 键盘/对比度/输入法自动化回归，在本地 Node `22.22.3` 与 DSH `0.3.0-rc.2` 打包 `dsh-redmine-0.1.0.tgz` 实机联调。

## 11. 自动化验证与测试矩阵 (Verification & Test Matrix)

> **测试请求头约定**：写路由接受合法的同源 `Origin` / `Sec-Fetch-Site` 或 `X-DSH-Redmine-Client: 1`。由于非浏览器 HTTP 客户端默认不发送 `Origin` / `Sec-Fetch-Site`，本仓库集成测试与命令行烟测写请求显式携带 `X-DSH-Redmine-Client: 1`；覆盖同源 `Origin` 路径的用例另行显式发送 `Origin: http://127.0.0.1:<port>`。

| 用例编号 | 覆盖不变量 / 模块 | 测试输入与故障注入构造 | 预期通过断言 |
| :--- | :--- | :--- | :--- |
| `T-01` | `INV-1` 子路径与凭证隔离 | `baseUrl` 传入无尾斜杠 `https://redmine.scutech.com/redmine`，发起列表、详情与附件下载请求；序列化全部响应 JSON | 上游实际请求路径必含 `/redmine/issues.json`（绝不退化为根路径 `/issues.json`）；任何响应体、错误栈与日志均不含 `apiKey` 子串 |
| `T-02` | `INV-1` CSRF 与 DNS Rebinding | 对 `POST /api/redmine/timesheet/commit` 分别发送：(a) 同时缺失 `Origin`、`Sec-Fetch-Site` 与 `X-DSH-Redmine-Client`；(b) `Origin: null`；(c) 免密模式下伪造 `Host: evil.com`；(d) 错配 `Origin: http://evil.example` + 客户端头 | 上述请求全部在进入领域层前被拒绝，返回 `403 CSRF_REJECTED` 或主机校验拒绝，上游零请求发出 |
| `T-03` | `INV-2` `236` 单分页与 `cf_106` 合并 | Mock Redmine 返回 `assigned_to_id=me` 共 `236` 单（3 页：`100+100+36`），含 `cf_106: ["42", "88"]` 多人指派与第 230 单 `cf_56 = "fix/cdp-tear"` | 客户端自动拉齐 3 页共 236 单，正确合并主经办人与 `cf_106` 协作成员，`q=cdp-tear` 命中第 230 单，顶栏 Tracker 计数 100% 一致 |
| `T-04` | `INV-5` 池外子单发现与关系方向翻转 | Mock 批量 `GET /issues.json` 忽略 `include=children`；单据 `#159762` 含池外 `Test` 子单及 `{ issue_id: 159724, issue_to_id: 159762, relation_type: "blocks" }` | `HierarchyAggregator` 通过 `parent_id=159762` 准确拉回池外子单；关系归一化为 `{ type: 'blocked_by', targetId: 159724 }` |
| `T-05` | `INV-5` 无权限节点与异常环路 | 构造 `A.parentId = B, B.parentId = A` 环路，以及跨项目 `403` 父单 `P`（批量 `issue_id` 响应中缺失 `P`） | 遍历在 `visitedTreeIds` 处立即终止无死循环；`P` 生成 `isAccessible: false` 占位，子单 `branchCheck.state === 'unknown'` |
| `T-06` | `G2` 双语流转、`cf_146` 尾随空格与 `204` 静默拒绝 | (a) Agent 传 `statusName: "已解决"` 解析至 `id: 3 (Resolved)`，重开单据触发缺 `cf_146` (`"Reopened 原因 "`) `422`；(b) 提交 `commentMd` + 无权限 `statusId: 5`，Mock 返回 `204` 但读回仍为 `id: 2` | (a) 正确映射 `id: 3`，按数值 `cfId: 146` 识别缺失项且输入框初始为空字符串；(b) 返回 `409 WORKFLOW_TRANSITION_DENIED` 且 `partiallyApplied === true` |
| `T-07` | `F3` 无 `lock_version` 乐观并发保护 | 提交 `PUT /api/redmine/issues/159724` 携带旧的 `expectedUpdatedOnUtc`，而远端 `updated_on` 已推进 | 拒绝发送上游 `PUT`，返回 `409 STALE_ISSUE` 与最新单据详情，前端保留未发送的评论草稿 |
| `T-08` | `INV-4` `small-icu` 日期算术与跨用户隔离 | 在 `LC_ALL=C` / `small-icu` 环境构造 UTC `2026-12-20T18:30:00Z`（上海次日 `02:30`）；Mock `#157040` 返回混杂他人记录的分页工时 | 日期精确算得 `'2026-12-21'`（绝不出现 `'12/21/2026'`）；二次过滤 `user.id === currentUser.id` 后本人当日工时零他人污染 |
| `T-09` | `INV-4` 并发飞行锁与分段合法工时 | (a) 同一 `(batchIdempotencyKey, clientEntryId)` 并发发出 2 个请求；(b) 新批次对同日同单再提交第二段 `1.0h`（首次不传 `forceCreate`，二次传 `forceCreate: true`） | (a) 命中 `in_flight` Promise，上游仅收到 1 次 `POST`；(b) 首次返回 `potentialDuplicates` 不误删，传 `forceCreate: true` 后成功创建第二笔并回查总计 `+2.0h` |
| `T-10` | `INV-4` 部分失败与超额排除重试项 | 批次含 2 笔（第 1 笔已命中重试幂等缓存 `4.0h`，第 2 笔新增 `2.0h`，当日已填 `5.5h`，定额 `8.0h`）；再模拟第 2 笔网络超时 | 定额预检排除已落库的第 1 笔（`5.5 + 2.0 = 7.5 <= 8.0` 不误报 `409`）；超时后前端仅移除第 1 笔，第 2 笔按 `clientEntryId` 留在待提交列表 |
| `T-11` | `INV-6` 计时器零时长与清零竞态 | (a) `accumulatedSec = 0` 时请求折算；(b) 标签页 1 提交工时期间，标签页 2 恢复计时推进了 `rev`，随后标签页 1 调用 `timerAction: 'reset'` | (a) 早退拦截不生成 `0.5h`；(b) `reset` 因 `expectedRev` 不匹配与 `running === true` 返回 `409 STALE_PROJECTION_REV`，新计时零丢失 |
| `T-12` | `B4` `OpaqueRegions` 特殊符与 Kroki XSS | Markdown 代码块内含 C++/Shell 字符串 `$$`、`$&`、`$'`; Kroki Mock 返回内含 `<script>alert(1)</script>` 的 SVG 及 `text/html` 错误页 | 转译后 `$$` / `$&` 原样保留零损坏；合法 SVG 仅以 `<img src="data:image/svg+xml;base64,...">` 渲染零脚本执行；`text/html` 自动降级为 Mermaid 源码块 |
| `T-13` | `A4` 排查笔记软链逃逸与原子写 | 在工作区预先将 `.changes` 或 `.changes/159724/research.md` 软链指向 `/etc/passwd` 或工作区外目录，分别调用 `GET` 与 `PUT triage-note` | 在 `mkdir` 与文件打开前即被 `lstat`/`realpath` 拦截返回 `403`，外部文件零触碰；正常路径下并发写入不产生半截损坏文件 |
| `T-14` | `INV-1` 私有附件下载沙箱头 | 请求 `GET /api/redmine/attachments/99` 下载一个伪装成 `.html` 或 `.svg` 的单据附件 | 响应头必含 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: sandbox` |
| `T-15` | `INV-3 / INV-6` 键盘焦点栈与草稿隔离 | Playwright 打开详情面板 → 打开必填弹窗 → 打开下拉菜单，连按 3 次 `Esc`；在 `#159724` 写草稿后切到 `#159700` 再切回 | 3 次 `Esc` 严格按“菜单 → 弹窗 → 详情面板”逐层关闭并恢复触发按钮焦点；`#159724` 草稿独立保留，未串入 `#159700` |
| `T-16` | `G5` 中文输入法与双主题对比度 | Playwright 模拟聊天框与搜索框 `compositionstart` 期按 `Enter` / `Esc`（`isComposing: true`）；扫描深浅双主题全部可见文本与输入边框对比度 | 输入法选词期不误发消息、不误关弹窗；深浅主题全部文本对比度 `>= 4.5:1`，输入框边框 `>= 3.0:1` |
| `T-35` | `INV-1` 写请求 CSRF 矩阵与前端写头审计 | 覆盖无 `Origin`/`Sec-Fetch-Site` + `X-DSH-Redmine-Client: 1`、全缺失、`cross-site`/`same-site`、错配/非法 `Origin`、`X-Forwarded-Proto` HTTPS 反代、非回环 `Host`、重复头与非法客户端头；并审计 `RedmineWorkbenchApiClient` 全部写方法 | 合法客户端头在回环 Host 下放行；危险场景均 `403`/`400` 拒绝；所有前端写请求携带 `X-DSH-Redmine-Client: 1`，JSON 写请求携带 `Content-Type: application/json` |
| `T-36` | `INV-1` 绑定单据端到端写 | 真实 HTTP 服务下模拟缺失 `Origin` / `Sec-Fetch-Site`，先无客户端头再仅带 `X-DSH-Redmine-Client: 1` 调用 `PUT /api/redmine/sessions/:id/binding` | 无证明请求 `403 CSRF_REJECTED`；仅带客户端头的绑定写请求 `200` 且投影 `rev` 与 `boundIssue.id` 正确推进 |
