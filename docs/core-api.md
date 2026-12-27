# DragonMailbox Core & Shared API 参考（Phase 2 冻结接口）

本文档汇总 Phase 2 已落地并验收通过的核心编程接口，供 Phase 3 接入 Web 通道、机器 API 与 CLI/MCP 直接调用。

> **依赖红线**：`src/shared/*` 严禁导入 `node:sqlite` 或 `src/core/*`，保证离线 CLI/MCP 读取摘要时完全不加载数据库引擎。

---

## 一、主入口：`src/core/mailbox-core.mjs`

### 1. `await initDatabase({ dataDir, epochGen = 1, activationId?, crashHook? })`
显式初始化全新数据目录（持有 Windows 命名管道目录锁，`finally` 释放）。
- 先写入 `init_pending.json` 预留 `(epoch_gen, activation_id)`，再建库、写 `active` 标记、删 `init_pending.json` 并尝试发布初始摘要。
- 若初始化中途崩溃，再次调用 `initDatabase({ dataDir })` 可按 `init_pending.json` 安全续作并复用原 `activation_id`；若无 `init_pending.json` 却存在未知代次目录则硬拒绝。
- **返回**：`{ dataDir, epochGen, activationId, commitSeq, briefingSynced, briefingLagging }`（若主库已激活仅摘要磁盘 I/O 失败，仍返回成功并置 `briefingLagging: true`）。

### 2. `await openMailbox({ dataDir, publishWaitMs = 200, keepBriefings = 3 })`
打开已初始化的信箱实例（持续持有目录锁直至 `close()` 完成）。
- 若检测到 `epoch_gen.json` 处于 `restoring`，自动按原 `activation_id` 安全续作未完成恢复；若备份源丢失或哈希/锚点不符则停写抛错。
- 严格校验主库存在、非空、6 张 `STRICT` 表、外键、代次锚点，并校验同激活身份磁盘摘要未领先于主库（否则抛 `ERR_DB_BEHIND_BRIEFING`）。
- **返回冻结控制器对象 `mailbox`**：
  - `await mailbox.applyOperation(ctx, op)`：入队前同步校验并冻结 `ctx` 与 `op`，单写队列内执行 `BEGIN IMMEDIATE`，提交后释放写队列再限时等待摘要发布。返回 `{ statusCode, deduplicated, commit_seq, receipt, result, briefing_synced, briefing_lagging, briefing_last_published }`。
  - `mailbox.getReceipt(ctx, opId)`：返回 `{ status: 'found', receipt, result }` \| `{ status: 'not_found' }` \| `{ status: 'unknown_cross_epoch' }` \| `{ status: 'invalid_epoch' }`。
  - `mailbox.getTask(ctx, taskId)`：返回 `{ task, events, asks, evidence_items }`（`evidence_items` 仅含元数据摘要，不含正文）或 `null`。
  - `mailbox.getEvidence(ctx, evidenceId)`：返回完整不可变证据记录，固定附加 `{ untrusted: true, warning }` 不可信边界标记，或 `null`。
  - `mailbox.getBriefing(ctx)`：在单只读 SQLite 快照内返回 `{ epoch_gen, activation_id, generated_at, commit_seq, views }`。
  - `await mailbox.backup()`：登记在途备份队列，使用独立只读 SQLite 连接执行原生 `sqlite.backup()`，核验副本完整后写清单。返回 `{ backupId, backupPath, manifestPath, manifest }`。
  - `await mailbox.close()`：幂等关闭——先拒新请求（`503 MAILBOX_CLOSING`）→ 排空写队列与在途备份 → 关闭发布器 → 关库 → 释放命名管道目录锁。

### 3. `await restoreDatabase({ dataDir, backupId })`
持目录独占锁从已验证备份恢复至全新代次目录 `data/generations/<previous_gen + 1>/DragonMailbox.db`，递增 `epoch_gen`、写 `activate_epoch` 锚点、切换 `active` 并尝试重建摘要。
- **返回**：`{ dataDir, epochGen, activationId, commitSeq, backupId, briefingSynced, briefingLagging }`。

---

## 二、离线安全层：`src/shared/*`

### 1. `src/shared/briefing.mjs`
- `await readLatestBriefing(dataDir)`：离线读取当前 `active` 代次最大有效 `briefing.<gen>.<seq>.json`（校验大小上限 512KB、严格 UTF-8、格式版本、5 视图齐全、SHA-256 及返回前复核 `epoch_gen.json`）。
  - 成功返回：`{ status: 'ok', briefing, filePath, notice }`
  - 不可用返回：`{ status: 'unavailable', reason, message }`（`reason`：`missing_marker` / `invalid_marker` / `restoring` / `read_failed` / `no_valid_briefing` / `epoch_changed`）
- 辅助导出：`BRIEFING_FORMAT_VERSION`、`BRIEFING_MAX_BYTES`、`BRIEFING_FILENAME_RE`、`computeBriefingDigest`、`getBriefingsDir`、`getBriefingFilePath`、`readEpochMarker`、`validateEpochMarker`。

### 2. `src/shared/protocol.mjs`
- `validateContext(ctx)`：仅接受 `{ actor: 'xiaolong', channel: 'web' }` 或 `{ actor: 'zhizhou' | 'codex', channel: 'machine' }`，否则抛 `MailboxError(403, 'FORBIDDEN')`。
- `issueOpId(epochGen)` / `parseOpId(opId)`：签发与解析 `OP-<epoch_gen>-<UUIDv4>`。
- `normalizeOperation(input)`：校验动作与白名单字段、拒收客户端伪造的 `actor`/`channel`、保留有意义缩进、执行敏感内容检测、计算确定性 `request_hash`。
- 导出 `MailboxError` 与全部枚举常量（`ACTORS`、`CHANNELS`、`ACTIONS`、`TASK_STATUSES`、`ASK_KINDS`、`REMINDER_STATUSES`、`VERIFICATION_SCOPES`）。

### 3. `src/shared/content.mjs`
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
| `400` | `INVALID_OPERATION` / `INVALID_OP_ID` / `INVALID_EPOCH` | 参数缺失、格式非法、重复或伪造身份字段 |
| `400` | `EVIDENCE_TOO_LARGE` / `SECRET_REJECTED` | 证据超出 32768 UTF-8 字节或命中高可信凭据硬拒收 |
| `403` | `FORBIDDEN` | 角色与通道不匹配或无权执行该动作 |
| `404` | `TASK_NOT_FOUND` / `ASK_NOT_FOUND` / `REMINDER_NOT_FOUND` | 目标记录不存在 |
| `409` | `EPOCH_MISMATCH` / `OP_CONFLICT` | 跨代操作或同 `op_id` 不同内容冲突 |
| `409` | `WORK_REV_MISMATCH` / `CRITERIA_REV_MISMATCH` / `DELIVERY_MISMATCH` / `REVIEW_REV_MISMATCH` / `REVISION_MISMATCH` | 并发乐观锁版本过期 |
| `409` | `INVALID_STATE` / `DECISIONS_MISMATCH` / `ASK_KIND_MISMATCH` / `EVIDENCE_MISMATCH` / `EVIDENCE_SCOPE_MISMATCH` / `EVIDENCE_TARGET_MISMATCH` / `VERIFICATION_SCOPE_MISMATCH` / `TARGET_REF_MISMATCH` | 状态、裁决集合、证据范围或目标不一致 |
| `503` | `MAILBOX_CLOSING` | 实例正在关闭，拒绝新请求 |
| 系统错误 | `EDATADIRLOCKED` / `ERR_DB_BEHIND_BRIEFING` | 目录命名管道锁已被占用，或主库提交号落后于同代有效磁盘摘要 |
