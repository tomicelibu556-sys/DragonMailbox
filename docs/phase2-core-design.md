# DragonMailbox 第二阶段（Step 1.1 + Phase 2A/2B）详细设计与冻结契约

- **状态**：已与 Codex（`gpt-6.3-astra` / `max`）完成两轮互批并彻底收敛（零阻塞分歧），**待用户放行实施**
- **日期**：2026-12-27
- **讨论溯源**：Codex 会话 `01a2b6f7-0833-7412-bc3c-847fd67fdb6f`
  - Round 1：`C:\Users\Lenovo\agy_MCP_server\logs\20261227-180612-86f5.final.md`
  - Round 2：`C:\Users\Lenovo\agy_MCP_server\logs\20261227-181444-8d96.final.md`
- **基线环境（已实测）**：Windows 11，Node.js `v24.16.0`（零外部 npm 依赖），原生 `node:sqlite`（`DatabaseSync` + `backup()`，内置 SQLite `3.53.0`，无实验警告）。
- **延续约定**：后续所有 Markdown 写入 `C:\Users\Lenovo\DragonMailbox\docs\`；暂不改动 Windows 自启（跟随 `DragonHub` 现有 20 秒延迟）；严守六表与零过度抽象原则。

---

## 一、第 1 步实机反馈与保留问题台账

| 编号 | 状态 | 现象与处理安排 |
|---|---|---|
| `ISSUE-01` | 纳入 **Step 1.1** 修复 | 真实 Edge 直接访问返回 `403`，点击错误页「返回首页」后正常。代码核查发现 `src/web/security.mjs` 中 `cross-site`/`same-site` 顶层导航被拒，且 `singleHeader()` 对重复 `Sec-Fetch-Dest` 返回 `undefined` 导致 `!dest` 存在额外缺口。Step 1.1 明确放行精确 `GET /` 的 `navigate + document` 顶层导航、收紧子资源与重复头，并增加可开关拒因诊断日志。 |
| `ISSUE-02` | **继续保留未结** | 真实 Edge 下“请求真正中断（上传未完中断 / 已提交未收 `303` 中断 / 重开原编号防重）”尚未实机验证，保留在未结台账中，待后续真实 Edge 复测关闭。 |

---

## 二、总体编排（编排 X：阶段递进、零返工）

采用 **方案 β + 编排 X**：Web 全量页面改造、Machine API、CLI/MCP 与 `DragonHub` 生命周期集成留待 Phase 3；Phase 2 先把存储、核心事务、版本化离线摘要与备份恢复彻底打牢，内部按 **Step 1.1 → Phase 2A → Phase 2B** 递进验证：

1. **Step 1.1（独立小补丁）**：修复 Edge 直达 `403` 与 Fetch Metadata 缺口，加可开关拒因诊断，更新 `tests/step1-edge-smoke.test.mjs`。
2. **Phase 2A（Worker A + Worker B 并行）**：冻结并实现 SQLite 六表、`work_rev`、显式初始化与 `mode=rw` 缺库拒建、Windows 命名管道目录独占锁、完整动作权限矩阵、统一事务 `applyInTransaction()` 与摘要查询 `captureBriefing()`。
3. **Phase 2B（Worker C 总装）**：实现分代目录恢复（`generations/<gen>/DragonMailbox.db` + 两态 `epoch_gen.json` + 库内 `activate_epoch` 锚点）、原生 `node:sqlite` Online Backup、单快照版本化 `briefing` 异步合并发布与离线只读校验、`mailbox-core.mjs` 统一封装与真实子进程崩溃测试。

> `src/smoke-store.mjs` 保持独立并继续使用 `step1-smoke` 目录，不承担正式库迁移职责。

---

## 三、相较首版架构文档的 3 项实质升级

1. **正式版本坐标升级为整数二元组 `(epoch_gen, commit_seq)`**
   - `operation_receipts.commit_seq INTEGER PRIMARY KEY AUTOINCREMENT` 在同一库内单调递增，但恢复旧备份后新代次 `commit_seq` 可能小于旧代次历史最大值；所有比较与发布必须使用 `(epoch_gen, commit_seq)`。
2. **分代数据库目录 + 两态库外代次标记 + 库内激活锚点**
   - 物理布局采用 `data/generations/<epoch_gen>/DragonMailbox.db`，杜绝固定路径替换主库导致的 WAL 错位污染，并保留旧代现场供调查。
   - 库外 `data/epoch_gen.json` 仅允许 `active` 与 `restoring` 两态（含 `activation_id`）；库内以 `operation_receipts` 中的 `actor='system', action='activate_epoch'` 记录锚定当前代次，无需额外第 7 张表。
3. **增加 `work_rev` 并绑定 `OP-<epoch_gen>-<uuid>`**
   - `work_rev` 防止 `纸舟 → Codex → 纸舟` 交接时的 ABA 竞争，同时保持普通讨论不打断小龙验收（`review_rev` 独立维护）。
   - 操作编号嵌入代次 `OP-<epoch_gen>-<uuid>`，恢复旧备份后旧代编号缺失回执明确返回 `unknown_cross_epoch`，严禁被当成当前代新表单重签重放。

---

## 四、冻结的数据与行为契约

### 4.1 目录物理布局（正式数据目录 `%LOCALAPPDATA%\DragonMailbox\data`）

```text
data/
  epoch_gen.json                     # 两态标记：active | restoring（含 activation_id）
  .dragonmailbox.lock                # 诊断信息（真实进程生命周期锁由 Windows 命名管道承担）
  generations/
    1/DragonMailbox.db               # WAL + synchronous=FULL + foreign_keys=ON
    2/DragonMailbox.db               # 每次恢复切入全新代次目录，旧代只读留痕
  briefings/
    briefing.<epoch_gen>.<commit_seq>.json   # 当前代不可变版本化离线摘要（保留最新 3 份）
  backups/
    backup.<id>.db                   # node:sqlite Online Backup 副本
    backup.<id>.json                 # 备份清单（含 epoch_gen / commit_seq / sha256 / 校验记录）
```

### 4.2 六张核心表（SQLite `STRICT` + 外键 + `CHECK` + 不可变触发器）

| 表 | 关键新增与不变量 |
|---|---|
| `tasks` | `task_id`、`title`、`requirement`、`acceptance_criteria`、`criteria_rev`、`assignee`（必填 `zhizhou` \| `codex`）、`status`（7 态）、`current_delivery_event_id`（复合外键归属本任务）、`review_rev`、`work_rev`、`verification_scope`、`created_at`、`updated_at` |
| `events` | 只追加不可变（触发器禁止 `UPDATE`/`DELETE`）；含 `event_id`、`task_id`、`commit_seq`、`event_index`、`kind`、`actor`、`channel`、`body`、`payload_json`（`json_valid`）、`created_at`；正式交付为 `kind='delivery'` 不可变事件 |
| `asks` | 统一承接 `question`、`evidence_request`、`objection`（`blocking`）、`review_failure`（`blocking`，仅 Core 由失败复核自动生成，带 `source_event_id` 唯一约束）；含 `raised_by`、`assigned_to`、`status`（`open` / `answered` / `withdrawn` / `adjudicated`）、`resolution_note`、`resolved_by`、`resolved_event_id`、`resolved_at` |
| `evidence_items` | 只追加不可变（触发器禁止 `UPDATE`/`DELETE`）；含 `evidence_id`、`task_id`、`criteria_rev`、`criteria_ref`、`origin_path`、`observed_at`、`observed_by`、`target_ref`、`verification_scope`、`content`（UTF-8 ≤ 32768 字节）、`content_sha256`、`truncated` |
| `reminders` | 独立生命周期 `open` / `snoozed` / `done`，含 `snoozed_until`、`revision`、可选 `task_id`，不随任务关闭消失 |
| `operation_receipts` | `commit_seq INTEGER PRIMARY KEY AUTOINCREMENT`、`UNIQUE(actor, op_id)`、`epoch_gen`、`action`、`request_hash`、`status_code`、`result_json`、`committed_at`；含 `actor='system', action='activate_epoch'` 内部代次锚点记录，永久保留禁止常规清理 |

### 4.3 精确动作矩阵与关键规则

| Action | 小龙 (`web`) | 当前责任人 (`assignee`) | 另一名机器 Agent | 关键规则 |
|---|:---:|:---:|:---:|---|
| `create_task` | ✓ | — | — | 必选 `assignee ∈ {'zhizhou','codex'}`，初始 `status='open'` |
| `reassign` | ✓ | — | — | 仅小龙可执行；已验收须先退回；清除当前交付并回到 `open`，递增 `work_rev`（清交付时递增 `review_rev`） |
| `change_criteria` | ✓ | — | — | 仅小龙可执行；已验收须先退回；递增 `criteria_rev` + `review_rev`，清除旧交付回到 `open` |
| `comment` / `ask_question` / `request_evidence` | ✓ | ✓ | ✓ | 不改变 `review_rev` 与 `work_rev` |
| `answer_ask` | 被指定时 | 被指定时 | 被指定时 | 仅限 `assigned_to` 答复 `question` / `evidence_request` |
| `withdraw_ask` | 发起人 | 发起人 | 发起人 | 仅允许 `raised_by` 撤回未决非阻断 `question` / `evidence_request`，严禁撤回 `blocking` 项 |
| `report_progress` | — | ✓ | ✓ | 仅追加事件，不改任务状态 |
| `start_work` / `block_work` | — | ✓ | — | 校验 `work_rev` 并递增 |
| `add_evidence` | — | ✓ | ✓ | 绑定当前 `criteria_rev`，UTF-8 ≤ 32768 字节，服务端算哈希与 `observed_by`，过敏感词硬拒收 |
| `raise_objection` | — | ✓ | ✓ | 生成 `kind='objection', severity='blocking', assigned_to='xiaolong'`，递增 `review_rev` |
| `deliver` | — | ✓ | — | 校验 `work_rev`；所有 `evidence_ids` 必须存在、无重、同 `task_id`、且 `criteria_rev` 严格等于当前 `criteria_rev`；递增 `review_rev` |
| `reverify` | — | ✓ | ✓ | **两机均可执行**，强绑定 `delivery_event_id` + `criteria_rev`；服务端派生 `is_independent = (actor !== delivery_actor)`；若交付已被替换返 `409`；任一失败均自动生成 `review_failure` 阻断项并递增 `review_rev`（已验收任务保留 `accepted` 结论并置顶） |
| `accept` / `mark_unverifiable` | ✓ | — | — | 仅 `ready_for_review` 允许；强绑定 `criteria_rev + delivery_event_id + review_rev`；存在未决阻断项时必须逐项传 `{ ask_id, reason }[]` 且与当前集合完全一致 |
| `return` | ✓ | — | — | 允许从 `ready_for_review / unverifiable / accepted` 退回至 `returned`，必填理由，清除交付指针，保留未决阻断项 |
| `adjudicate_ask` | ✓ | — | — | 仅小龙可逐项裁决 `objection` / `review_failure`（必填理由），裁决后解除已验收置顶 |
| `create/snooze/complete/reopen_reminder` | ✓ | — | — | 校验 `revision`，独立生命周期 |

### 4.4 `OP-<epoch_gen>-<uuid>` 幂等与查询契约
- 写入时强制校验 `parseOpId(op_id).epoch_gen === operation.epoch_gen === current_epoch_gen`；动态权限校验必须放在 `(actor, op_id)` 幂等命中之后。
- `getReceipt(context, opId)` 返回明确结构化状态：
  - `found`：查到当前角色持久化回执
  - `not_found`：同代次未查到（尚未确认提交）
  - `unknown_cross_epoch`：`op_epoch_gen < current_epoch_gen` 且库中无记录（可能因恢复旧备份丢失，禁止重签/重放）
  - `invalid_epoch`：`op_epoch_gen > current_epoch_gen`（非法未来代次）

### 4.5 单写者、禁止自动建空库、备份恢复与摘要发布
- **目录独占锁**：`mkdir` 后对目录路径 `realpath` → 去尾分隔符 → Windows 下转小写 → SHA-256 派生命名管道 `\\.\pipe\DragonMailbox-lock-<32hex>`（`EADDRINUSE` / `EACCES` 均拒绝启动，后者保留权限错误诊断）；短命维护入口（`initDatabase` / `restoreDatabase`）在 `finally` 释放，`openMailbox()` 在排空写入/摘要/在途 `backup()` 并 `db.close()` 后释放。
- **禁止自动建空库**：`openMailbox()` 在持锁后核验文件存在与非零长度，使用 `pathToFileURL(absPath)` + `?mode=rw` 打开 `DatabaseSync`，校验 `application_id`、准确 `user_version`、六表与库内 `activate_epoch` 锚点，核对 `WAL` + `synchronous=FULL` + `foreign_keys=ON`。
- **备份与恢复**：`backup()` 使用 Node 24 原生异步 `sqlite.backup()` 写向新文件，随后只读打开备份副本核验 `integrity_check`、`foreign_key_check`、代次锚点与 `MAX(commit_seq)` 并写清单；`restoreDatabase()` 严格按维护模式 → 验备份 → 写 `restoring` 预留新代次 → 恢复到全新代次目录 → 写 `activate_epoch` 锚点 → 关开重验 → 切 `active` → 重建摘要执行，崩溃续作复用 `activation_id`。
- **版本化摘要**：单实例串行合并发布，同一个短只读 SQLite 事务内获取 `(epoch_gen, commit_seq)` 与受限体积摘要数据，`.tmp` → `sync` → `close` → 有限重试重命名，仅保留当前代最新 3 份；离线读取 `readLatestBriefing(dataDir)` 严格按当前 `active` 代次降序验证 SHA-256 与必填字段，返回前复核 `epoch_gen.json` 防切换竞争，绝不跨代回退。

---

## 五、冻结的模块清单与公共接口

```text
Step 1.1:
  src/web/security.mjs          # 精确 GET / 导航矩阵、重复头修复、可开关拒因诊断
  src/server.mjs                # 接入导航判定与诊断开关
  tests/step1-edge-smoke.test.mjs

Phase 2A (Worker A & Worker B 并行):
  Worker A:
    db/schema.sql               # 六表 STRICT Schema + 索引 + 不可变触发器
    src/core/database.mjs       # 命名管道目录锁、显式初始化、mode=rw 严检开库、WAL/FULL
    tests/database.test.mjs
  Worker B:
    src/shared/content.mjs      # 公共高可信敏感词检测、脱敏与字节限长（不导入 src/core）
    src/shared/protocol.mjs     # normalizeOperation / issueOpId / parseOpId / request_hash
    src/core/operations.mjs     # applyInTransaction(db, ctx, op)（完整动作矩阵与状态机）
    src/core/queries.mjs        # captureBriefing(db) + 5 视图/任务/证据/回执查询
    src/web/security.mjs        # 复用 src/shared/content.mjs，保持 Step 1 导出完全兼容
    tests/operations.test.mjs

Phase 2B (Worker C 总装):
  Worker C:
    src/core/recovery.mjs       # 两态 epoch_gen.json、分代恢复、Online Backup 与校验
    src/core/publisher.mjs      # 单实例串行合并发布器（限时等待，不占写队列）
    src/shared/briefing.mjs     # readLatestBriefing(dataDir) 离线校验与防切换复核
    src/core/mailbox-core.mjs   # initDatabase / openMailbox / restoreDatabase 总装
    tests/briefing.test.mjs
    tests/recovery.test.mjs
    tests/core.test.mjs
    tests/fixtures/crash.mjs    # 真实子进程崩溃注入辅助
```

### 冻结公共 API（`src/core/mailbox-core.mjs` & `src/shared/briefing.mjs`）
```js
initDatabase(options)
openMailbox(options)
restoreDatabase(options)
readLatestBriefing(dataDir)

// openMailbox() 返回实例：
mailbox.applyOperation(ctx, op)
mailbox.getReceipt(ctx, opId)
mailbox.getTask(ctx, taskId)
mailbox.getEvidence(ctx, evidenceId)
mailbox.getBriefing(ctx)
mailbox.backup()
mailbox.close()
```

---

## 六、Step 1.1 精确导航判定矩阵

| 请求 | 判定 |
|---|---|
| `same-origin` 正常 `GET` | 放行 |
| `none + navigate + document` 正常 `GET` | 放行 |
| `cross-site` / `same-site` + `navigate + document` | **仅放行精确 `GET /`**（拒绝 `/compose/*`、`/receipts/*`、`/health`） |
| 任意跨站 `iframe / image / script / fetch / no-cors` | 拒绝 `403` |
| 导航头重复、残缺或自相矛盾 | 拒绝 `403` |
| 完全无 Fetch Metadata 的本机工具 | 仅放行 `GET /health` |
| `POST` | 维持严格 `Host + Origin + Sec-Fetch-Site: same-origin + CSRF` |
