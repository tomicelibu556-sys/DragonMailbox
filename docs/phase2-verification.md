# DragonMailbox 第二阶段（Step 1.1 + Phase 2A/2B）验收报告

- **验收结论**：**通过（自动验证 83/83 全绿，独立 `astra (max)` 代码审查 9 项 P1 与 7 项 P2 全部修复并补齐回归测试）**
- **日期**：2026-12-27
- **运行环境**：Windows 11，Node.js `v24.16.0`，SQLite `3.53.0`（原生 `node:sqlite`，零外部 npm 依赖）
- **基线提交**：`28f5d0d9a210f164b18382edeeab507ba1d8a05a`（Step 1 归档与 Phase 2 冻结设计基线）
- **关联文档**：
  - [usage-architecture.md](./usage-architecture.md)（已同步 3 项架构升级）
  - [phase2-core-design.md](./phase2-core-design.md)（Phase 2 冻结设计契约）
  - [step1-edge-smoke.md](./step1-edge-smoke.md)（第 1 步实机手册）

---

## 一、交付物与代码体量审计（零依赖、零范围越界）

未修改 `DragonHub`，未修改 Windows 登录自启项（维持跟随 `DragonHub` 20 秒延迟），未遗留后台常驻进程。

### 1.1 生产模块清单
| 文件 | 行数 | 职责 |
|---|---:|---|
| `db/schema.sql` | 133 | 6 张 `STRICT` 表、复合外键、枚举 `CHECK`、6 个查询索引与 4 个不可变触发器 |
| `src/core/database.mjs` | 224 | Windows 命名管道目录独占锁、显式初始化、`mode=rw`/`ro` 缺库拒建、Pragma 核验与 `activate_epoch` 锚点 |
| `src/core/operations.mjs` | 459 | 统一事务写入 `applyInTransaction` / `applyNormalizedInTransaction`，完整 19 任务动作 + 4 提醒动作矩阵、幂等、版本锁与交付/复核范围目标校验 |
| `src/core/queries.mjs` | 163 | 四态回执查询、任务详情、不可信证据独立读取、单只读快照 `captureBriefing`（5 视图，严格排除 `unverifiable` 出现在已完成视图） |
| `src/core/publisher.mjs` | 162 | 单实例串行合并摘要发布器、同代提交号防回退校验、`EPERM/EBUSY` 有限重试重命名、保留最近 3 份有效摘要 |
| `src/core/recovery.mjs` | 255 | 原生 `node:sqlite` 独立只读连接 Online Backup、两态 `epoch_gen.json`、分代恢复状态机与崩溃续作、失败孤立文件清理 |
| `src/core/mailbox-core.mjs` | 261 | `initDatabase`（含中断可续作 `init_pending.json`）、`openMailbox`（入队前冻结输入、同代防回退校验、摘要滞后不关库）、`restoreDatabase` 总装 |
| `src/shared/content.mjs` | 141 | 共享高可信敏感内容硬拒收（含 JSON `X-API-Key`/`Authorization`）与整行回填脱敏、UTF-8 字节与 SHA-256（不引入 `src/core` 或 SQLite） |
| `src/shared/protocol.mjs` | 196 | 枚举常量、`OP-<epoch_gen>-<uuid>` 签发解析、`normalizeOperation` 与确定性 `request_hash`（不引入 `src/core` 或 SQLite） |
| `src/shared/briefing.mjs` | 124 | 离线只读摘要读取器 `readLatestBriefing(dataDir)`（8 步校验、损坏跳过、返回前复核代次标记、绝不跨代回退、不引入 SQLite） |
| `src/web/security.mjs`（更新） | 221 | Step 1.1 精确 `GET /` 顶层导航矩阵、同源元数据一致性校验、重复头拦截、复用 `src/shared/content.mjs` |
| `src/server.mjs`（更新） | 200 | 接入 `req.url` 精确导航校验与受控枚举/路由类别脱敏拒因诊断 |

### 1.2 测试套件清单
| 测试文件 | 行数 | 用例数 | 覆盖重点 |
|---|---:|---:|---|
| `tests/database.test.mjs` | 341 | 23 | Windows 特殊路径（中文/空格/`#`/`%`）、缺库/空库/错误 schema/缺锚点拒开、不可变触发器、命名管道大小写归一化与 `SIGKILL` 释放锁 |
| `tests/operations.test.mjs` | 711 | 16 | 全部动作权限与对称角色互换、交接 ABA `work_rev`、交付/复核范围与目标校验、空证据 `criteria_rev` 强校验、退回版本与状态锁、`unverifiable` 隔离、失败复核双序竞争、事务回滚、JSON 认证头拒收 |
| `tests/briefing.test.mjs` | 335 | 10 | 当前代数字排序、损坏/伪造跳过、读取期切代复核重试、单快照合并发布、保留 3 份、`EPERM/EBUSY` 重试、超时不阻断业务、同代提交号防回退 |
| `tests/recovery.test.mjs` | 398 | 13 | 写入并发期 Online Backup 真实副本核验、分代恢复、6 个真实子进程强退恢复演练（`before_commit`/`after_commit`/`after_restoring`/`during_copy`/`after_anchor`/`after_active`）、备份损坏/外键违例拒恢、清单失败清理孤立 `.db`、激活后摘要 `ENOSPC` 不重耗代次 |
| `tests/core.test.mjs` | 237 | 5 | `initDatabase` 中断续作、100 并发同 `op_id` 幂等、入队前冻结调用者对象、高并发写入与多次 `backup()` 交错、关闭排空与目录锁释放、主库落后于同代摘要拒启、摘要滞后不阻断建库/开库 |
| `tests/step1-edge-smoke.test.mjs` | 614 | 16 | Step 1 全量冒烟 + Step 1.1 导航矩阵、同源残缺/矛盾头拒绝、跨站带查询串首页拒绝、诊断脱敏防泄密 |
| `tests/fixtures/crash.mjs` | 35 | — | 真实 Node 子进程崩溃注入辅助 |

---

## 二、协作流水与独立审查闭环（全链路 `gpt-6.3-astra` / `max`）

| 环节 | 执行者 / 批次 | 模型与档位 | 结果 |
|---|---|---|---|
| Phase 2 两轮互批定案 | `codex_discuss`（`01a2b6f7-0833-7412-bc3c-847fd67fdb6f`） | `gpt-6.3-astra` / `max` | 零阻塞分歧，产出冻结契约 |
| Step 1.1 Edge 导航补丁 | 主协调者直改 + 自动验测 | — | 13/13 原测扩展通过 |
| Phase 2A（`core-db` + `core-ops`） | `batch-20261227-185519-7a6c` → 断网后按原 `session_id` 续跑 `batch-20261227-200915-8429` | `gpt-6.3-astra` / `max` | 零范围越界，51/51 通过 |
| Phase 2B（`core-recovery` 总装） | `batch-20261227-202213-ad3e`（`20261227-202213-e5c5`） | `gpt-6.3-astra` / `max` | 零范围越界，79/79 通过 |
| 独立代码审查 | `codex_review`（`20261227-203725-991a`） | `gpt-6.3-astra` / `max` | **0 个 P0**，检出 9 个 P1 与 7 个 P2（均经实测复现） |
| 审查修复与最终回归 | 主协调者逐项修复 + 补写回归用例 | — | **16/16 审查项全修**，全量 **83/83 通过** |

### 独立审查修复清单（9 项 P1 + 7 项 P2 全部关闭）
1. **[P1] 同代提交号防回退**：`publisher.mjs` 与 `mailbox-core.mjs` 启动/发布时检测同激活身份磁盘摘要，若主库 `commit_seq` 落后于有效摘要直接抛 `ERR_DB_BEHIND_BRIEFING` 拒启停写。
2. **[P1] 在线备份独立连接**：`createOnlineBackup()` 对文件型主库自动打开独立只读 `DatabaseSync` 连接执行 `sqlite.backup()`，彻底消除与活连接 `BEGIN IMMEDIATE` 并发的 `ERR_SQLITE_ERROR`。
3. **[P1] 初始化中断可续作**：`initDatabase()` 先写 `init_pending.json` 预留代次与 `activation_id`，中途崩溃后再次调用可校验并复用或隔离半截库续作，仍严拒无标记的不明既有库。
4. **[P1] 激活与摘要发布失败解耦**：`initDatabase()`、`restoreDatabase()`、`openMailbox()` 在主库激活后若遇摘要磁盘 I/O 错误（如 `ENOSPC`），不再错误回退或关闭健康库，改以 `briefingLagging: true` 明确回报待重建。
5. **[P1] 交付与复核的证据范围/目标一致**：`deliver` 与 `reverify` 强校验引用证据的 `verification_scope` 与 `target_ref` 一致，并在 `recent_completed` 独立输出 `delivery_scope`、`delivery_target_ref` 与 `observed_scope`。
6. **[P1] 交付强绑 `criteria_rev`**：`deliver` 的 `criteria_rev` 改为必填，堵死修改条件后旧版空证据交付通过的漏洞。
7. **[P1] 退回强绑状态与版本**：`return` 强制要求 `expected_status`、`criteria_rev`、`delivery_event_id`、`review_rev`，且 `accept`/`mark_unverifiable` 必然递增 `review_rev` 与 `work_rev`，堵死旧退回撤销新交付或新验收结论。
8. **[P1] 无法验收不入已完成**：`recentCompleted()` 仅选 `accepted` 任务，`unverifiable` 仅留在 `waiting_for_xiaolong`。
9. **[P1] 拦截 JSON 认证请求头**：`src/shared/content.mjs` 补齐 JSON 格式 `"X-API-Key"` 与 `"Authorization": "Basic/Bearer ..."` 硬拒收与回填脱敏，同时放行占位示例。
10. **[P2] 退回递增 `work_rev`**：作废退回前准备的延迟工作/交付请求。
11. **[P2] 失败复核保留源交付信息**：`waiting()` 为阻断项独立输出 `source_delivery_event_id`、`source_criteria_rev`、`source_verification_scope`、`source_target_ref`。
12. **[P2] 入队前冻结调用者对象**：`mailbox.applyOperation()` 在进入异步 `writes` 队列前同步完成 `validateContext` 与 `normalizeOperation`。
13. **[P2] 备份失败清理孤立 `.db`**：副本核验或清单写入失败时一并清理临时文件与已重命名的孤立 `.db`。
14. **[P2] 同源导航元数据一致性校验**：拒绝同源缺少 `Mode`/`Dest` 或 `navigate + image`、`cors + document` 等矛盾组合。
15. **[P2] 跨站精确首页判定**：使用真实 `req.url` 精确比对 `'/'`，拒绝 `/?x=1`，并修正 `isAllowedNavigation(req)` 默认取 `req.url`。
16. **[P2] 拒因诊断日志脱敏**：仅记录固定路由类别与受控枚举白名单，未知路径或自定义头统一映射为 `<unknown>` / `<other>`。

---

## 三、实测验证证据

1. **全文件语法检查**：`bin/`、`src/`、`tests/` 全部 19 个 `.mjs` 文件执行 `node --check` 全部通过（exit 0）。
2. **离线模块依赖隔离验证**：扫描 `src/shared/{briefing,content,protocol}.mjs` 确认 0 处引入 `node:sqlite` 或 `src/core/*`，并成功独立动态加载。
3. **全量自动化测试（`node --test`）**：**83/83 通过，0 失败，0 跳过，总耗时 4.21 秒**。

---

## 四、保留未结项与下一阶段建议

| 编号 | 当前状态 | 说明与后续计划 |
|---|---|---|
| `ISSUE-01` | **代码已修复并自动验证，待真实 Edge 复测** | Step 1.1 已放行精确 `GET /` 顶层文档导航并加脱敏诊断日志（`DRAGONMAILBOX_LOG_REJECTED_NAV=1`），建议在实机 Edge 顺手复核直接访问是否一次直达 `200`。 |
| `ISSUE-02` | **继续保留未结** | 真实 Edge 下的请求真正中断（上传未完中断 / 已提交未收 `303` 中断 / 重开原编号防重）尚未实机验证，将在 Phase 3 Web 接入正式 `mailbox-core` 后一并完成真实 Edge 端到端闭环实测。 |

**下一阶段（Phase 3）建议**：将零 JS Web 通道、独立机器 API（`zhizhou.key` / `codex.key` + 同连接 `/health` 握手）、CLI/MCP 入口薄接入已通过验收的 `src/core/mailbox-core.mjs` 与 `src/shared/briefing.mjs`，并闭环验证 `ISSUE-01` 与 `ISSUE-02`。
