# DragonMailbox 第三阶段（Phase 3 正式通道整合）验收报告

- **验收结论**：**自动化验收通过（288/288 实机全绿，0 失败，0 跳过；独立 `gpt-6.3-astra` 多轮审查清零全部 P0/P1/P2 并明确签收）；Codex 用户级 MCP（7 免审 / 7 确认）、隔离真实 Edge（`Edg/159`）导航与两类中断防重、以及 `cross_site_blocked` 403 定向引导均已落地验证；保留 Step 1 原型待正式通道验收通过后移除**
- **日期**：2026-12-28
- **运行环境**：Windows 11，Node.js `v24.16.0`，SQLite `3.53.0`（原生 `node:sqlite`，零外部 npm 依赖）
- **基线提交**：`79420f135a53aa0f063d953baae44b44b8cc0763`（Phase 2 归档基线）
- **关联文档**：
  - [phase3-channels-design.md](./phase3-channels-design.md)（Phase 3 冻结设计契约）
  - [core-api.md](./core-api.md)（Phase 2 + Phase 3 核心与离线安全层接口参考）
  - [usage-architecture.md](./usage-architecture.md)（总体使用架构与加载边界说明）
  - [phase2-verification.md](./phase2-verification.md)（Phase 2 验收报告）
  - [step1-edge-smoke.md](./step1-edge-smoke.md)（Step 1 Edge 实机手册）

---

## 一、交付物与边界审计（零外部依赖、零越界、完整保留回滚能力）

- **范围隔离**：未修改 `DragonHub`，未修改 Windows 登录自启项（维持跟随 `DragonHub` 20 秒延迟），未修改 `docs/three-party-collaboration.md`，未遗留任何后台常驻进程（验证 `127.0.0.1:4410` 未监听）。
- **原型回滚保护**：Step 1 原型文件（`bin/smoke-server.mjs`、`src/server.mjs`、`src/smoke-store.mjs`、`src/web/*`、`tests/step1-edge-smoke.test.mjs`）及 `package.json#scripts.smoke` 保持**零改动**，与正式通道 `src/channels/` 完全解耦；待下方实机 Edge 验收全部通过后再统一移除。
- **表结构与动作守恒**：严格沿用既有 6 张 `STRICT` 表与全部 23 个动作（`WEB_ACTIONS` 16 项、`MACHINE_ACTIONS` 12 项、交集 5 项、并集 23 项）；`discussion_to` 留作后续增量迭代。

### 1.1 新增与更新生产模块清单
| 文件 | 行数 | 状态 | 职责 |
|---|---:|---|---|
| `src/shared/home.mjs` | 25 | 新增 | 默认数据根目录与路径布局解析（零 SQLite/core 依赖） |
| `src/shared/protocol.mjs` | 209 | 更新 | 新增 `WEB_ACTIONS`（16）、`MACHINE_ACTIONS`（12）与 `isEntityId`（零 SQLite/core 依赖） |
| `src/shared/briefing.mjs` | 124 | 更新 | 中性历史快照提示 `notice`，由调用方补充离线或降级上下文（零 SQLite/core 依赖） |
| `src/core/database.mjs` | 307 | 更新 | `acquireDirectoryLock(dataDir, { create = false })`、取锁后目录身份复核、`classifySqliteError()` 与稳定故障码 |
| `src/core/recovery.mjs` | 264 | 更新 | 补齐恢复失败稳定错误码分类与降级协作契约 |
| `src/core/queries.mjs` | 353 | 更新 | `listTasks`、`listReminders`、`getReminder`、`listReceipts`、复合 `(commit_seq, event_index)` 与独立 6 参数 `getTaskDetail` 分页、1.5 MiB 响应预算及 `recent_completed.has_open_blocking` |
| `src/core/mailbox-core.mjs` | 346 | 更新 | 新增 `openMailboxForServer()`（持锁降级模式）、`backupOffline()`（拒 `restoring`）、`mode`/`epochGen`/`activationId` 只读属性与开库后 SQLite 错误分类 |
| `src/channels/http-utils.mjs` | 88 | 新增 | `HTTP_MAX_BODY_BYTES`（512 KiB）、`RequestError`、有界正文读取与空体拦截 |
| `src/channels/keys.mjs` | 383 | 新增 | 三把独立 32 字节密钥（`zhizhou`/`codex`/`backup`）、Windows 结构化 .NET `RawSecurityDescriptor` ACL 核验、祖先重解析点拦截、私密目录命名管道锁、`initKeys` 原子硬链发布与 `rotateKeys` |
| `src/channels/agent-api.mjs` | 228 | 新增 | `PROTOCOL_VERSION = 2`、`/health` 非重放 `X-DragonMailbox-Challenge` HMAC 证明、`/api/agent/*` 7 路由与 `/api/admin/backup`、`Origin`/`Sec-Fetch-*`/重复头/重复 JSON 键/原型键拒绝、`100-continue` 延后放行与收体后停服复核 |
| `src/channels/server.mjs` | 295 | 新增 | 端口先行独占绑定、数据目录安全预检、持锁降级挂载、私密目录锁下加载密钥、原子发布 `runtime/instance.json`（含 `handshake_secret`）、原始路径通道分流与有界优雅停服 |
| `src/channels/web/security.mjs` | 166 | 新增 | 精确 `GET /` 顶层导航矩阵、脱敏拒访诊断、同源校验、绑定 `(opId, epochGen, activationId)` 的非 Cookie HMAC-CSRF |
| `src/channels/web/forms.mjs` | 273 | 新增 | 严格 `application/x-www-form-urlencoded` 解码、拒绝重复键、映射 `decision:<ask_id>` 与整行脱敏安全回填 |
| `src/channels/web/html.mjs` | 363 | 新增 | 零 JS 语义化 HTML 模板（首页五视图、任务索引与详情、隔离证据预览、自留信、四态回执与只读降级故障页） |
| `src/channels/web/routes.mjs` | 198 | 新增 | 小龙 16 动作 PRG 路由、`activation_id` 版本链绑定、过期组合页只读锁死、仅限编程注入的 `_afterCommitHook` 断连验证缝隙 |
| `src/channels/client.mjs` | 427 | 新增 | 离线安全单次建连同连接握手客户端（`SingleConnectionAgent` 断连硬抛 `ERR_HANDSHAKE_SOCKET_CLOSED`、ACL 校验 `instance.json`、非重放 `/health` 挑战证明、严格 JSON 键/孤立代理项校验、提交结果交叉核验、`SUBMISSION_UNKNOWN` 保留原 `op_id`，零 SQLite/core/server 导入） |
| `bin/dragonmailbox.mjs` | 306 | 新增 | 正式 CLI（管理子命令按需动态导入、Agent 子命令与默认在线 `backup` 零 SQLite 加载、真实 Git 与 `.git` 联接检测、离线备份/恢复前目录安全校验） |
| `bin/dragonmailbox-mcp.mjs` | 476 | 新增 | 零依赖 stdio MCP 服务（4 版本协商、三层权限粒度 14 工具、首次初始化锁定、严格 RequestId、逐层解码键名校验、1.5 MiB 两级批内响应预算与紧凑回执保号兜底，零 SQLite/core/server 导入） |
| `package.json` / `.gitignore` | 18 / 8 | 更新 | 注册 `dragonmailbox` 与 `dragonmailbox-mcp` 二进制入口及 `start` 脚本（保留 `smoke`/`test`）；忽略 `/private/`、`/runtime/`、`*.key`、`instance.json*` |

### 1.2 全量测试套件清单（共 12 个测试文件，287 项用例）
| 测试文件 | 行数 | 覆盖重点 |
|---|---:|---|
| `tests/database.test.mjs` | 415 | 命名管道目录锁（默认不可创建 + 取锁后目录替换检测）、SQLite 错误码分类、Schema/触发器/锚点严检 |
| `tests/operations.test.mjs` | 711 | 23 动作权限矩阵、交接 `work_rev`、证据范围与目标一致、失败复核双序竞争、事务回滚与凭据硬拒收 |
| `tests/briefing.test.mjs` | 379 | 离线路径解析与零 SQLite 导入、`has_open_blocking`、单快照合并发布、防回退与损坏跳过 |
| `tests/recovery.test.mjs` | 398 | 独立只读连接 Online Backup、6 场景真实子进程崩溃恢复与孤立文件清理 |
| `tests/core.test.mjs` | 801 | `openMailboxForServer` 持锁降级、`backupOffline`、`listTasks`/`listReminders`/`getReminder`/`listReceipts` 游标与权限、复合事件游标及 1.5 MiB 预算 |
| `tests/keys-and-agent-api.test.mjs` | 894 | 真实 Windows 结构化 ACL（联接/宽权限/多余 ACE 拒绝）、三密钥独立校验与轮换、`/api/agent/*` 7 路由、`/api/admin/backup` 与协议边界 |
| `tests/web-ui.test.mjs` | 795 | 小龙 16 动作全链路原生表单、四态回执、`activation_id` 链接失效、过期组合页锁死、降级故障首页、隔离证据预览与 `_afterCommitHook` 断连幂等 |
| `tests/server-and-http-edge.test.mjs` | 864 | 端口独占与先后启动次序、数据/私钥目录联接拦截、持锁加载与轮换互斥、Keep-Alive 停服 `503`、`Expect: 100-continue` 与端到端三方闭环 |
| `tests/client-handshake.test.mjs` | 727 | 零 SQLite 隔离、16 项恶意/伪造/重放 `/health` 握手拒发凭据、RFC 9110 `Connection` 拆解、单次建连硬断、ACL 拦截与 `SUBMISSION_UNKNOWN` |
| `tests/cli.test.mjs` | 671 | `init`/`serve`/`backup`/`restore`/`rotate-keys` 及全部 Agent 子命令、Git 与 `.git` 联接拦截、离线零 SQLite 守卫、大任务 2 MiB 中文评论与 175 提问分页 |
| `tests/mcp-stdio.test.mjs` | 994 | 4 版本协商、首次初始化锁定、三层 14 工具权限矩阵、逐层键名与大行帧校验、真实双子进程协作、1.5 MiB 两级批内预算（含 `tools/list`/继承目标 `U+0001`/CRLF 归一化/紧凑回执兜底） |
| `tests/step1-edge-smoke.test.mjs` | 614 | 保留的 Step 1.1 原型回归矩阵（零回归） |

---

## 二、MCP 权限粒度三层拆分矩阵（供 AGY / Codex 分别预授权）

`bin/dragonmailbox-mcp.mjs` 共精确暴露 **14 个工具**，严格映射全部 **12 个机器动作**（`MACHINE_ACTIONS`），绝不暴露小龙专属动作或备份接口，且严禁谎标 `readOnlyHint`。

| 权限层 | 预授权建议 | 工具名 | `readOnlyHint` | 对应操作 / 说明 |
|---|---|---|---|---|
| **第一层 · 纯只读** | **建议直接预授权** | `mailbox_briefing` | `true` | 读取共享摘要（离线/降级自动回退当前代快照）、任务分页（`mode: 'tasks'`）或个人回执分页（`mode: 'receipts'`） |
| | | `mailbox_get_task` | `true` | 查看任务详情、版本与 6 参数独立分页（`events`/`asks`/`evidence`） |
| | | `mailbox_get_evidence` | `true` | 读取不可信证据正文，固定保留 `untrusted: true` 与隔离警告 |
| | | `mailbox_get_receipt` | `true` | 按原 `op_id` 核对当前身份的四态回执 |
| | | `mailbox_prepare_op` | `true` | 经同连接握手获取 `{ epoch_gen, activation_id }` 并在本地签发 `op_id`，零写库 |
| **第二层 · 轻量沟通写入** | **建议仅放行 `comment`/`progress`** | `mailbox_comment` | `false` | `comment`：在任务中留言（不改状态与版本，可放行 `approve`；注意工具层不按 `task_id` 限权） |
| | | `mailbox_progress` | `false` | `report_progress`：报告任务进展（不改状态与版本，可放行 `approve`；注意工具层不按 `task_id` 限权） |
| | **建议保留确认（`prompt`）** | `mailbox_answer` | `false` | `answer_ask`：答复分配给自己的普通项（因不强制 `task_id`，防不可信证据提示注入误答复，保留 `prompt`） |
| | | `mailbox_ask` | `false` | `ask_question` / `request_evidence` / `withdraw_ask`：因含撤回动作，保留 `prompt` |
| **第三层 · 正式执行与复核** | **按需保留审批或单独授权** | `mailbox_add_evidence` | `false` | `add_evidence`：提交显式传入的文本证据（不读任意本机路径） |
| | | `mailbox_work_state` | `false` | `start_work` / `block_work`：开工或标记受阻（强绑 `work_rev`） |
| | | `mailbox_raise_objection` | `false` | `raise_objection`：提出阻断异议并递增 `review_rev` |
| | | `mailbox_deliver` | `false` | `deliver`：提交正式交付包与证据引用（强绑 `work_rev` 与 `criteria_rev`） |
| | | `mailbox_reverify` | `false` | `reverify`：复核指定交付，失败时自动生成阻断项置顶 |

> 所有 9 个写工具均强制校验 `op_id` 与 `epoch_gen`（可选 `activation_id` 核对），离线返回 `MAILBOX_OFFLINE`，持锁降级返回 `MAILBOX_DEGRADED`，发送后连接中断返回 `SUBMISSION_UNKNOWN` 并保留原 `op_id`，绝不自动换号重试。

---

## 三、四波次实施与独立代码审查闭环

全程遵循用户指定档位策略：**互批 `max` + 编码 `high`/`xhigh` + 终审 `xhigh`/`max`**（全链路 `gpt-6.3-astra`）。

| 阶段 | 执行方式 | 模型与档位 | 产出与结果 |
|---|---|---|---|
| **架构互批定案** | 2 轮只读 `codex_discuss` | `gpt-6.3-astra` / `max` | 零阻塞分歧，冻结 [phase3-channels-design.md](./phase3-channels-design.md) |
| **波次 1（Core 扩展）** | `3A-core` | `gpt-6.3-astra` / `xhigh` | 不可创建目录锁、持锁降级、离线备份、核心只读查询与协议拆分落地 |
| **波次 2A/2B（通道与服务）** | `channels-api` ∥ `channels-web` → `channels-server` | `gpt-6.3-astra` / `xhigh` & `high` | Windows 结构化 ACL、三把密钥、机器 API、零 JS Web UI 与正式服务落地 |
| **波次 3（同连接客户端）** | `3B-client` | `gpt-6.3-astra` / `xhigh` | 单次建连同连接握手客户端落地，零 SQLite 依赖 |
| **波次 4（CLI 与 MCP）** | `cli-entry` ∥ `stdio-mcp` | `gpt-6.3-astra` / `high` & `xhigh` | CLI 与三层 14 工具 stdio MCP 落地，保留 Step 1 原型 |
| **独立终审与修复闭环** | 独立 `codex_review`（全量 `max` 首审 + 多轮 `xhigh` 定向复审与变异检验，共 9 轮） | `gpt-6.3-astra` / `max` & `xhigh` | **0 个 P0**；历轮检出的全部 P1/P2（安全握手防重放、ACL 预检、锁互斥、错误分类、递归键名校验、两级 1.5 MiB 批内预算与变异测试加固）**100% 关闭**，最终轮明确签收（0 P0 / 0 P1 / 0 P2） |

### 独立审查重点加固摘要
1. **握手防重放与 Windows ACL 闭环**：`/health` 引入非重放 `X-DragonMailbox-Challenge` HMAC 证明（`handshake_secret` 仅存受限 ACL 的 `runtime/instance.json`，永不经 `/health` 暴露）；客户端 `readSecureRuntimeFile` 在解析前核验目录/文件 ACL；`server.mjs`、离线 `backup --offline` 与 `restore` 均在触碰核心前执行 `ensureSecureDataDirectory`；`initKeys`/`server.mjs`/`rotateKeys` 共享 `acquirePrivateDirLock` 互斥锁并完善原子硬链与临时文件清理。
2. **持锁降级与数据库错误边界**：`classifySqliteError()` 按 SQLite 主错误码准确区分 `ERR_DB_CORRUPT`、`ERR_DB_IO`、`ERR_DB_PERMISSION` 与 SQL/编程错误（含开库后查询），避免将真实 I/O、权限或代码异常误降级；非创建目录锁在取锁后复核 `canonicalDir`/`dev`/`ino` 身份未变。
3. **协议严格性与防混淆**：`agent-api.mjs` 在读完正文后再次复核停服态；Web 详情链强制携带 `activation_id` 防止跨恢复沿用旧链；`client.mjs` 与 `dragonmailbox-mcp.mjs` 统一执行逐层解码键名校验（拒绝重复键与 `__proto__`/`prototype`/`constructor`）、`isWellFormed()` 拒绝孤立 UTF-16 代理项、`validateSubmission` 全量交叉校验回执字段、`receipt.result_json` 等价性及在线备份握手身份绑定。
4. **大任务分页与 MCP 两级 1.5 MiB 批内预算**：`getTaskDetail` 支持复合 `(commit_seq, event_index)` 事件游标及 `asks`/`evidence` 独立分页；MCP 锁定首次 `initialize`、拒收批内 `initialize` 与 `id: null`、保留 `id: 0` 与纯通知零写入，并在 `2025-03-26` 批处理中实施 `floor`（不可退化最低保障，精确镜像 `dispatch` 分支并完整覆盖 `tools/list`、`SUBMISSION_UNKNOWN` 与紧凑已提交回执）与 `softExtra`（可退化完整回执余量，按换行归一化与 `U+0001` 16 B/char 全局最大转义上界仅针对 `mailbox_deliver` 计算），兼顾零超限、不丢 `op_id` 与高利用率。
5. **CLI 安全边界**：`.gitignore` 屏蔽 `/private/`、`/runtime/`、`*.key`、`instance.json*`；`isGitMarker()` 通过 `stat()` 准确识别真实 Git 仓库与 Windows `.git` 联接（权限错误快速失败、不误伤宿主无关空 `.git` 目录）。

---

## 四、实测验证证据

1. **全量语法检查**：全部 40 个 `.mjs` 文件执行 `node --check`，**0 失败**（`SYNTAX_FAILED=0`）。
2. **离线零 SQLite 隔离验证**：
   - 静态扫描 `src/shared/{home,content,protocol,briefing}.mjs`、`src/channels/client.mjs`、`bin/dragonmailbox-mcp.mjs`，确认 **0 处**导入 `node:sqlite`、`src/core/*` 或 `src/channels/server.mjs`（`ISOLATION_VIOLATIONS=0`）。
   - 子进程 `node:module` `registerHooks` 动态拦截实测确认：离线读取摘要、客户端模块导入、全部 Agent CLI 命令、默认在线 `backup` 及双 MCP 子进程全程零加载 SQLite/核心/服务端模块。
3. **凭据与运行态忽略验证**：`git check-ignore -v` 确认 `private/{zhizhou,codex,backup}.key` 与 `runtime/instance.json` 均命中 `.gitignore`。
4. **全量实机自动化测试（Windows 11 + Node.js `v24.16.0`，真实 NTFS ACL 与真实子进程）**：
   - 执行命令：`node --test`
   - 实测结果：**288/288 通过，0 失败，0 跳过，总耗时 168.67 秒**。
5. **本机 Codex MCP（7 免审 / 7 确认）与独立真实 Edge（`Edg/159.0.4402.78`）实测补充**：
   - **Codex MCP 配置与审批边界**：在 `~/.codex/config.toml` 配置 `[mcp_servers.dragonmailbox]`（`default_tools_approval_mode = "prompt"`，仅 5 只读 + `mailbox_comment` / `mailbox_progress` 共 7 工具设 `approval_mode = "approve"`，其余 7 工具显式 `prompt`；修改前备份至 `~/.codex/config.toml.bak-before-dragonmailbox`，回退只需恢复该备份或移除 `[mcp_servers.dragonmailbox]` 配置段）。隔离矩阵与正式接入实测确认：
     - `read-only` 沙箱下 MCP 在线接通全部 14 工具，7 免审工具零审批直通；
     - 4 项合法参数敏感工具在 `on-request` + `approvalsReviewer=user` 下全部触发 `mcpServer/elicitation/request` 人工确认，拒绝后 0 敏感落库；
     - `never` 与 `codex exec` 模式下敏感工具均被硬拒/取消，0 静默落库；现有 `app-server` 守护进程新会话可立即热加载新配置。
   - **证据直开 `403` 定向引导（保留来源保护）**：`src/channels/server.mjs`、`src/channels/web/routes.mjs`、`src/channels/web/html.mjs` 已补充仅针对顶层文档导航 `cross_site_blocked` 的中文引导文案（不放松来源保护、不回显路径、不增深链接），经独立 `codex_review`（`astra` / `xhigh`）签收通过。
   - **独立真实 Edge（`Edg/159.0.4402.78`）隔离实测**：通过隔离端口与独立 `--user-data-dir` 验证通过 7 场景导航矩阵（地址栏 `none` / 站内 `same-origin` → `200`；`localhost` 跨站与同站异源直点 `/evidence/<id>` → `403 cross_site_blocked`）、上传未完中断（实测收到 `16384/63408` 字节断连、回执 `404`、原号重试仅落库一次）、提交后 `303` 前中断（落库后断连未发 `303`、重开 `/compose/<op_id>` 显原回执、预开表单原样重提 `303 ?dedup=1`、异参 `409 OP_CONFLICT`、全新编号并发双发 `1 首写 + 1 去重`）。
   - **仍待人工日常窗口顺手复核项**：真实 ChatGPT 网页聊天窗口内点击外链与日常 Edge 手动地址栏粘贴体验；以及在正式 `4410` 服务下次重启后核对新 `403` 定向提示文案生效。

---

## 五、实机 Edge 验收指南（闭环 `ISSUE-01`、`ISSUE-02` 与任务 #0）及原型退役清单

以下实机步骤均基于正式通道（`bin/dragonmailbox.mjs` 与 `bin/dragonmailbox-mcp.mjs`），在您方便的时机用真实 Microsoft Edge 走通即可完成 Phase 3 实机收口。

### 5.1 初始化与启动正式服务

```powershell
# 1. 初始化正式目录、Windows 受限 ACL、三把独立密钥与主库（默认位于 %LOCALAPPDATA%\DragonMailbox）
node .\bin\dragonmailbox.mjs init

# 2. 启动正式服务（可选开启脱敏导航拒因诊断日志）
$env:DRAGONMAILBOX_LOG_REJECTED_NAV='1'
npm start
```

### 5.2 闭环 `ISSUE-01`：Edge 直接访问一次直达 `200`
1. 在 Edge 地址栏手动输入或通过固定书签打开 `http://127.0.0.1:4410/`，按 F12 打开“网络”面板并勾选“保留日志”。
2. **通过条件**：无需点“返回首页”，首次 `GET /` 直接返回 `200`，页面零 JS 完整展示五视图与导航链接，且终端无 `rejected_nav` 告警。

### 5.3 闭环任务 #0 三方协作全链路（小龙 × 纸舟 × Codex）
1. **小龙（Edge）**：点「新建任务」→ 自动 `303` 锚定 `/compose/OP-1-...` → 创建测试任务并指派给 `zhizhou`，确认 `303` 跳至永久回执页。
2. **纸舟（CLI 或 MCP `--actor zhizhou`）**：
   ```powershell
   node .\bin\dragonmailbox.mjs briefing --actor zhizhou
   node .\bin\dragonmailbox.mjs op --actor zhizhou --prepare
   ```
   按返回 `op_id`/`epoch_gen` 依次提交 `start_work` → `add_evidence` → `deliver`（或直接在 AGY 中调用 MCP 工具 `mailbox_briefing` / `mailbox_prepare_op` / `mailbox_work_state` / `mailbox_add_evidence` / `mailbox_deliver`）。
3. **Codex（CLI 或 MCP `--actor codex`）**：调用 `mailbox_get_task` → `mailbox_get_evidence`（核对 `untrusted: true` 隔离警告）→ `mailbox_reverify` 提交独立复核结论。
4. **小龙（Edge）**：打开任务详情，点击 `evidence_id` 验证独立只读证据页（顶部隔离警告、无写按钮），返回任务页完成验收，再开启新对话打开 `http://127.0.0.1:4410/` 确认无需翻旧聊天即可看到最新完成事实与凭据。
5. **独立在线备份验证**：
   ```powershell
   node .\bin\dragonmailbox.mjs backup
   ```
   确认返回 `{ backup_id, epoch_gen, activation_id, commit_seq, created_at, sha256 }` 且不暴露本机绝对路径。

### 5.4 闭环 `ISSUE-02`：真实 Edge 请求真正中断防双写
- **场景 A（上传未完中断，零落库）**：
  1. 在 Edge 打开新建提醒页，记下可见的完整 `OP-...` 编号。
  2. 在 F12 “网络”面板将限速设为 `Slow 3G`，填写内容后点击提交并立即按 `Esc` 中止请求。
  3. 在新标签页访问 `http://127.0.0.1:4410/receipts/<op_id>`，确认返回 `404`（提示尚未确认提交），首页列表无该条记录。
- **场景 B（已提交但 `303` 响应前中断，凭原编号核对与幂等防重）**：
  1. 先按 `Ctrl+C` 停止普通 `npm start`，使用仅限编程注入的 `_afterCommitHook` 临时拉起带 8 秒提交后停顿的正式服务（可先用临时目录以免污染日常数据）：
     ```powershell
     node -e "import { createServer } from './src/channels/server.mjs'; const s = createServer({ port: 4410, _afterCommitHook: ({ signal }) => new Promise(r => { const t = setTimeout(r, 8000); signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); }) }); await s.start(); console.log('ready on http://127.0.0.1:4410/'); process.on('SIGINT', async () => { await s.close(); process.exit(0); });"
     ```
  2. 在 Edge 打开新建任务页，记下完整 `OP-...` 编号和 `/compose/<op_id>` 地址，点击提交约 1 秒后按 `Esc` 中断等待。
  3. **通过条件**：
     - 新标签页打开 `http://127.0.0.1:4410/receipts/<op_id>` 直接返回 `200` 并展示已落盘回执；
     - 重新打开 `/compose/<op_id>` 直接显示“该操作已提交”历史回执而非空表单；
     - 若从浏览器后退原样重提相同表单，跳转到 `?dedup=1`，首页与任务列表始终只有一条记录。
  4. 按 `Ctrl+C` 关闭临时服务并切回普通 `npm start`。

### 5.5 实机验收通过后的原型一键退役清单（当前保留以支持随时回滚）
待 5.2–5.4 全部实机通过后，可安全删除以下 Step 1 原型文件与脚本，正式通道零影响：
- `bin/smoke-server.mjs`
- `src/server.mjs`
- `src/smoke-store.mjs`
- `src/web/security.mjs`、`src/web/html.mjs`、`src/web/routes.mjs`
- `tests/step1-edge-smoke.test.mjs`
- `package.json` 中的 `"smoke"` 脚本条目
