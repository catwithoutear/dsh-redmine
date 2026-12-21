# dsh-redmine

> Scutech Redmine (`DBackup / dbackup2`, `project_id=13`) 双模态工作台、协议防呆护栏与会话级 Agent Tools 插件（适配 **DeepSeek Harness `@deepseek-ai/dsh` `0.3.x`**）。

`dsh-redmine` 是面向鼎甲科技（Scutech）DBackup 研发与缺陷研判工作流构建的**私有（`"private": true`）、零运行时第三方依赖**全栈插件。它将独立高密度工单工作台、DSH 聊天伴随上下文栏（`SessionProjection`）与 5 个受护栏保护的对话工具统一在服务端安全代理层之上。

---

## 核心特性

- **双模态工作界面（Light / Dark 语义化主题）**
  - **独立工作台（`/plugins/dsh-redmine/`）**：支持队列分诊（严格区分 `归属于我` 主责单与 `cf_106` `多人协作` 参与单）、工单详情与历史批注、安全状态流转抽屉、父子/关联**任务层级树**（自身工时与子任务汇总工时双轨对比）、以及 **8.0h 每日工时账本**。
  - **会话伴随栏（`web/views/companion-bar.js`）**：基于 `ctx.sessionProjections.register('dsh-redmine:active-issue', ...)` 与当前 DSH 对话会话实时联动，一键固定当前排障工单、登记工时或触发流转。
- **针对实测 `redmine.scutech.com/redmine/` (`dbackup2`) 校准的协议护栏**
  - **容器单禁填工时拦截**：自动拦截向 `#157040` 等 8 个公共管理/会议容器单直接填报无归属工时（`CONTAINER_ISSUE_DIRECT_LOG_FORBIDDEN`），引导填报至具体子任务或匹配专属会议活动。
  - **无 `lock_version` 乐观并发保护（CAS）**：针对实测详情接口不返回 `lock_version` 的特性，写前强制重读并校验 `updated_on` + 五元组结构指纹（`statusId:assignedToId:doneRatio:fixedVersionId:spentHours`），并发冲突时返回 `409 ISSUE_CONCURRENT_MODIFIED` 及最新快照。
  - **终态重开必填校验**：从 `Resolved (3)` / `Closed (5)` 退回活跃状态时，强制校验 `cf_146`（实测字段名带尾随空格 `"Reopened 原因 "`）与批注说明。
  - **75 个版本智能分层**：自动将 `dbackup2` 的 `8` 个 `open` 活跃版本置于目标版本选择器，同时对历史工单完整保留 `67` 个 `closed/locked` 归档版本展示。
- **纵深安全边界**
  - **`X-Redmine-API-Key` 纯服务端隔离**：前端与 `SessionProjection` 零凭据暴露；跨域重定向自动剥离敏感鉴权头。
  - **Fail-Closed 写操作 CSRF 门禁**：所有非 `GET/HEAD` 接口强制同时校验同源 `Origin`（或 `Referer` 回退）与自定义头 `X-Dsh-Redmine-Client: 1`。
  - **附件与图表零 XSS 隔离**：附件下载代理强制注入 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: sandbox`；PlantUML/Graphviz 仅在显式配置私有 `REDMINE_KROKI_BASE_URL` 时启用，并以净化后的 Base64 `<img src="data:image/svg+xml;base64,...">` 渲染。

---

## 仓库目录与 AI 接手导航

> **AI 编码代理（`agy` / Codex / Claude Code / DSH）接手本仓库前，请先阅读 [`AGENTS.md`](AGENTS.md) 及 [`.rules/`](.rules/) 目录下的工程规范。**

```text
dsh-redmine/
├── AGENTS.md                        # AI 接手总入口：架构分层、实测协议雷区、验证门禁
├── .rules/                          # 仓库工程治理规范（与 dsh-keystone / agent-harness-core 对齐）
│   ├── loop-contract.md             # 变更分级 (change_proposal) 与 Codex/审阅意见核实闭环
│   ├── worktree-and-branching.md    # 脏工作区 worktree 隔离、分支规范与人工确认门禁
│   ├── release-policy.md            # private:true .tgz 发布策略与三段式 Release Notes 规范
│   ├── minimal-implementation.md    # 零运行时依赖与四层纯净边界约束
│   └── ui-and-security-invariants.md# 语义化 CSS Token、无原生 <select>、WCAG AA 与 INV-1..6 安全红线
├── docs/
│   ├── design-spec.md               # v1.1 完整架构设计规范（含 2026-12-21 实测遥测校准记录）
│   └── interactive-prototype.html   # 可独立浏览器打开的交互式双主题 UI 原型与视觉基线
├── src/
│   ├── index.js                     # DSH Cordis 插件入口
│   ├── config.js / constants.js     # 配置归一化（保留 /redmine/ 子路径）与 dbackup2 常量字典
│   ├── security.js                  # CSRF 门禁、限流器、附件沙箱头与 SVG 净化
│   ├── projections.js               # DSH 0.3.x SessionProjection 会话态同步
│   ├── routes.js                    # 13 个 /plugins/dsh-redmine/api/* 路由控制器
│   ├── tools.js                     # 5 个对话式 Agent Tools (redmine_*)
│   ├── adapters/                    # Redmine REST 客户端与 Textile/Markdown/PlantUML 编解码器
│   └── domain/                      # 纯函数业务层：防呆护栏、状态流转 CAS、层级聚合、UTC+8 工时账本
├── web/
│   ├── styles/tokens.css            # Light / Dark 双主题语义变量（唯一颜色来源）
│   ├── core/                        # 浏览器 API 客户端与统一 Escape 浮层栈管理器
│   ├── views/                       # 独立工作台 (workbench.js) 与伴随栏 (companion-bar.js)
│   └── index.html                   # 工作台宿主 HTML 入口
├── scripts/
│   ├── probe-scutech-instance.mjs   # 自动脱敏的线上 Redmine 只读探针（支持 --self-test）
│   └── sync-dsh-version.mjs         # 静态规范门禁与上游 @deepseek-ai/dsh 版本范围同步脚本
├── test/
│   ├── dsh-redmine.test.js          # T-01..T-16 核心协议、领域逻辑与路由契约测试
│   ├── adversarial-regressions.test.js # T-17..T-22 对抗性安全与并发边界回归测试
│   └── repo-governance.test.js      # T-23 仓库规范、打包白名单与 CI 配置完整性测试
└── .github/workflows/
    ├── verify.yml                   # Node 22 / 24 矩阵自动化门禁与单元测试
    ├── release.yml                  # v* Tag 触发构建 .tgz + SHA256SUMS + MEMBERS.txt 并挂载 Release
    └── dsh-upstream-sync.yml        # 定时探测 @deepseek-ai/dsh 新版本并实跑 dsh plugin add 冒烟验证
```

---

## 环境要求与安装部署

- **Node.js**：`>= 22.12.0`（本地开发兼容 Node `22.x` 与 `24.x`；DSH `0.3.x` 宿主运行时推荐 Node `24.22.3+`）
- **DeepSeek Harness**：`@deepseek-ai/dsh` `>=0.3.0-rc.1 <0.3.1-0`

### 1. 本地打包并安装到 DSH

```bash
# 1. 运行完整门禁与单元测试
npm run check:dsh
npm test

# 2. 生成离线安装包 dsh-redmine-0.1.0.tgz（零第三方依赖）
npm pack --ignore-scripts

# 3. 安装至 DeepSeek Harness web profile
dsh plugin --profile web add ./dsh-redmine-0.1.0.tgz
```

### 2. 配置环境变量

插件按 `DSH 插件配置 (ctx.config)` -> `进程环境变量 (process.env)` 优先级读取配置（详见 [`.env.example`](.env.example)）：

| 环境变量 | `ctx.config` 键名 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `REDMINE_BASE_URL` | `baseUrl` | `https://redmine.scutech.com/redmine/` | 必须保留 `/redmine/` 子路径（内部自动补齐尾斜杠） |
| `REDMINE_API_KEY` | `apiKey` | *（必填）* | 个人 Redmine REST API 访问密钥（仅驻留服务端内存） |
| `REDMINE_DEFAULT_PROJECT_ID` | `defaultProjectId` | `13` | 默认项目数字 ID（`13` = `DBackup / dbackup2`） |
| `REDMINE_NO_SSL_VERIFY` | `noSslVerify` | `false` | 默认开启严格 TLS 校验；仅隔离自签名测试环境可设为 `true` |
| `REDMINE_KROKI_BASE_URL` | `krokiBaseUrl` | `""`（默认关闭） | 可选私有化 Kroki 地址；未配置时不发起任何外部图表请求 |

启动 DSH 后访问 `http://127.0.0.1:<dsh-port>/plugins/dsh-redmine/` 即可打开独立工作台。

---

## HTTP 接口与 Agent Tools 速览

### 1. HTTP 路由（前缀 `/plugins/dsh-redmine/api`）

所有响应统一采用 `{ ok: true, data, requestId }` 或 `{ ok: false, error: { code, message, retryable, details }, requestId }` 信封；所有写接口强制校验同源 `Origin` + `X-Dsh-Redmine-Client: 1`。

| 方法与路径 | 用途 |
| :--- | :--- |
| `GET /health` | 连通性、当前认证用户摘要与版本范围健康检查（绝不回显 `apiKey`） |
| `GET /meta` | 获取 `dbackup2` 状态字典、工时活动分类、活跃版本（`status=open`）与容器单规则 |
| `GET /issues` | 分页拉取工单队列（支持 `scope=primary\|collab\|all`、状态、版本与关键词过滤） |
| `GET /issues/:id` | 获取工单详情、`allowed_statuses`、批注历史、五元组 CAS 指纹与转换后的安全富文本 |
| `GET /issues/:id/hierarchy` | 聚合父单、同级子单与关联单树，输出自身工时与子树汇总工时 |
| `POST /issues/:id/prepare-transition` | 预检目标状态流转合法性、必填字段（如 `cf_146` 重开原因）与并发指纹 |
| `POST /issues/:id/transition` | 执行带写前重读 CAS 校验的工单状态/进度/版本/批注原子更新 |
| `GET /timesheet` | 查询指定日期窗口（`UTC+8` 口径）个人工时流水与每日 `8.0h` 缺口汇总 |
| `POST /timesheet` | 经容器单防呆校验后创建 Redmine 工时记录（`POST /time_entries.json`） |
| `GET /issues/:id/draft` | 读取指定工单的本地未提交研判草稿 |
| `PUT /issues/:id/draft` | 保存本地排障/根因分析草稿（不污染线上 Redmine Journal） |
| `POST /session/active-issue` | 将当前聚焦工单绑定至指定 DSH 聊天会话 `SessionProjection` |
| `GET /attachments/:id/download` | 带归属校验与 `CSP: sandbox` + `nosniff` 头的安全附件流式下载代理 |

### 2. 对话式 Agent Tools（`src/tools.js`）

| 工具名 | 读写属性 | 功能说明 |
| :--- | :--- | :--- |
| `redmine_my_queue` | 只读 | 查询当前用户名下主责单（`just_assigned_to_me`）或多人协作单（`cf_106`）摘要列表 |
| `redmine_inspect_issue` | 只读 | 深度检视单张工单详情、层级工时汇总与最近批注，并可选绑定至当前对话伴随栏 |
| `redmine_prepare_transition` | 只读预检 | 生成状态流转预检计划、缺失必填项提示以及供确认使用的 `expectedUpdatedOn` / `expectedFingerprint` |
| `redmine_apply_transition` | **写操作** | 提交工单状态流转（强制要求 `confirmed: true` + 最新 CAS 指纹，否则拒绝执行） |
| `redmine_log_time` | **写操作** | 填报工时（内置容器单拦截、`UTC+8` 日期校验与 `0 < hours <= 24` 边界检查） |

---

## 开发、探针诊断与发布门禁

### 常用验证命令

```bash
# 1. 静态架构门禁（检查 private:true、零依赖、engines.dsh 有界范围、前端零硬编码颜色/零原生 select）
npm run check:dsh

# 2. 脱敏探针离线自检（验证 URL 脱敏、API Key 擦除与 Schema 提取器）
npm run probe:self-test

# 3. 运行全量 Node 原生测试套件（T-01 ~ T-23）
npm test

# 4. 校验打包产物文件白名单
npm pack --dry-run --ignore-scripts
```

### 线上实例只读脱敏探针

当线上 Redmine 升级或自定义字段变更时，可在本地通过环境变量运行只读探针（仅发送 `GET` 请求，自动擦除账号、姓名、邮箱、工单标题与私钥）：

```bash
REDMINE_BASE_URL="https://redmine.scutech.com/redmine/" \
REDMINE_API_KEY="<your-key>" \
npm run probe
```

### 发布流程（遵循 `.rules/release-policy.md`）

本仓库**严禁发布至公共 npm**。合并 PR 至 `main` 并经人工确认后，推送带三段式说明（`New features` / `Fixed bugs〔现象・原因・影响版本〕` / `Other changes and upgrade steps`）的附注标签 `vX.Y.Z`，由 `.github/workflows/release.yml` 自动构建并挂载 `dsh-redmine-X.Y.Z.tgz`、`SHA256SUMS` 与 `MEMBERS.txt` 至私有 GitHub Release。
