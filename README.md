# dsh-redmine

面向 DeepSeek Harness（`@deepseek-ai/dsh` `0.3.x`）的**通用 Redmine 工作台、自定义 Profile 护栏与对话 Agent 工具插件**，零运行时依赖，开箱支持标准 Redmine 4.2–6.x（含子路径反代部署与非管理员账号），同时可通过外部 Profile JSON（`schemaVersion: 2`）完整映射自定义字段、工作流必填规则与子任务模板。

A zero-runtime-dependency DeepSeek Harness (`0.3.x`) plugin integrating a generic Redmine workbench, right-sidebar issue drawer, official Forge GitLab MR interop, session companion bar (`SessionProjection`), customizable `schemaVersion: 2` Profile engine, KV-cache-friendly safe context injection, and nine guarded conversational agent tools on top of a server-side security perimeter.

## 核心能力

- **零配置通用内核 + 自定义 Profile（`schemaVersion: 2`）**：
  - 项目级动态发现 `GET /projects/:id.json?include=trackers,time_entry_activities,enabled_modules,issue_custom_fields` 与单据级 `allowed_statuses`（严格区分 Redmine 5.0+ 空数组与低版本缺失）；
  - 未配置自定义 Profile 时以标准 Redmine 模式开箱运行，首启通过 `GET /projects.json` 选择目标项目，未映射的可选能力与被禁用的模块（如 `time_tracking`）优雅隐藏；
  - 支持环境变量 `DSH_REDMINE_PROFILE_PATH` 只读锁定（文件缺失或校验失败时 fail-closed 阻断写操作）与设置页本地 Profile 导入导出；
  - 内置两级防跨实例误写守卫：`instanceBaseUrl`（含子路径反代）失配硬阻断，`fieldMeta[].expectedName`（含 `expectedAliases[]`）名称漂移触发告警与会话级临时确认。
- **读写分离双格式渲染 + IANA 时区**：
  - 读路径支持 `textFormatting: 'auto' | 'textile' | 'markdown'`（Markdown 限定复用现有安全 DOM 与同源图片代理的 CommonMark 核心子集，禁止原始 HTML 透传与危险协议 URL）；
  - 写路径严禁按单条正文嗅探，仅按显式 Profile/设置格式化，`auto` 模式下输出双格式兼容纯文本并提示显式配置；
  - 全链路采用可配置 IANA 时区（基于标准 `Intl.DateTimeFormat`，默认系统/浏览器时区）。
- **独立与嵌入式工作台（`/redmine-workbench`）**：纯 ESM 与语义化 CSS Token（Light/Dark 双主题、无原生 HTML select、统一 `Escape` 浮层栈），提供看板/列表/任务层级树、多选状态筛选、详情抽屉与本地排查草稿、带乐观并发校验的状态流转、每日工时账本与图片灯箱。
- **右侧轻抽屉、会话伴随栏与官方 Forge 桥接**：通过 `ctx.sessionProjections.register('redmineSession', ...)` 同步聚焦单据与会话计时器，并零依赖桥接 DSH 官方 GitLab MR 评审视图。
- **九个对话式 Agent 工具与非阻塞安全上下文注入（`src/tools.js`、`src/context-injector.js`）**：提供只读单据检索、关联 MR 摘要、本地排查笔记摘要与只读评论草稿、单据详情读取、状态/自定义字段更新、评论发表、通用子单创建与单笔工时登记；并通过 DSH `ctx.systemPrompt.context`（turn-level append-only 用户态快照）按绑定单据快照安全注入 ≤ 2 KB UTF-8 精简摘要，不阻断 LLM 请求、不击穿 KV Cache。

## 使用入口

### 1. 界面入口

| 入口 | 位置 / 路径 | 用途 |
| :--- | :--- | :--- |
| **左侧栏与主工作台** | DSH 左侧栏 **Redmine**（`sidebar.panellist` + `main` 槽位） | 在 DSH Desktop 与 Web 内直接打开完整工作台，支持首启选项目、队列分诊、详情与排查笔记、状态流转、任务层级树与每日工时 |
| **右侧轻抽屉与会话伴随栏** | 右侧栏 `dsh-redmine/issue-drawer` 与会话视图行 **Redmine** 页签 | 与当前会话 `sessionId` 自动联动，查看关联单据、关联 GitLab MR、计时器与快捷状态/工时操作 |
| **原生设置页** | DSH **设置 → Redmine 工作台**（`settings.section` 槽位） | 可视化配置 `baseUrl`、`apiKey`（存入 `~/.dsh/.credentials.yaml`）、默认项目、正文格式、IANA 时区、Profile 导入导出与在线更新 |
| **独立网页入口** | `/redmine-workbench/`（无尾斜杠自动 `302` 重定向） | 浏览器直访的独立工作台入口 |

### 2. Agent 工具

| 工具名 | 类型 | 职责 |
| :--- | :--- | :--- |
| `redmine_search_issues` | 只读 | 按关键词、状态、版本、指派人与可选 `project` 检索精简摘要；`matchScope: "subject"` 直连 `/issues.json`，`matchScope: "all"` 采用两段式有界 `/search.json`（≤ 50 候选）+ 批量回查并如实标明截断 |
| `redmine_get_linked_mrs` | 只读 | 复用 `RedmineForgeBridge` 查询关联 GitLab MR 的 CI、评审结论与未决讨论数；未启用 Forge 时返回结构化不可用状态而非报错 |
| `redmine_triage_note` | 只读 | 严格绑定调用会话 `ctx.workingDirectory`，安全读取 `.changes/<issueId>/research.md` 并生成结构化摘要与按实例格式转换的只读评论草稿（绝不直接写 Redmine） |
| `redmine_get_issue_context` | 只读 | 读取当前绑定或指定单据的完整详情、父子任务层级、阻塞关系、关联 Wiki 与本地排查笔记 |
| `redmine_update_issue` | 写操作 | 更新单据状态（支持中英文状态名）或自定义字段，执行 Profile 护栏、并发校验、必填项诊断与写后状态/只读字段核查 |
| `redmine_add_comment` | 写操作 | 按显式实例格式（Textile / Markdown / 纯文本安全回退）发表单据评论 |
| `redmine_create_subissue` | 写操作 | 在父任务下按 Profile `subissueTemplates` 指定模板 key 或显式 `trackerId` 创建子单并校验必填字段与 Profile 写护栏 |
| `redmine_create_test_subissue` | 写操作（已弃用） | `0.2.x` 保留的兼容封装，内部委托 `redmine_create_subissue`（`templateKey: "test"`）；新调用请优先使用 `redmine_create_subissue` |
| `redmine_log_time` | 写操作 | 登记单笔工时（只增不改删），带 `time_tracking` 模块校验、重复检测、每日定额预检与写后回查 |

### 2.1 非阻塞、KV-Cache 友好的安全上下文注入与信任边界

- 启用 `contextInjectionEnabled`（默认 `true`）时，插件优先通过 DSH `ctx.systemPrompt.context`（`RuntimeContextProjection` turn-level append-only 用户态快照；低版本宿主回退为按会话作用域的 `systemPrompt.section`）注入当前会话绑定工单的精简只读摘要（单号、实例/项目、标题、状态、指派人、分支、更新时间）。
- **零阻塞与 KV-Cache 保护**：注入逻辑只同步读取本地 `redmineSession` 投影快照，绝不在 LLM 请求前调用 Redmine API，也不内联高频变动的 `.changes/` 笔记或完整评论；同一快照跨轮输出逐字节一致，未变化时零重复追加。
- **体积与信任边界**：所有来自 Redmine 的外部字段（含自动注入摘要、`redmine_search_issues` 与 `redmine_get_linked_mrs` 返回文本）均剥离控制字符/双向上下文控制符、清洗伪闭合标签并按 UTF-8 码点截断，外层 `<redmine_untrusted_data source="...">...</redmine_untrusted_data>` 定界符始终完整且总长 ≤ `contextInjectionMaxBytes`（默认/硬上限 `2048` 字节）。**防越权写边界声明**：Redmine 写工具由明确确认门禁与服务端护栏提供决定性硬防线；对同会话内其他 DSH 工具（如终端执行/文件写入），定界符仅属防提示词注入的软护栏。

### 3. HTTP 接口

服务端注册以下 `/api/redmine/*` 路由（见 [src/routes.js](src/routes.js)）；所有写请求均受 CSRF 与 Host 门禁保护：

| 方法与路径 | 用途 |
| :--- | :--- |
| `GET /api/redmine/bootstrap` | 获取当前用户、项目发现元数据（trackers/activities/enabledModules）、状态字典、Profile 守卫与引导状态（不返回 `apiKey`） |
| `GET /api/redmine/projects` | 列出当前账号可访问的 Redmine 项目（用于首启与设置页项目选择器） |
| `GET /api/redmine/profile` | 获取当前生效的 Profile、来源锁定状态与两级防漂移守卫状态 |
| `POST /api/redmine/profile/reload` | 手动重新加载 `DSH_REDMINE_PROFILE_PATH` 指定的本地 Profile 文件 |
| `POST /api/redmine/profile/acknowledge-drift` | 确认本内存会话继续使用存在字段名漂移的 Profile（不回写只读 Profile） |
| `GET /api/redmine/issues` | 分页拉取并过滤工单队列（范围、状态、版本与关键词） |
| `GET` / `PUT /api/redmine/issues/:id` | 获取工单详情（含单据级 `allowed_statuses`）或执行带并发校验与 Profile 护栏的更新 |
| `POST /api/redmine/issues/:id/test-subissue` | 按 Profile 子单模板或显式参数创建子任务 |
| `GET` / `PUT /api/redmine/issues/:id/triage-note` | 读取或保存本地未提交排查笔记 |
| `POST /api/redmine/uploads` / `GET /api/redmine/attachments/:id` | 二进制流式上传与同源沙箱附件下载代理 |
| `POST /api/redmine/preview` | 按当前格式预览 Markdown / Textile / 图表宏为安全 HTML |
| `GET /api/redmine/timesheet` / `POST /api/redmine/timesheet/commit` | 按配置的 IANA 时区查询并幂等批量提交个人工时 |
| `GET /api/redmine/timesheet/reconcile` | 严格只读的个人周期工时对账（显式 `user_id` 过滤、自动翻页突破 100 条、原样 `spent_on` 日历分桶、多项目聚合与漏填/异常标注） |
| `GET /api/redmine/timesheet/report` | 只读导出 Markdown / CSV（含公式注入中和）/ JSON 周报草稿（支持 `?download=1`，不修改既有工时、不自动外发） |
| `GET` / `PUT /api/redmine/sessions/:sid/binding` | 读取或更新指定 DSH 会话的工单绑定与计时器投影 |
| `GET /api/redmine/activity-digest` | 单飞合并、45 秒缓存的新动态增量摘要 |
| `GET` / `PUT` / `DELETE /api/redmine/credentials` | 管理本机 DSH 原生凭据存储（`dsh-redmine/default`） |
| `GET` / `POST /api/redmine/update` | 检查并应用来自 `catwithoutear/dsh-plugins` 的在线更新 |
| `GET /api/redmine/issues/:id/linked-mrs` / `POST /api/redmine/sessions/:sid/track-mr` | 关联 GitLab MR 发现与会话跟踪 |
| `GET /api/redmine/sessions/:sid/branch-recommend` | 基于调用会话 `ctx.workingDirectory` 的本地 Git 分支推荐单据（非 filterable 字段限定 ≤ 100 条有界扫描） |
| `POST /api/redmine/issues/:id/closeout/draft` / `execute` | 草拟并执行带客户端预检、水位采集与持久化账本的 2 步安全结单动作包 |
| `POST /api/redmine/closeout/:operationId/abandon` | 放弃未完成结单（存在遗留工时时显式提示 `time_entry_id` 并提供二次确认补偿删除） |
| `GET` / `DELETE /api/redmine/closeout/ledger` | 查看或手工清理持久化结单账本（存放在独立本地状态目录 `<DSH_HOME>/dsh-redmine/closeout-ledger.json`） |

## 安装与配置

### 兼容性要求

- **Node.js**：`>= 22.12.0`（自动化验证覆盖 Node `22` 与 `24`；DSH `0.3.x` 宿主运行时推荐 Node `24.22.3+`）
- **DeepSeek Harness**：`@deepseek-ai/dsh` `>=0.3.0-rc.1 <0.3.1-0`（可选 peer：`@deepseek-ai/cordis ^4.2.0`、`@deepseek-ai/schemastery ^3.20.0`）
- **零运行时依赖**：`package.json` 保持 `"dependencies": {}` 与 `"private": true`，不发布至公共 npm registry，通过 `.tgz` 归档分发

### 安装方式

可从 [GitHub Releases](https://github.com/catwithoutear/dsh-redmine/releases) 下载对应版本的 `dsh-redmine-<version>.tgz`（附带 `SHA256SUMS` 与 `MEMBERS.txt`），或在源码目录本地打包安装：

```bash
# 1. 运行静态门禁、脱敏检查与单元测试
npm run check:dsh
npm run check:sanitized
npm test

# 2. 生成离线安装包 dsh-redmine-<version>.tgz
npm pack --ignore-scripts

# 3. 通过 DSH 插件管理安装至 web profile（不要手工修改 ~/.dsh 配置）
dsh plugin --profile web add ./dsh-redmine-0.2.7.tgz
```

### 配置项（Config `schemaVersion: 2`）

旧版 `v0.2.0`–`v0.2.2` 的配置在读取时通过 `migrateConfigV1ToV2` 自动兼容迁移，已保存的 `ctx.credentials` 与 `baseUrl` 保持有效。

| `ctx.config` 键 | 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `baseUrl` | `REDMINE_BASE_URL` | *（空，必填）* | Redmine 基地址（如 `https://redmine.example.com/` 或 `https://redmine.example.com/redmine/`），自动补齐尾斜杠保留子路径 |
| `apiKey` | `REDMINE_API_KEY` | *（优先存 DSH 凭据存储）* | Redmine REST API 密钥，仅驻留服务端内存，绝不序列化输出 |
| `defaultProjectId` | — | `0` | 默认项目数字 ID（`0` 表示首启通过项目选择器选定） |
| `defaultProjectKey` | — | `""` | 默认项目标识（identifier，可选） |
| `textFormatting` | — | `"auto"` | 正文格式：`auto`（自动读取/纯文本安全写入）、`textile` 或 `markdown` |
| `timezone` | — | `""`（系统时区） | IANA 时区（如 `Asia/Shanghai`、`UTC`、`America/Los_Angeles`） |
| `profile` | `DSH_REDMINE_PROFILE_PATH` | `null`（标准 Redmine） | 自定义 `schemaVersion: 2` Profile JSON；设置环境变量时进入只读锁定模式 |
| `defaultQaAssigneeId` | — | `0` | 创建子任务时的可选默认指派人 ID |
| `allowInsecureTls` | `REDMINE_NO_SSL_VERIFY` | `false` | 默认严格校验 TLS；仅隔离自签名环境可设为 `true` |
| `krokiBaseUrl` | `REDMINE_KROKI_BASE_URL` | *（空，默认禁用）* | 可选私有 Kroki 地址；未配置时不向外部发起图表请求 |
| `defaultGitlabRepoUrl` | — | `""` | 可选：无 Git 工作区会话下按分支字段反查 MR 的默认 GitLab 仓库地址（如 `https://gitlab.example.com/group/project`） |
| `contextInjectionEnabled` | — | `true` | 是否向绑定工单的会话自动注入精简只读上下文摘要（KV-Cache 友好、零网络阻塞） |
| `contextInjectionMaxBytes` | — | `2048` | 自动注入绑定工单摘要的 UTF-8 字节上限（`512`–`2048` 字节） |
| `cacheTtlMs` | — | `60000` | 服务端单据池内存缓存时长（毫秒） |
| `dailyQuota` | — | `8.0 / 8.0 / 0.0` | 每日工时定额（`monToThuHours` / `fridayHours` / `weekendHours` / `quotaOverrides`） |

## 通用实例探针与生成自定义 Profile

如需针对目标 Redmine 实例（含非管理员账号）执行只读能力探测并生成 `schemaVersion: 2` Profile JSON（仅发 `GET` 请求，支持 `--redact` 脱敏）：

```bash
REDMINE_BASE_URL="https://redmine.example.com/" \
REDMINE_API_KEY="<your-key>" \
node scripts/probe-redmine-instance.mjs --project <project-id-or-key> --emit-profile --redact
```

生成的 Profile JSON 可在 **设置 → Redmine 工作台** 中直接导入，或保存至本地未入库文件并通过 `DSH_REDMINE_PROFILE_PATH=/path/to/profile.json` 锁定加载。

## 安全与协议保证

- **凭据隔离与重定向擦除**：`X-Redmine-API-Key` 仅由 `src/adapters/redmine-client.js` 在服务端附加；上游重定向采用严格拦截，绝不跨源泄漏鉴权头。
- **Fail-Closed 访问与 CSRF 门禁**：未通过宿主会话鉴权时仅允许本机回环连接且严格校验 `Host`；浏览器写请求统一携带 `X-DSH-Redmine-Client: 1`；服务端校验同源 `Origin`（兼容 HTTPS 反向代理 `X-Forwarded-Proto`）与 `Sec-Fetch-Site`（仅限 `same-origin`/`none`），无头载体场景由 `X-DSH-Redmine-Client: 1` 作为 CSRF 证明放行，两者皆缺返回 `403 CSRF_REJECTED`。
- **附件与富文本零 XSS**：附件代理校验来源域名（可选升级同主机反代 `http:`→`https:` 并对齐端口）并强制 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox`；Textile 与 CommonMark 渲染均禁用原始 HTML 透传、强制链接/图片 `http:`/`https:` 协议白名单，Kroki SVG 净化后仅以 `data:image/svg+xml;base64,...` 写入 `<img>`。
- **客户端写前 CAS 乐观并发**：状态流转与字段更新前重读单据详情并比对 `updated_on`，写后回读校验目标状态与只读字段是否实际持久化。

## 开发与验证

```bash
npm run build:client                 # 纯 Node 零依赖构建 client.js
npm run check:dsh                    # 静态门禁（private:true、零依赖、有界 engines.dsh、client.js 新鲜度、UI 卫生）
npm run check:sanitized              # 分层去硬编码与公开脱敏门禁
npm run probe:self-test              # 通用只读探针离线自检
npm test                             # 全量 node:test 单元测试与回归套件
npm run test:e2e                     # 无头 Chromium 双模式 E2E 验证（零配置首启 + 自定义 Profile）
npm pack --dry-run --ignore-scripts  # 核对发行归档文件白名单
git diff --check                     # 空白字符与行尾检查
```

## 发布与文档导航

- **发布机制**：不向公共 npm 发布；合并 PR 至 `main` 后，推送带三段式说明的附注标签 `vX.Y.Z`，由 [.github/workflows/release.yml](.github/workflows/release.yml) 自动构建并上传 `dsh-redmine-X.Y.Z.tgz`、`SHA256SUMS` 与 `MEMBERS.txt` 至 GitHub Release。
- **核心文档**：[版本记录](CHANGELOG.md) | [架构设计规范](docs/design-spec.md) | [交互原型](docs/interactive-prototype.html) | [贡献与代理约定](AGENTS.md) | [工程规范目录](.rules/)
