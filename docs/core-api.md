# DragonMailbox Core & Shared API 参考（Phase 2 + Phase 3 现行接口）

本文档汇总 Phase 2 与 Phase 3 已落地并验收通过的核心编程接口与离线安全层接口，供正式通道（`src/channels/`）、CLI/MCP 与后续集成直接调用。

> **依赖红线**：`src/shared/*`、`src/channels/client.mjs`、`bin/dragonmailbox-mcp.mjs` 与常规 Agent CLI 子命令严禁导入 `node:sqlite` 或 `src/core/*`，保证离线读取摘要与机器通信时不加载数据库引擎。

---

## 一、主入口：`src/core/mailbox-core.mjs`

### 1. `await initDatabase({ dataDir, epochGen = 1, activationId?, crashHook? })`
显式初始化全新数据目录（以 `acquireDirectoryLock(dataDir, { create: true })` 持有 Windows 命名管道目录锁，`finally` 释放）。
- 先写入 `init_pending.json` 预留 `(epoch_gen, activation_id)`，再建库、写 `active` 标记、删 `init_pending.json` 并尝试发布初始摘要。
- 若初始化中途崩溃，再次调用 `initDatabase({ dataDir })` 可按 `init_pending.json` 安全续作并复用原 `activation_id`（仅在确认缺失/损坏/schema/锚点故障时隔离半截目录，I/O 或权限异常原样抛出）；若无 `init_pending.json` 却存在未知代次目录则硬拒绝。
- **返回**：`{ dataDir, epochGen, activationId, commitSeq, briefingSynced, briefingLagging }`（若主库已激活仅摘要磁盘 I/O 失败，仍返回成功并置 `briefingLagging: true`）。

### 2. `await openMailbox({ dataDir, publishWaitMs = 200, keepBriefings = 3 })`
打开已初始化的信箱实例（默认不可创建目录锁 `create: false`，持续持有直至 `close()` 完成；任何打开失败均清理资源、释放锁并抛错）。
- 若检测到 `epoch_gen.json` 处于 `restoring`，自动按原 `activation_id` 安全续作未完成恢复；若备份源丢失或哈希/锚点不符则停写抛错。
- 严格校验主库存在、非空、6 张 `STRICT` 表、外键、代次锚点，并校验同激活身份磁盘摘要未领先于主库（否则抛 `ERR_DB_BEHIND_BRIEFING`）。
- **返回冻结控制器对象 `mailbox`**（含只读属性 `mode: 'active'`、`epochGen`、`activationId`）：
  - `await mailbox.applyOperation(ctx, op)`：入队前同步校验并冻结 `ctx` 与 `op`，单写队列内执行 `BEGIN IMMEDIATE`，提交后释放写队列再限时等待摘要发布。返回 `{ statusCode, deduplicated, commit_seq, receipt, result, briefing_synced, briefing_lagging, briefing_last_published }`。
  - `mailbox.getReceipt(ctx, opId)`：返回 `{ status: 'found', receipt, result }` \| `{ status: 'not_found' }` \| `{ status: 'unknown_cross_epoch' }` \| `{ status: 'invalid_epoch' }`。
  - `mailbox.listReceipts(ctx, { before?, limit = 20 } = {})`：按 `ctx.actor` 严格隔离，按 `commit_seq DESC` 分页（`before` 为正安全整数，`limit ∈ 1..50`），返回 `{ items, next_before }`。
  - `mailbox.getTask(ctx, taskId, opts?)`：
    - 省略 `opts` 返回完整 `{ task, events, asks, evidence_items }`（`evidence_items` 仅含元数据摘要，不含正文）或 `null`。
    - 传入 `opts` 支持 6 参数独立分页：`{ eventsLimit = 50, eventsBefore?, asksLimit = 50, asksBefore?, evidenceLimit = 50, evidenceBefore? }`（各 limit 上限 `100`；`eventsBefore` 为复合游标 `<commit_seq>:<event_index>`；`asksBefore`/`evidenceBefore` 为正整数行游标），返回含 `events_has_more`/`next_events_before`、`asks_has_more`/`next_asks_before`、`evidence_has_more`/`next_evidence_before` 的分页对象；机器通道（`channel === 'machine'`）强制 1.5 MiB UTF-8 响应预算自动缩页，单条仍超限时抛 `413 RESPONSE_TOO_LARGE`。
  - `mailbox.listTasks(ctx, { after?, limit = 20 } = {})`：单只读快照按 `updated_at DESC, task_id DESC` 分页，游标为绑定 `activation_id` 与 `commit_seq` 的 base64url JSON（列表变更后返 `409 CURSOR_STALE`）；每项含 `has_open_blocking: boolean`。返回 `{ items, next_after, commit_seq }`。
  - `mailbox.listReminders(ctx, { after?, limit = 20 } = {})` 与 `mailbox.getReminder(ctx, reminderId)`：**仅允许 `xiaolong`**（机器通道返 `403 FORBIDDEN`），返回全状态自留信分页列表或单条完整正文。
  - `mailbox.getEvidence(ctx, evidenceId)`：返回完整不可变证据记录，固定附加 `{ untrusted: true, warning }` 不可信边界标记，或 `null`。
  - `mailbox.getBriefing(ctx)`：在单只读 SQLite 快照内返回 `{ epoch_gen, activation_id, generated_at, commit_seq, views }`（`recent_completed` 每项包含 `has_open_blocking: boolean`）。
  - `await mailbox.backup()`：登记在途备份队列，使用独立只读 SQLite 连接执行原生 `sqlite.backup()`，核验副本完整后写清单。返回 `{ backupId, backupPath, manifestPath, manifest }`。
  - `await mailbox.close()`：幂等关闭——先拒新请求（`503 MAILBOX_CLOSING`）→ 排空写队列与在途备份 → 关闭发布器 → 关库 → 释放命名管道目录锁。

### 3. `await openMailboxForServer({ dataDir, publishWaitMs = 200, keepBriefings = 3 })`
供正式服务端启动使用的持锁降级入口：
- 若 `dataDir` 不存在（`DATA_DIR_MISSING`）、非目录（`DATA_DIR_INVALID`）、目录锁冲突（`EDATADIRLOCKED`）、磁盘 I/O 或权限错误（`ERR_DB_IO` / `ERR_DB_PERMISSION`）或未分类编程错误 → 清理资源、释放锁并直接抛错。
- 若目录存在且已持锁，但命中可归类数据故障（`ERR_EPOCH_MARKER` / `ERR_RESTORE_FAILED` / `ERR_DB_MISSING` / `ERR_DB_CORRUPT` / `ERR_DB_SCHEMA` / `ERR_DB_ANCHOR` / `ERR_DB_BEHIND_BRIEFING`）→ 关闭已打开的 DB/发布器并**保持持有目录锁**，返回冻结降级句柄 `{ mode: 'degraded', dataDir, epochGen: null, activationId: null, faultCode, faultMessage, close() }`。
- 正常打开时返回与 `openMailbox()` 相同的冻结 `mode: 'active'` 控制器。

### 4. `await backupOffline({ dataDir })`
停服离线一致性备份入口（持不可创建目录锁）：
- 若 `epoch_gen.json` 处于 `restoring` 直接抛 `ERR_RESTORE_IN_PROGRESS`（不触发自动续恢复）；
- 以 `readOnly: true` 严格校验主库并确认未落后于同代有效摘要后执行原生 `createOnlineBackup()`。

### 5. `await restoreDatabase({ dataDir, backupId })`
持不可创建目录独占锁从已验证备份恢复至全新代次目录 `data/generations/<previous_gen + 1>/DragonMailbox.db`，递增 `epoch_gen`、写 `activate_epoch` 锚点、切换 `active` 并尝试重建摘要。
- **返回**：`{ dataDir, epochGen, activationId, commitSeq, backupId, briefingSynced, briefingLagging }`。

### 6. 目录锁与 SQLite 错误分类（`src/core/database.mjs`）
- `acquireDirectoryLock(dataDir, { create = false } = {})`：默认不创建目录（缺失抛 `DATA_DIR_MISSING`，非目录/符号链接异常抛 `DATA_DIR_INVALID`）；非创建模式在获取命名管道后二次核验 `canonicalDir`、`dev`、`ino` 未被替换。
- `classifySqliteError(cause)`：按 SQLite 主错误码低字节将 `ERR_SQLITE_ERROR` 分类为 `ERR_DB_CORRUPT`（11/24/26）、`ERR_DB_IO`（10/14）与 `ERR_DB_PERMISSION`（3/8/23），其余 SQL/编程错误保持原错不降级。

---

## 二、离线安全层：`src/shared/*`

### 1. `src/shared/home.mjs`
- `getDefaultHomeDir(env?)`：Windows 默认返回 `%LOCALAPPDATA%\DragonMailbox`（非 Windows 为 `~/.local/share/DragonMailbox`）。
- `resolveHomeLayout(homeDir?, env?)`：按显式参数 > `DRAGONMAILBOX_HOME` > 默认路径返回冻结布局 `{ homeDir, dataDir, privateDir, runtimeDir, instancePath, keyPaths: { zhizhou, codex, backup } }`。

### 2. `src/shared/briefing.mjs`
- `await readLatestBriefing(dataDir)`：离线读取当前 `active` 代次最大有效 `briefing.<gen>.<seq>.json`（校验大小上限 512KB、严格 UTF-8、格式版本、5 视图齐全、SHA-256 及返回前复核 `epoch_gen.json`）。
  - 成功返回：`{ status: 'ok', briefing, filePath, notice }`（`notice` 为中性历史快照文案：`截至 <generated_at>，恢复代次 <epoch_gen>，第 <commit_seq> 次提交，此后变化未知。`）
  - 不可用返回：`{ status: 'unavailable', reason, message }`（`reason`：`missing_marker` / `invalid_marker` / `restoring` / `read_failed` / `no_valid_briefing` / `epoch_changed`）
- 辅助导出：`BRIEFING_FORMAT_VERSION`、`BRIEFING_MAX_BYTES`、`BRIEFING_FILENAME_RE`、`computeBriefingDigest`、`getBriefingsDir`、`getBriefingFilePath`、`readEpochMarker`、`validateEpochMarker`、`validBriefings`。

### 3. `src/shared/protocol.mjs`
- `validateContext(ctx)`：仅接受 `{ actor: 'xiaolong', channel: 'web' }` 或 `{ actor: 'zhizhou' | 'codex', channel: 'machine' }`，否则抛 `MailboxError(403, 'FORBIDDEN')`。
- `issueOpId(epochGen)` / `parseOpId(opId)` / `isEntityId(value)`：签发与解析 `OP-<epoch_gen>-<UUIDv4>` 及实体 ID 校验。
- `normalizeOperation(input)`：校验动作与白名单字段、拒收客户端伪造的 `actor`/`channel`、保留有意义缩进、执行敏感内容检测、计算确定性 `request_hash`。
- 导出 `MailboxError` 与全部枚举常量（`ACTORS`、`CHANNELS`、`ACTIONS` [23]、`WEB_ACTIONS` [16]、`MACHINE_ACTIONS` [12]、`TASK_STATUSES`、`ASK_KINDS`、`REMINDER_STATUSES`、`VERIFICATION_SCOPES`）。

### 4. `src/shared/content.mjs`
- 常量：`TITLE_LIMIT`（120）、`BODY_LIMIT`（4000）、`EVIDENCE_MAX_BYTES`（32768）。
- 函数：`detectHighConfidenceSecret(text)`、`redactForRefill(text, maxLength)`、`assertNoHighConfidenceSecret(fields)`、`normalizeLineEndings(text)`、`utf8ByteLength(text)`、`sha256Hex(input)`。

---

## 三、动作矩阵与关键字段速查（共 23 个动作）

> `context` 仅由服务端可信通道构造，所有 `operation` 均需包含 `op_id`、`epoch_gen`、`action`。

| 分组 | `action` | 允许角色 | 必选版本/状态约束 |
|---|---|---|---|
| **任务定义** | `create_task` | `xiaolong` | `assignee ∈ {'zhizhou','codex'}` |
| | `reassign` | `xiaolong` | 非 `accepted`，可选 `work_rev`，须切换至另一机器角色 |
| | `change_criteria` | `xiaolong` | 非 `accepted`，可选 `criteria_rev`，递增 `criteria_rev` 与 `review_rev` 并清交付 |
| **协作沟通** | `comment` | 三方 | `task_id`、`body` |
| | `report_progress` | `zhizhou` / `codex` | `task_id`、`body`（不改状态） |
| | `ask_question` / `request_evidence` | 三方 | `task_id`、`assigned_to`、`body` |
| | `answer_ask` | `ask.assigned_to` | 仅普通未决 `ask` |
| | `withdraw_ask` | `ask.raised_by` | 仅普通未决 `ask`（严禁撤回 `blocking` 项） |
| **执行与证据** | `start_work` / `block_work` | 当前 `assignee` | 必填 `work_rev` |
| | `add_evidence` | `zhizhou` / `codex` | 必填 `criteria_rev`、UTF-8 ≤ 32768 字节、无高危秘密 |
| | `raise_objection` | `zhizhou` / `codex` | 生成 `blocking` 异议（`assigned_to='xiaolong'`），递增 `review_rev` |
| | `deliver` | 当前 `assignee` | 必填 `work_rev`、`criteria_rev`、`evidence_ids`（校验同任务、同条件版本、同验证范围与目标一致） |
| **复核与验收** | `reverify` | `zhizhou` / `codex` | 必填 `criteria_rev`、`delivery_event_id`、`result ('pass'|'fail')`；自动派生 `is_independent`；校验范围/目标一致 |
| | `accept` / `mark_unverifiable` | `xiaolong` | 仅 `ready_for_review`；必填 `criteria_rev`、`delivery_event_id`、`review_rev`；有未决阻断项时 `decisions` 须精确覆盖全部 `ask_id`；递增 `review_rev` 与 `work_rev` |
| | `return` | `xiaolong` | 必填 `expected_status`（`ready_for_review`/`unverifiable`/`accepted`）、`criteria_rev`、`delivery_event_id`、`review_rev`、`reason`；递增 `review_rev` 与 `work_rev` |
| | `adjudicate_ask` | `xiaolong` | 仅未决 `blocking` 项（`objection` / `review_failure`），必填 `reason` |
| **自留信** | `create_reminder` | `xiaolong` | `title`、`body`、可选 `task_id` |
| | `snooze_reminder` / `complete_reminder` / `reopen_reminder` | `xiaolong` | 必填 `reminder_id`、`revision`（`snooze_reminder` 另必填 ISO 时间戳 `snoozed_until`） |

---

## 四、常见错误码（`MailboxError` / 系统错误）

| HTTP / 状态码 | `code` | 含义 |
|---|---|---|
| `400` | `INVALID_OPERATION` / `INVALID_OP_ID` / `INVALID_EPOCH` / `INVALID_LIMIT` / `INVALID_CURSOR` | 参数缺失、格式非法、重复、分页参数/游标非法或伪造身份字段 |
| `400` | `EVIDENCE_TOO_LARGE` / `SECRET_REJECTED` | 证据超出 32768 UTF-8 字节或命中高可信凭据硬拒收 |
| `403` | `FORBIDDEN` | 角色与通道不匹配或无权执行该动作/读取完整自留信 |
| `404` | `TASK_NOT_FOUND` / `ASK_NOT_FOUND` / `REMINDER_NOT_FOUND` | 目标记录不存在 |
| `409` | `EPOCH_MISMATCH` / `OP_CONFLICT` / `CURSOR_STALE` | 跨代操作、同 `op_id` 不同内容冲突或列表快照已更新 |
| `409` | `WORK_REV_MISMATCH` / `CRITERIA_REV_MISMATCH` / `DELIVERY_MISMATCH` / `REVIEW_REV_MISMATCH` / `REVISION_MISMATCH` | 并发乐观锁版本过期 |
| `409` | `INVALID_STATE` / `DECISIONS_MISMATCH` / `ASK_KIND_MISMATCH` / `EVIDENCE_MISMATCH` / `EVIDENCE_SCOPE_MISMATCH` / `EVIDENCE_TARGET_MISMATCH` / `VERIFICATION_SCOPE_MISMATCH` / `TARGET_REF_MISMATCH` | 状态、裁决集合、证据范围或目标不一致 |
| `413` | `RESPONSE_TOO_LARGE` | 单条任务详情或批量响应超出 1.5 MiB 响应预算 |
| `503` | `MAILBOX_CLOSING` / `MAILBOX_DEGRADED` | 实例正在关闭或处于持锁只读降级模式，拒绝业务请求 |
| 系统错误 | `EDATADIRLOCKED` / `DATA_DIR_MISSING` / `DATA_DIR_INVALID` / `ERR_DB_BEHIND_BRIEFING` / `ERR_RESTORE_IN_PROGRESS` / `ERR_EPOCH_MARKER` / `ERR_RESTORE_FAILED` / `ERR_DB_MISSING` / `ERR_DB_CORRUPT` / `ERR_DB_SCHEMA` / `ERR_DB_ANCHOR` / `ERR_DB_IO` / `ERR_DB_PERMISSION` | 目录锁冲突、数据目录缺失/非目录、可归类数据/恢复故障或底层 I/O/权限异常 |
