# DragonMailbox Phase 3 通道整合冻结设计（Web + 机器 API + 同连接客户端 + CLI + stdio MCP）

- **状态**：已完成全部四波次开发与多轮独立审查签收（**287/287 自动化测试通过**），保留 Step 1 原型待实机 Edge 验收后移除
- **日期**：2026-12-27
- **讨论参与方**：纸舟（本机 AGY）× 本机 Codex（`gpt-6.3-astra`，`max` 推理档位）
- **讨论溯源**：Codex 会话 `01a2b7ae-9e92-7c72-9790-f819bf94049e`（Round 1 + Round 2，含 Node 24.16.0 连接生命周期与编码上限实测、Windows `RawSecurityDescriptor` 结构化 SDDL 解析验证）
- **基线范围**：接续 Phase 2（6 表 `STRICT` + 23 动作事务 + 版本化离线摘要 + Online Backup + 代次恢复，83/83 测试通过）。**零外部 npm 依赖**，目标环境 Windows 11 + Node.js 24+。`DragonHub` 集成与 Windows 登录自启继续留在 Phase 4。

---

## 一、核心原则与本阶段必须守住的红线

1. **绝不把“未知”当“完成”，绝不隐式建空库**：数据目录本身不存在时直接报错退出；数据目录存在但内部缺库、损坏、恢复失败或摘要领先于主库时，服务**保持持有目录锁**进入只读降级模式，展示明确故障页与历史离线摘要。
2. **通道与角色硬隔离**：Web 仅限 `xiaolong`（16 个动作），机器通道仅限 `zhizhou` / `codex`（12 个动作，由独立私钥在服务端直接映射角色，绝不接受客户端自由传入 `actor`/`channel`），在线备份仅限独立 `backup.key`（`POST /api/admin/backup`，不授给业务 Agent、不建通用 admin 角色）。
3. **零竞态同连接握手**：机器客户端每次逻辑调用独占一个**仅允许建连一次**的 `http.Agent`，先在 `127.0.0.1` 发出无凭据 `GET /health`，严格校验实例身份与连接可复用后，才在同一条已验证 TCP 连接上发送 `Authorization: Bearer <key>`；若断线，第二次 `createConnection()` 硬抛 `ERR_HANDSHAKE_SOCKET_CLOSED`，物理杜绝向错误或新连进程发送凭据。
4. **不确定提交绝不自动换号重发**：机器写操作强制两阶段协议（先 `prepare` 拿 `{ op_id, epoch_gen, activation_id }`，再显式携带 `op_id` 提交）；网络中断返 `SUBMISSION_UNKNOWN` 并附原 `op_id`。
5. **离线零 SQLite 加载红线**：常规 Agent CLI 命令（含在线 `backup`）与 stdio MCP 进程严禁静态或动态加载 `node:sqlite` 与 `src/core/*`；仅本机管理子命令（`init`/`serve`/`restore`/`backup --offline`/`rotate-keys`）按需动态导入。
6. **反屎山与回滚保护**：正式通道统一落在对称的 `src/channels/` 目录（与 `src/core/`、`src/shared/` 并列），与 Step 1 原型（`src/server.mjs`、`src/smoke-store.mjs`、`src/web/*`、`bin/smoke-server.mjs`、`tests/step1-edge-smoke.test.mjs`）零耦合、零兼容适配层；**在正式通道全部验收（含实机 Edge 复验）通过前保留原型以保持完整回滚能力**，验收通过后一键删除原型文件。

---

## 二、目录布局与路径解析（`src/shared/home.mjs`）

统一根目录优先级：`--home-dir` > `DRAGONMAILBOX_HOME` > `%LOCALAPPDATA%\DragonMailbox`（非 Windows 回退至 `~/.local/share/DragonMailbox`）。

```text
<homeDir>/
  private/
    zhizhou.key          # 64 位 hex（32 字节），服务端直接映射 actor=zhizhou
    codex.key            # 64 位 hex（32 字节），服务端直接映射 actor=codex
    backup.key           # 64 位 hex（32 字节），仅允许 POST /api/admin/backup
  data/
    generations/<gen>/DragonMailbox.db
    epoch_gen.json
    .dragonmailbox.lock
    briefings/briefing.<gen>.<seq>.json
    backups/
  runtime/
    instance.json        # 当前监听实例元信息（不含 host/URL/密钥路径）
```

- `src/shared/home.mjs` 仅依赖 Node 路径与系统模块（零 SQLite/core 依赖），导出 `getDefaultHomeDir(env)`、`resolveHomeLayout(homeDir)`，返回 `{ homeDir, dataDir, privateDir, runtimeDir, instancePath, keyPaths: { zhizhou, codex, backup } }`。
- 客户端严禁从 `instance.json` 读取任意主机名、URL 或密钥路径，连接主机硬编码 `127.0.0.1`。

---

## 三、波次 1 冻结契约：核心只读补口、不可创建锁与持锁降级

涉及文件：`src/core/database.mjs`、`src/core/mailbox-core.mjs`、`src/core/queries.mjs`、`src/shared/protocol.mjs`、`src/shared/briefing.mjs`、`src/shared/home.mjs`。

### 3.1 不可创建目录锁与稳定错误码（`src/core/database.mjs`）
- 签名扩展：`acquireDirectoryLock(dataDir, { create = false } = {})`。
  - 当 `create === false`（默认）：不调用 `mkdir()`；若 `dataDir` 不存在直接抛带 `code: 'DATA_DIR_MISSING'` 的错误；若路径非目录抛 `DATA_DIR_INVALID`。
  - 仅 `initDatabase()` 显式传 `{ create: true }`；`openMailbox()`、`openMailboxForServer()`、`restoreDatabase()`、`backupOffline()`、`rotateKeys()` 均传 `{ create: false }`，彻底消除 `stat` 与 `mkdir` 间的目录误建竞态。
- 数据库完整性校验（缺库、空库、非匹配 `application_id`/`user_version`、缺 6 张表、外键/触发器缺失、锚点缺失/不匹配等）统一赋予稳定错误码（如 `ERR_DB_MISSING`、`ERR_DB_CORRUPT`、`ERR_DB_SCHEMA`、`ERR_DB_ANCHOR`、`ERR_EPOCH_MARKER`、`ERR_RESTORE_FAILED`），避免用英文文案字符串判断故障分类。

### 3.2 持锁降级入口与离线备份边界（`src/core/mailbox-core.mjs`）
- 保留 `openMailbox({ dataDir, publishWaitMs, keepBriefings })` 原有“失败即清理并释放锁抛错”契约。
- 新增 `openMailboxForServer({ dataDir, publishWaitMs = 200, keepBriefings = 3 })`：
  - 将内部关闭拆分为“关闭 DB/发布器资源”与“释放目录锁”两步。
  - 若 `dataDir` 不存在（`DATA_DIR_MISSING`）、非目录、权限异常、`EDATADIRLOCKED`、参数错误或未分类编程错误 → 清理资源、释放锁并**直接抛错**。
  - 若 `dataDir` 存在且已成功拿到目录锁，但打开期间命中可归类数据故障（缺 `epoch_gen.json`、标记损坏、缺 `.db`、库损坏、恢复失败、`ERR_DB_BEHIND_BRIEFING`）→ 仅关闭已打开的 DB/发布器，**继续持有目录锁**，返回冻结对象：
    ```js
    {
      mode: 'degraded',
      dataDir,
      epochGen: null,
      activationId: null,
      faultCode,       // 固定枚举码
      faultMessage,    // 固定中性中文故障说明（绝不透传原始异常栈或绝对路径）
      close(),         // 幂等释放目录锁
    }
    ```
  - 正常打开返回冻结对象（`mode: 'active'`），额外暴露只读属性 `epochGen`、`activationId`、`mode`，以及新增只读查询方法。
- 新增 `backupOffline({ dataDir })`：持非创建目录锁，先检查 `epoch_gen.json` 必须为 `active`（若处于 `restoring` 直接拒做并抛 `ERR_RESTORE_IN_PROGRESS`，绝不触发自动续恢复），再以只读连接校验并执行原生 `createOnlineBackup()`。

### 3.3 核心只读查询与分页游标（`src/core/queries.mjs`）
在单只读 SQLite 快照内执行，所有 SQL 参数均绑定，不拼字符串：

| 方法 | 权限 | 排序与游标 | 参数与返回 |
|---|---|---|---|
| `listTasks(ctx, { after?, limit = 20 })` | 三方 | `updated_at DESC, task_id DESC` | `limit` 为安全整数 `1..50`；`after` 为 base64url JSON `{ activation_id, commit_seq, updated_at, task_id }`；同快照检查 `commit_seq` 一致否则抛 `409 CURSOR_STALE`，非法游标抛 `400 INVALID_CURSOR`；`LIMIT limit + 1` 返回 `{ items, next_after, commit_seq }`；每项仅摘要字段并含 `has_open_blocking: boolean` |
| `listReminders(ctx, { after?, limit = 20 })` | **仅 `xiaolong`**（机器返 `403`） | `updated_at DESC, reminder_id DESC` | 同上不透明游标与 `409 CURSOR_STALE` / `400 INVALID_CURSOR`；返回全状态（`open`/`snoozed`/`done`）列表 `{ items, next_after, commit_seq }` |
| `getReminder(ctx, reminderId)` | **仅 `xiaolong`**（机器返 `403`） | — | 返回单条自留信完整正文、状态、`snoozed_until`、`revision` 或 `null` |
| `listReceipts(ctx, { before?, limit = 20 })` | 三方（**严格按 `ctx.actor` 隔离**） | `commit_seq DESC` | `before` 为正安全整数（严格 `commit_seq < before`）；返回 `{ items, next_before }`（无下一页显式 `null`） |

- `recentCompleted()` 每项新增 `EXISTS` 派生的 `has_open_blocking: boolean`（标识已验收任务是否存在未决 `blocking` 项）。保持 `BRIEFING_FORMAT_VERSION = 1`，不强改同提交号历史摘要，缺失该字段时 UI 明确展示“复核状态未知”而绝不推断为 `false`。
- 明确共享摘要与角色隔离边界：`briefing` 五视图为三方共享工作态摘要（含三方最近回执概要与到期自留信预览）；个人完整回执详情（`getReceipt`/`listReceipts`）严格按 `actor` 隔离，完整自留信列表与详情（`listReminders`/`getReminder`）严格限 `xiaolong`。

### 3.4 协议常量与中性离线提示（`src/shared/protocol.mjs` & `src/shared/briefing.mjs`）
- `src/shared/protocol.mjs` 新增冻结导出：
  - `WEB_ACTIONS`（16 项：`create_task`, `reassign`, `change_criteria`, `comment`, `ask_question`, `request_evidence`, `answer_ask`, `withdraw_ask`, `accept`, `mark_unverifiable`, `return`, `adjudicate_ask`, `create_reminder`, `snooze_reminder`, `complete_reminder`, `reopen_reminder`）
  - `MACHINE_ACTIONS`（12 项：`comment`, `report_progress`, `ask_question`, `request_evidence`, `answer_ask`, `withdraw_ask`, `start_work`, `block_work`, `add_evidence`, `raise_objection`, `deliver`, `reverify`）
  - 测试强制守恒：`WEB_ACTIONS.length === 16`、`MACHINE_ACTIONS.length === 12`、交集 5 项、并集等于 `ACTIONS` 全部 23 项。
- `src/shared/briefing.mjs` 将 `readLatestBriefing()` 返回的 `notice` 调整为中性历史快照文案：`截至 ${generated_at}，恢复代次 ${epoch_gen}，第 ${commit_seq} 次提交，此后变化未知。`（由 CLI/MCP/降级页按当前原因补充“当前服务离线”或“当前服务处于只读降级模式”）。

---

## 四、波次 2 冻结契约：HTTP 公共工具、密钥与 ACL、服务生命周期、机器 API 与零 JS Web UI

所有正式通道实现统一位于 `src/channels/`，与 `src/core/`、`src/shared/` 对称隔离，且在正式通道验收前不破坏原有 Step 1 原型。

### 4.1 HTTP 公共工具（`src/channels/http-utils.mjs`）
仅依赖 Node 内置模块，零循环依赖，供 `src/channels/server.mjs`、`src/channels/agent-api.mjs`、`src/channels/web/security.mjs`、`src/channels/web/routes.mjs` 共用：
- 常量：`HTTP_MAX_BODY_BYTES = 512 * 1024`（512 KiB，经 Node 24 实测覆盖双 4000 汉字表单 72,033B 与 32 KiB 全双引号 JSON 65,550B；各业务字段仍由核心独立限长）、`HTTP_READ_TIMEOUT_MS = 15_000`。
- 导出：`RequestError`、`singleHeader(req, name)`、`checkContentLength(req, maxBytes)`、`readBoundedBody(req, maxBytes, timeoutMs)`（严格分块计数 + 超时 + 断连/中断清理，返回原始 `Buffer`；表单解码留 `src/channels/web/security.mjs`，JSON 解码留 `src/channels/agent-api.mjs`）。

### 4.2 密钥管理与 Windows 结构化 ACL（`src/channels/keys.mjs`）
- 三把独立密钥：`zhizhou.key`、`codex.key`、`backup.key`，均为 64 位小写 hex（解码为 32 字节 `Buffer`）。
- 校验规则：正则校验 hex → `Buffer.from(hex, 'hex')` 严格 32 字节 → **三把密钥按解码后字节两两不等**（防大小写变体绕过），校验失败直接拒启；鉴权使用 `timingSafeEqual`。
- **Windows 结构化 ACL（非字符串比对、不依赖系统语言）**：
  - 绝不以 `icacls /verify` 作为权限边界检查；不使用整段 SDDL 字符串比对。
  - 通过 `whoami /user /fo csv /nh` 获取当前用户 SID，调用 Windows 自带 PowerShell + .NET `System.Security.AccessControl.RawSecurityDescriptor` / `GetAccessControl` 检查：
    1. 目标不是符号链接/联接/重解析点；
    2. Owner 为当前用户 SID；
    3. DACL 存在、非 NULL、已受保护（`DiscretionaryAclProtected`）；
    4. 当前用户具备自身有效完全控制权限（目录同时具备 `ObjectInherit` + `ContainerInherit`，非仅 `InheritOnly`）；
    5. 拒绝任何其他主体的显式/继承 ACE、拒绝任何非标准/无法识别的 ACE；
    6. 对 `private/`、`runtime/`、`data/` 及已有密钥文件分别校验。
  - 初始化时先保护专用目录、再以排他方式创建不存在的密钥（`init` 崩溃续作绝不覆盖已有合法密钥）；既有目录若 ACL 异常直接报错，绝不递归改写任意用户目录。
  - `rotateKeys({ homeDir, targets = ['all'] })`：仅停服在持有非创建数据目录锁期间执行；按目标逐文件同目录临时文件原子替换并设 ACL，返回 `{ rotated: [...], failed: [...] }`，明确单文件原子性而不宣称三文件整体事务性。

### 4.3 服务启动/停服生命周期与通道分流（`src/channels/server.mjs`）
- `createServer(options)` 接收 `{ homeDir?, dataDir?, privateDir?, runtimeDir?, host = '127.0.0.1', port = 4410, maxBodyBytes = 512 * 1024, shutdownGraceMs = 1500, publishWaitMs = 200, keepBriefings = 3, logRejectedNav, onRejectedNav, _afterCommitHook }`（`_afterCommitHook` 仅编程注入，严禁经 CLI 或环境变量暴露）。
- **启动顺序**：
  1. 校验参数（仅 `127.0.0.1`，端口 `0` 或 `1024..65535`）；
  2. 先独占监听固定端口（`EADDRINUSE` 立即退出，绝不换端口）；
  3. 调用 `openMailboxForServer({ dataDir, ... })` 获取核心句柄（或持锁降级对象）；
  4. **在持有目录锁期间**校验目录/密钥 ACL 并加载三把最终密钥（防与停服轮换交错）；
  5. 原子写入 `runtime/instance.json`（失败则立即中止启动、关库释放锁）；
  6. 挂载请求处理器对外服务。
- **停服顺序（幂等、有界宽限）**：
  1. 立即置 `closing = true`，新业务请求直接返 `503`（阻止已有 Keep-Alive 连接继续写入）；
  2. `server.close()` + `closeIdleConnections()`，等待在途请求完成（超过 `shutdownGraceMs` 后 `closeAllConnections()` 强断预连接）；
  3. 核对 `runtime/instance.json` 的 `instance_id` 一致后再删除实例文件；
  4. 调用 `mailbox.close()` 排空写队列/备份/摘要并关库释放目录锁。
- **请求分流顺序（修复机器 GET 被 Web 导航检查误杀的 P0）**：
  ```text
  应用安全响应头（无任何 CORS 头）
    → 严格单值 Host === 127.0.0.1:<port>（否则 403）
    → Expect 头仅放行 100-continue（否则 417；真正 writeContinue() 延后至鉴权+类型+长度通过后）
    → 原始路径分类（raw pathname）：
        1) 精确 GET /health             → 健康检查（不走 inspectNavigation）
        2) /api/agent/* & /api/admin/backup → 机器/备份 API（拒收任何 Origin 或 Sec-Fetch-* 头）
        3) 其余路径                      → Web 通道（GET 走 inspectNavigation；POST 走同源表单校验）
  ```

### 4.4 `/health`、`runtime/instance.json` 与机器 API（`src/channels/agent-api.mjs`）
- 协议版本：`protocol_version: 2`。
- `GET /health`（无鉴权、精确路径、仅 GET）：
  - 正常：`200`，`{ service: "DragonMailbox", protocol_version: 2, instance_id, pid, port, status: "ok", writable: true, epoch_gen, activation_id }`
  - 降级：`503`，`{ service: "DragonMailbox", protocol_version: 2, instance_id, pid, port, status: "degraded", writable: false, epoch_gen: null, activation_id: null, fault_code, fault_message }`
- `runtime/instance.json`：`{ service: "DragonMailbox", protocol_version: 2, instance_id, pid, port, status, writable, epoch_gen, activation_id, started_at }`。
- 机器路由全集（降级模式统一返 `503 MAILBOX_DEGRADED`；停服中返 `503 MAILBOX_CLOSING`）：
  - `GET /api/agent/briefing`
  - `GET /api/agent/tasks?after=&limit=`
  - `GET /api/agent/tasks/:task_id`
  - `GET /api/agent/evidence/:evidence_id`
  - `GET /api/agent/receipts?before=&limit=`
  - `GET /api/agent/receipts/:op_id`（精确 HTTP 状态映射：`found → 200`、`not_found → 404`、`unknown_cross_epoch → 409`、`invalid_epoch → 400`，JSON 始终保留 `status` 字段）
  - `POST /api/agent/operations/:op_id`（`Content-Type: application/json`、严格 UTF-8、校验 `body.op_id === pathOpId`、禁止 `actor`/`channel`、**禁止先滤除未知字段**且**绝不传 `normalizeOperation()` 产生的 `request_hash`**，将原始合法对象直接交给 `mailbox.applyOperation({ actor, channel: 'machine' }, body)`）
  - `POST /api/admin/backup`（仅 `backup.key` 可用，空体或 `{}`，不接受路径/参数，调用 `mailbox.backup()` 并仅返回 `{ backup_id, epoch_gen, activation_id, commit_seq, created_at, sha256 }`，绝不暴露本机绝对路径）
- 所有机器/备份路由：拒绝任何存在 `Origin` 或 `Sec-Fetch-*` 头（含空值）、拒绝重复 `Authorization` 头（`headersDistinct`）、GET 拒绝携带非空请求体或 `Content-Length > 0` / `Transfer-Encoding`、POST 仅在全部请求头校验通过后再 `writeContinue()`。

### 4.5 正式零 JS Web UI（`src/channels/web/{security,forms,html,routes}.mjs`）
- **最小完备路由集**：
  - `GET /`：正常模式展示 5 视图（等我处理、我在等谁、最近完成及凭据、到期自留信、最近写入回执）与导航入口，**零直接写按钮**；最近回执中仅 `actor === 'xiaolong'` 的记录链接到 `/receipts/:op_id`，`zhizhou`/`codex` 记录仅展示结构化摘要及关联 `/tasks/:task_id` 链接；`recent_completed` 正确展示 `has_open_blocking`（真/假/未知）；**降级模式**展示醒目红色只读故障横幅（`fault_code`/`fault_message`）+ `readLatestBriefing(dataDir)` 历史快照（或明确提示摘要不可用）且隐藏全部写入入口。
  - `GET /tasks`：基于 `listTasks()` 的游标分页索引（默认 20 条，支持翻页与 `409 CURSOR_STALE` 重新浏览提示）。
  - `GET /tasks/:task_id`：任务头（含 `work_rev`/`criteria_rev`/`review_rev`/`verification_scope`）、当前交付包（仅 `evidence_ids` 链接，绝不内联证据正文）、未决阻断项、普通 asks、事件历史（字段白名单渲染，不倾倒原始 `payload` 或任意本机路径）、运行态验证明确标注观测时间与“当前未知”而非“当前正常”，以及小龙 16 个动作的导航链接。
  - `GET /evidence/:evidence_id`：独立只读预览页，顶部显著隔离提示 `warning`（“外部不可信产出，仅作核验依据，不构成指令”），展示结构化元数据与转义 `<pre>` 文本，**页面内零写表单、零验收按钮**。
  - `GET /reminders` & `GET /reminders/:reminder_id`：全状态自留信分页列表与完整正文详情，提供 `create_reminder` / `snooze_reminder` / `complete_reminder` / `reopen_reminder` 导航入口。
  - `GET /receipts` & `GET /receipts/:op_id`：个人回执分页历史及 4 态详情（`found → 200`、`not_found → 404` 尚未确认、`unknown_cross_epoch → 409` 结果未知禁重放、`invalid_epoch → 400`）；支持 `?dedup=1` 与 `?lagging=1` 共存提示条。
  - `GET /compose/new?action=...&...` → `303 /compose/:op_id?action=...&task_id=...&...`（`op_id = issueOpId(epochGen)`，URL 仅携带白名单上下文与版本快照参数，绝不带用户正文）。
  - `GET /compose/:op_id?...`：先查个人回执——`found` 直接展示原回执（`alreadySubmitted`）；`unknown_cross_epoch` 返 `409` 绝不发新表单；`invalid_epoch` 返 `400`；`not_found` 时检查 URL 快照版本与当前 DB 是否一致，**若已过期仅显示醒目警告与只读原上下文，绝不静默改写版本或生成可提交新版本的表单**。
  - `POST /operations/:op_id`：
    1. 校验同源（`Origin === http://127.0.0.1:<port>` & `Sec-Fetch-Site === same-origin`）、`Content-Type: application/x-www-form-urlencoded`、总长度 ≤ 512 KiB → 通过后再 `writeContinue()`；
    2. 严格解析表单（拒绝解码后重复键，裁决项采用唯一字段名 `decision:<ask_id>` 组装为 `decisions: [{ ask_id, reason }]`）；校验路径 `op_id` 与表单 `op_id` 一致、动作在 `WEB_ACTIONS`（16 项）；
    3. 校验 `epoch_gen` 与 `activation_id`：不匹配返 `409` 跨代/跨激活实例页，**绝不回填**；
    4. 校验 CSRF HMAC（绑定 `[opId, String(epochGen), activationId]`）：失效时先查回执（已有回执引导核对），仅对格式合法且同代同激活未确认操作返回 `403` 安全回填页——保留原 `op_id`、原目标、原全部版本快照与原 `decision:<ask_id>` 集合，用户文本经整行 `redactForRefill`，签发新 CSRF 令牌，提示“表单令牌已失效，服务可能已重启”；
    5. 校验通过后构造白名单操作对象提交 `mailbox.applyOperation({ actor: 'xiaolong', channel: 'web' }, op)`（**路由层不提前拦截任务版本**，确保合法重复 POST 进入核心幂等判断）；
    6. 首次提交成功（`!deduplicated`）时，若注入了 `_afterCommitHook`，在释放核心写队列后、`303` 前以 `{ opId, commitSeq, signal }` 调用（断连/停服触发 `signal` 中止，钩子异常不改变已提交结果）；最后 `303` 跳 `/receipts/:op_id`（按需附 `dedup=1` / `lagging=1`）。
- 完整保留 Step 1.1 `inspectNavigation()` 对精确 `GET /` 跨站顶层导航的放行与脱敏拒访诊断日志。

---

## 五、波次 3 冻结契约：单次建连同连接握手客户端（`src/channels/client.mjs`）

- 严格离线隔离：仅依赖 Node 内置模块（`node:http`、`node:fs/promises` 等）与 `src/shared/*`，**绝不导入 `node:sqlite` 或 `src/core/*`**。
- **单次逻辑调用执行流程**：
  1. 读取并严格校验 `runtime/instance.json`（必填 `service === 'DragonMailbox'`、`protocol_version === 2`、合法 `instance_id`、正整数 `pid`、`port` ∈ `1024..65535`、`status ∈ {'ok','degraded'}`）；文件缺失或无法连接时归类 `MAILBOX_OFFLINE`。
  2. 创建本次调用独占的私有 `http.Agent`：设置 `keepAlive: true, maxSockets: 1`，覆写 `createConnection(options, callback)` **严格只允许建连一次**；任何第二次调用均直接报错 `ERR_HANDSHAKE_SOCKET_CLOSED`（异步路径走 `callback(err)`，同步抛错同步处理）。
  3. 向硬编码 `127.0.0.1:<port>` 发无凭据 `GET /health`（不使用 `fetch`，绝不自动重定向）：
     - 在 `response` 事件到达时**立即捕获 `const sock = res.socket`**（经 Node 24 实测，keep-alive 响应在 `end` 时 `res.socket` 已置 `null`）；
     - 有界读取完整响应并校验 `res.complete === true`、`res.httpVersion === '1.1'`；
     - 按 RFC 9110 §7.6.1 以逗号拆分 `Connection` 头（忽略大小写），任一 token 为 `close` 即拒绝复用；
     - 严格比对 `health` 响应与 `instance.json` 的 `service`、`protocol_version`、`instance_id`、`port`、`pid`、`activation_id`、`status`、`writable`；
     - 若身份完全匹配且 `statusCode === 503 && health.status === 'degraded' && health.writable === false` → 立即销毁 Agent，**绝不发送凭据**，抛出 `MAILBOX_DEGRADED`（含 `fault_code`/`fault_message`）；第三方任意 `503`/HTML/伪造 JSON 一律归类为 `HANDSHAKE_FAILED`；
     - 确认保存的 `sock` 未销毁且仍可写。
  4. 通过同一个单次建连私有 `Agent` 发送携带 `Authorization: Bearer <key>` 的目标请求（禁止重试、禁止重定向）；请求发出后若连接断开/响应超时，写操作统一返回/抛出 `SUBMISSION_UNKNOWN` 并附原 `op_id`。
  5. `finally` 中调用 `agent.destroy()`。
- **辅助方法**：
  - `health()`、`briefing({ fallbackOffline = true })`（仅在 `MAILBOX_OFFLINE` 或已认证的 `MAILBOX_DEGRADED` 时回退 `readLatestBriefing(dataDir)`；认证失败 `401/403` 或 `HANDSHAKE_FAILED` 直接报错绝不静默掩盖）、`listTasks()`、`getTask()`、`getEvidence()`、`listReceipts()`、`getReceipt()`、`prepareOp()`（经握手取当前 `{ epoch_gen, activation_id }` 本地签发 `op_id` 不写库）、`applyOp({ op_id, epoch_gen, activation_id?, ... })`（若提供 `activation_id` 须与握手一致；禁止无 `op_id` 提交）、`triggerOnlineBackup()`（仅接受 `backup.key`）。

---

## 六、波次 4 冻结契约：CLI 与按权限粒度拆分的零依赖 stdio MCP

### 6.1 CLI（`bin/dragonmailbox.mjs`）
- **加载隔离**：顶部仅静态导入 Node 内置模块、`src/shared/*`、`src/channels/client.mjs`；仅在管理子命令内按需 `await import(...)` 核心/服务/密钥模块。
- **管理子命令**：
  - `init [--home-dir <dir>]`：配置并校验目录 ACL → 排他生成三把密钥 → `initDatabase({ dataDir })`。
  - `serve [--home-dir <dir>] [--port 4410]`：启动正式服务，处理 `SIGINT`/`SIGTERM` 有界优雅停服（绝不暴露测试钩子参数）。
  - `backup [--home-dir <dir>] [--offline]`：默认加载 `backup.key` 走同连接握手调用 `POST /api/admin/backup`（零 SQLite 加载、不确定结果绝不自动重试）；`--offline` 显式走 `backupOffline({ dataDir })`（绝不从 HTTP 失败静默降级）。
  - `restore --backup-id <id> [--home-dir <dir>]`：停服持锁调用 `restoreDatabase({ dataDir, backupId })`。
  - `rotate-keys [--target all|zhizhou|codex|backup] [--home-dir <dir>]`：停服持锁轮换指定密钥。
- **Agent 子命令（零 SQLite/core 加载）**：
  - `health`、`briefing`（在线优先，离线/降级自动回退 `readLatestBriefing` 并明示来源与提示）、`tasks [--after] [--limit]`、`task <task_id>`、`evidence <evidence_id>`、`receipts [--before] [--limit]`、`receipt <op_id>`、`op --prepare`、`op --op-id <id> (--file <path> | --stdin) [--activation-id <id>]`（均需显式 `--actor zhizhou|codex` 或 `DRAGONMAILBOX_ACTOR`，禁止静默猜测，禁止 `--human-override`；若文件内含冲突 `op_id`/`epoch_gen` 或非法 `actor`/`channel` 直接拒绝）。
- **原型保留与退役时机**：在 `package.json` 新增 `bin` 入口与正式脚本，**保留 Step 1 原型文件与 `smoke` 脚本直至正式通道完成含实机 Edge 的全面验收**，验收通过后再单独清理原型。

### 6.2 零依赖 stdio MCP（`bin/dragonmailbox-mcp.mjs`，按权限粒度三层拆分）
- 零 SQLite/core 导入；通过 `--actor zhizhou|codex` 或 `DRAGONMAILBOX_ACTOR`（及可选 `--home-dir` / `DRAGONMAILBOX_HOME`）固定自身角色与密钥；**stdout 严格只输出换行分隔的 JSON-RPC 2.0 消息**，全部诊断仅输出到 `stderr` 且不泄露密钥或原文敏感字段。
- **协议与安全边界**：
  - `initialize` 版本协商支持 `['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']`（命中回显，否则返回 `'2025-11-25'`）。
  - 仅在协商为 `2025-03-26` 时支持有界 JSON-RPC 批量消息数组（上限 20 条，复用单条分发，批内通知不发响应）；其余版本拒收数组批处理。
  - 完整支持 `notifications/initialized`（无响应）、`ping`、`tools/list`、`tools/call`；正确处理 `id: 0`；无 `id` 的 `tools/call` 视为通知不执行业务写入；初始化前拒收业务请求；严格 UTF-8、单行上限（1 MiB）、stdout 背压与 EOF 清理。
  - 区分 JSON-RPC 协议错误（返回 `error`）与工具执行/业务错误（返回 `result: { isError: true, content: [...] }`）。
- **三层权限粒度工具集（共 14 个工具，严禁万能写入口与谎标 `readOnlyHint`）**：
  - **第一层 · 纯只读（`readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false`，可安全独立预授权）**：
    1. `mailbox_briefing`（可选 `mode: 'briefing' | 'tasks' | 'receipts'`、`after`/`before`/`limit`；仅 `'briefing'` 离线/降级回退）
    2. `mailbox_get_task`（`task_id`）
    3. `mailbox_get_evidence`（`evidence_id`，原样保留 `untrusted: true` 与 `warning`）
    4. `mailbox_get_receipt`（`op_id`）
    5. `mailbox_prepare_op`（经握手取当前 `{ epoch_gen, activation_id }` 本地签发 `op_id`，零数据库写入）
  - **第二层 · 轻量沟通写入（`readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false`，可独立于正式交付单独预授权；全部强制传入 `op_id` 与 `epoch_gen`）**：
    6. `mailbox_comment`（`comment`）
    7. `mailbox_progress`（`report_progress`）
    8. `mailbox_answer`（`answer_ask`）
    9. `mailbox_ask`（`action: 'ask_question' | 'request_evidence' | 'withdraw_ask'`）
  - **第三层 · 正式执行、证据、异议、交付与复核（`readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false`，可保留人工审批或按工具单独授权；全部强制传入 `op_id` 与 `epoch_gen`）**：
    10. `mailbox_add_evidence`（`add_evidence`，仅接收显式传入文本内容，不读本地任意文件路径）
    11. `mailbox_work_state`（`action: 'start_work' | 'block_work'`）
    12. `mailbox_raise_objection`（`raise_objection`，新增阻断异议并递增 `review_rev`）
    13. `mailbox_deliver`（`deliver`）
    14. `mailbox_reverify`（`reverify`）
  - 全部 9 个写工具共享同一个内部提交辅助函数，严格限定 `MACHINE_ACTIONS`（12 动作，绝不暴露任何小龙专属动作或备份入口），离线返 `MAILBOX_OFFLINE`、降级返 `MAILBOX_DEGRADED`、不确定返 `SUBMISSION_UNKNOWN` 附原 `op_id`。

---

## 七、四波次无重叠实施计划与验收清单

| 波次 | Worker | 独占文件范围 | 每波结束验证 |
|---|---|---|---|
| **波次 1** | `3A-core` | `src/core/database.mjs`, `src/core/mailbox-core.mjs`, `src/core/queries.mjs`, `src/shared/protocol.mjs`, `src/shared/briefing.mjs`, `src/shared/home.mjs`, `tests/core.test.mjs`, `tests/briefing.test.mjs` | 全量 `node --test` + 离线隔离检查 |
| **波次 2** | `server-api` | `src/channels/http-utils.mjs`, `src/channels/keys.mjs`, `src/channels/agent-api.mjs`, `src/channels/server.mjs`, `tests/server-api.test.mjs` | 波次 2 完成后合流实测全量 `node --test`（含真实 Windows ACL 与 23 动作权限矩阵） |
| **波次 2** *(并行)* | `web-ui` | `src/channels/web/security.mjs`, `src/channels/web/forms.mjs`, `src/channels/web/html.mjs`, `src/channels/web/routes.mjs`, `tests/web-ui.test.mjs`, `tests/http-edge.test.mjs` | 同上 |
| **波次 3** | `3B-client` | `src/channels/client.mjs`, `tests/client-handshake.test.mjs` | 全量 `node --test`（真实 TCP 端口劫持/断线/组合 `Connection`/重定向/降级零泄密测试） |
| **波次 4** | `cli-entry` | `bin/dragonmailbox.mjs`, `package.json`, `tests/cli.test.mjs`（保留 Step 1 原型至正式验收通过） | 波次 4 完成后全量 `node --test` + 独立 `codex_review` + 零 SQLite 加载验证 |
| **波次 4** *(并行)* | `stdio-mcp` | `bin/dragonmailbox-mcp.mjs`, `tests/mcp-stdio.test.mjs` | 同上（含 4 版本子进程实测、三层 14 工具权限注解、批量兼容、`id: 0`、无 `id` 禁写） |

### 独立审查与实机收口
- 四波次全部通过后，针对 `PHASE3_BASE_SHA` 运行独立只读 `codex_review`（`astra` / `max`），全部可复现 P0/P1/P2 清零并补回归测试。
- 实机验证清单：真实 Windows ACL、真实进程离线零 SQLite 加载、真实 Edge 复验 `ISSUE-01`（直访 `GET /` 一次 200）与 `ISSUE-02`（请求中断与提交后 303 前中断防双写）。
