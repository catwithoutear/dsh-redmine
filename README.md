# dsh-redmine

面向 DeepSeek Harness（`@deepseek-ai/dsh` `0.3.x`）的 Redmine 工作台与 Agent 工具插件，针对 Scutech DBackup（`dbackup2`, `project_id=13`）的工单、层级任务、提测与每日工时流程提供统一服务端代理、协议防呆护栏与会话级上下文联动。

A zero-runtime-dependency DeepSeek Harness (`0.3.x`) plugin integrating a standalone Redmine workbench, a session-bound companion bar (`SessionProjection`), and five guarded conversational agent tools on top of a server-side security perimeter.

## 核心能力

- **独立工作台（`/redmine-workbench`）**：纯 ESM 与语义化 CSS Token（Light/Dark 双主题、无原生 `<select>`、统一 `Escape` 浮层栈），提供主责队列（`just_assigned_to_me`）与多人协作队列（`cf_106`）分诊、工单详情与本地排查草稿、带并发校验的状态流转、父子/关联任务层级树（含自身工时与子树汇总对比）以及按 `UTC+8` 口径计算的每日工时账本。
- **会话伴随栏（`web/views/companion-bar.js`）**：通过 `ctx.sessionProjections.register('redmineSession', ...)` 将当前聚焦单据、关联任务组与会话计时器同步至 DSH 对话视图，支持单据切换自动暂停与累计时长折算待提交工时。
- **五个对话式 Agent 工具（`src/tools.js`）**：向对话代理开放单据上下文读取、状态/自定义字段更新、Textile 评论发表、提测子任务创建与单笔工时登记，全部复用服务端防呆与并发校验。
- **协议与业务护栏**：
  - 严格保留 `/redmine/` 子路径（相对路径拼接，避免 `new URL('/...')` 丢路径）；
  - 针对上游详情接口不返回 `lock_version` 的特性，写前强制重读并比对 `updated_on` 与结构指纹，并发冲突时返回 `409` 与最新快照；
  - 区分主责与 `cf_106` 多人协作身份，识别终态重开所需的 `cf_146`（`"Reopened 原因 "`）必填规则，过滤活跃 `open` 版本同时保留历史归档版本；
  - 拦截容器单直接登记无归属工时，提供基于 `Asia/Shanghai` (`UTC+8`) 的每日工时定额预检（默认周一至周四 `8.0h`、周五 `6.0h`、周末 `0.0h`，可按日覆盖）与同日同额幂等防重。
- **服务端安全边界**：`X-Redmine-API-Key` 仅驻留 Node 进程内存、绝不向前端或会话投影回显，跨域重定向自动剥离鉴权头；写接口强制同源 CSRF 与 Host 校验；附件下载代理强制沙箱响应头；PlantUML/Graphviz 仅在显式配置私有 `krokiBaseUrl` 时启用并以净化后的 Base64 SVG `<img>` 渲染。

## 使用入口

### 1. 界面入口

| 入口 | 位置 / 路径 | 用途 |
| :--- | :--- | :--- |
| **左侧栏与主工作台** | DSH 左侧栏 **Redmine**（`sidebar.panellist` + `main` 槽位） | 在 DSH Desktop 与 Web 内直接打开完整工作台，支持队列分诊、详情与本地排查笔记、状态流转、任务层级树、提测子任务与每日工时 |
| **会话内页签与伴随栏** | 会话视图行 **Redmine** 页签（`conversation.view` 槽位） | 与当前会话 `sessionId` 自动联动，顶部展示会话关联任务伴随栏与计时器，下方直接操作工作台 |
| **原生设置页** | DSH **设置 → Redmine 工作台**（`settings.section` 槽位） | 可视化配置 `baseUrl`、`apiKey`（掩码输入）、默认项目、测试负责人、Kroki、TLS 与每日工时定额，全部实时生效并支持「测试连接」 |
| **独立网页入口** | `/redmine-workbench/`（无尾斜杠自动 `302` 重定向） | 浏览器直访的独立工作台入口 |

### 2. Agent 工具

| 工具名 | 类型 | 职责 |
| :--- | :--- | :--- |
| `redmine_get_issue_context` | 只读 | 读取当前绑定或指定单据的完整详情、父子任务层级、阻塞关系、关联 Wiki 与本地排查笔记 |
| `redmine_update_issue` | 写操作 | 更新单据状态（支持中英文状态名）或自定义字段，执行写前并发校验、必填项诊断与写后状态核查 |
| `redmine_add_comment` | 写操作 | 将 Markdown 排查结论安全转译为 Textile（保护代码块与宏）并发表为单据评论 |
| `redmine_create_test_subissue` | 写操作 | 在父任务下创建 `Test (id=5)` 提测子任务，强校验分支名称（`cf_56`）与测试任务类型（`cf_127`） |
| `redmine_log_time` | 写操作 | 登记单笔工时（只增不改删），带容器单拦截、重复检测、每日定额预检与写后当日总工时回查 |

### 3. HTTP 接口

服务端注册以下 `/api/redmine/*` 路由（见 [src/routes.js](src/routes.js)）；所有写请求均受 CSRF 与 Host 门禁保护：

| 方法与路径 | 用途 |
| :--- | :--- |
| `GET /api/redmine/bootstrap` | 获取当前用户、状态/活动字典、活跃版本与初始配置摘要（不返回 `apiKey`） |
| `GET /api/redmine/issues` | 分页拉取并过滤工单队列（主责、多人协作、状态、版本、分支与关键词） |
| `GET /api/redmine/issues/:id` | 获取工单详情、允许流转状态、层级/关联信息、批注与并发指纹 |
| `PUT /api/redmine/issues/:id` | 执行带乐观并发校验的工单状态、字段与评论更新 |
| `POST /api/redmine/issues/:id/test-subissue` | 创建关联提测子任务 |
| `GET` / `PUT /api/redmine/issues/:id/triage-note` | 读取或保存本地未提交排查笔记（不污染线上 Redmine Journal） |
| `POST /api/redmine/uploads` | 二进制流式上传附件至上游 Redmine（`application/octet-stream`） |
| `GET /api/redmine/attachments/:id` | 经归属与域名校验的附件安全下载代理（`attachment` + `nosniff` + `CSP: sandbox`） |
| `POST /api/redmine/preview` | 将 Markdown / Textile / 图表宏预览为安全 HTML |
| `GET /api/redmine/timesheet` | 查询指定 `UTC+8` 日期窗口的个人工时流水与每日定额缺口 |
| `POST /api/redmine/timesheet/commit` | 批量校验并提交工时记录（幂等保护、容器单拦截与部分失败保留） |
| `GET` / `PUT /api/redmine/sessions/:sid/binding` | 读取或更新指定 DSH 会话的工单绑定与计时器投影（带 `rev` 并发保护） |

## 安装与配置

### 兼容性要求

- **Node.js**：`>= 22.12.0`（自动化验证覆盖 Node `22` 与 `24`；DSH `0.3.x` 宿主运行时推荐 Node `24.22.3+`）
- **DeepSeek Harness**：`@deepseek-ai/dsh` `>=0.3.0-rc.1 <0.3.1-0`（可选 peer：`@deepseek-ai/cordis ^4.2.0`、`@deepseek-ai/schemastery ^3.20.0`）
- **零运行时依赖**：`package.json` 保持 `"dependencies": {}` 与 `"private": true`，不发布至 npm registry，通过 `.tgz` 归档分发

### 安装方式

可从 [GitHub Releases](https://github.com/catwithoutear/dsh-redmine/releases) 下载对应版本的 `dsh-redmine-<version>.tgz`（附带 `SHA256SUMS` 与 `MEMBERS.txt` 校验清单），或在源码目录本地打包安装：

```bash
# 1. 运行静态门禁与单元测试
npm run check:dsh
npm test

# 2. 生成离线安装包 dsh-redmine-<version>.tgz
npm pack --ignore-scripts

# 3. 通过 DSH 插件管理安装至 web profile（不要手工修改 ~/.dsh 配置）
dsh plugin --profile web add ./dsh-redmine-0.1.0.tgz
```

### 配置项

安装后无需重启 DSH，可在 **设置 → Redmine 工作台** 直接可视化配置并点击「测试连接」验证；未配置 `apiKey` 时插件同样正常激活并在工作台引导前往设置。配置按 **设置页（`ctx.config` volatile 字段）→ 进程环境变量（`process.env`，参见 [.env.example](.env.example)）** 顺序读取：

| `ctx.config` 键 | 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `baseUrl` | `REDMINE_BASE_URL` | `https://redmine.scutech.com/redmine/` | Redmine 基地址，自动补齐尾斜杠以保留 `/redmine/` 子路径 |
| `apiKey` | `REDMINE_API_KEY` | *（必填）* | Redmine REST API 密钥，仅保存在服务端内存，绝不序列化输出 |
| `defaultProjectId` | — | `13` | 默认项目数字 ID |
| `defaultProjectKey` | — | `dbackup2` | 默认项目标识 |
| `defaultQaAssigneeId` | — | *（可选）* | 提测子任务默认测试负责人 ID |
| `allowInsecureTls` | `REDMINE_NO_SSL_VERIFY` | `false` | 默认严格校验 TLS；仅隔离自签名环境可设为 `true` |
| `krokiBaseUrl` | `REDMINE_KROKI_BASE_URL` | *（空，默认禁用）* | 可选私有 Kroki 地址；未配置时不向外部发起图表请求 |
| `cacheTtlMs` | — | `60000` | 服务端迭代单据池内存缓存时长（毫秒） |
| `dailyQuota` | — | `8.0 / 6.0 / 0.0` | 每日工时定额（`monToThuHours` / `fridayHours` / `weekendHours` / `quotaOverrides`） |

启动 DSH 后，通过 `http://127.0.0.1:<dsh-port>/redmine-workbench` 访问独立工作台。

## 安全与协议保证

- **凭据隔离与重定向擦除**：`X-Redmine-API-Key` 仅由 `src/adapters/scutech-redmine-client.js` 在服务端附加；上游重定向采用手动处理，跨源跳转时立即剥离 `X-Redmine-API-Key`、`Authorization` 与 `Cookie`。
- **Fail-Closed 访问与 CSRF 门禁**：未通过宿主会话鉴权时仅允许本机回环连接且严格校验 `Host`（防止 DNS Rebinding）；浏览器写请求统一携带 `X-DSH-Redmine-Client: 1`；服务端若收到 `Origin` 必须与当前 `Host` 同源（兼容 HTTPS 反向代理 `X-Forwarded-Proto`），若收到 `Sec-Fetch-Site` 仅允许 `same-origin` / `none`；`Origin` 与 `Sec-Fetch-Site` 同时缺失（或 `Sec-Fetch-Site: none` 且无 `Origin`）时由 `X-DSH-Redmine-Client: 1` 作为 CSRF 证明放行，两者皆缺返回 `403 CSRF_REJECTED`。
- **附件与图表零 XSS**：附件代理校验来源域名并强制 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox`；Kroki 返回的 SVG 剥离 `<script>`、`<foreignObject>` 与事件属性后仅以 `data:image/svg+xml;base64,...` 写入 `<img>`。
- **无 `lock_version` 乐观并发**：状态流转与字段更新前重读单据详情并核对 `updated_on` 与结构指纹；会话绑定更新采用单调递增 `rev` 防并发覆盖。

## 开发与验证

仅在源码检出目录运行：

```bash
npm run build:client                 # 纯 Node 零依赖从 web/ 与 src/client-entry.js 构建 client.js
npm run check:dsh                    # 静态门禁（private:true、零依赖、有界 engines.dsh、client.js 新鲜度、前端零硬编码颜色/原生 select）
npm run probe:self-test              # 脱敏只读探针离线自检
npm test                             # 全量 node:test 测试套件（T-01 ~ T-25，共 24 项）
npm pack --dry-run --ignore-scripts  # 核对发行归档文件白名单（仅含 runtime 必需文件）
git diff --check                     # 空白字符与行尾检查
```

如需针对真实 Redmine 实例复核只读协议与自定义字段结构（仅发 `GET` 请求并自动脱敏）：

```bash
REDMINE_BASE_URL="https://redmine.scutech.com/redmine/" \
REDMINE_API_KEY="<your-key>" \
npm run probe
```

> 单元测试与探针自检基于受控本地 HTTP 替身与内存/临时目录夹具，覆盖协议边界、领域规则与安全回归，不替代真实 DSH 宿主安装后的浏览器端到端渲染验证。

## 发布与文档导航

- **发布机制**：不向公共 npm 发布；合并 PR 至 `main` 后，推送带三段式说明的附注标签 `vX.Y.Z`，由 [.github/workflows/release.yml](.github/workflows/release.yml) 自动构建并上传 `dsh-redmine-X.Y.Z.tgz`、`SHA256SUMS` 与 `MEMBERS.txt` 至 GitHub Release。
- **核心文档**：[版本记录](CHANGELOG.md) · [架构设计规范](docs/design-spec.md) · [交互原型](docs/interactive-prototype.html) · [贡献与代理约定](AGENTS.md) · [工程规范目录](.rules/)
