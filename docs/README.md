# DragonMailbox

Windows 本机跨对话任务信箱，面向「小龙（ChatGPT 网页端 / Edge）× 纸舟（本机 AGY）× Codex（本机）× 用户」四方协作。目标是在换新对话、重启电脑后，无需翻旧聊天或让用户充当传话员，即可还原：**做完了什么（含可核验凭据与观测时间）、还欠谁答复、还有什么待处理、以及写给下次自己的提醒信**。

> **设计底线**：任何故障都不能把“未知”显示成“完成”，不能把“历史证据”冒充成“当前正常”，也不能把一次不确定的提交诱导成重复写入。

## 核心特性与边界

- **零外部 npm 依赖**：基于 Windows 11 + Node.js 24+（实测 `v24.16.0`），直接使用内置 `node:sqlite`（SQLite `3.53.0`，含原生 Online Backup）、`node:http`、`node:net`、`node:crypto`、`node:test`。
- **不改第三方 AGY，不靠后台模型常驻**：独立轻量回环服务（`127.0.0.1`），与长期记忆 `DragonMemory` 隔离，不做后台健康监控探针；Windows 自启跟随现有 [DragonHub](https://github.com/tomicelibu556-sys/DragonHub) 的 20 秒延迟策略。
- **验收一致性与防漂移**：6 张 `STRICT` 表 + 不可变触发器；以 `criteria_rev` / `review_rev` / `work_rev` 与不可变交付包防止旧页误验收、交接 ABA 竞争与跨范围/跨目标证据混用；验收后失败复核保留原验收结论并自动生成阻断项置顶。
- **单写者、分代恢复与离线不失忆**：Windows 命名管道目录独占锁；禁止缺失数据库时静默建空库；以整数二元组 `(epoch_gen, commit_seq)` 标识版本，按代隔离数据库目录 `generations/<gen>/DragonMailbox.db` + 两态 `epoch_gen.json`；本机 Agent 离线只读经过 SHA-256 校验的当前代版本化快照 `briefing.<gen>.<seq>.json`（不加载 SQLite，绝不跨代回退）。
- **面向 Edge 自动化的零 JS 原生网页**：服务端一次直出语义化 HTML、原生 `<form>`、`303` PRG 永久回执页、稳定操作编号、服务重启 CSRF 失效安全回填（整行脱敏）及严格 Fetch Metadata 防护。

## 当前研发进度

| 阶段 | 内容 | 状态 |
|---|---|---|
| **Step 1** | 真实 Edge 最小通路验证原型（零 JS 原生表单 + `303` 回执 + CSRF 重启回填 + 幂等） | 已完成，Edge 实机基本通过、跨对话读取成功 |
| **Step 1.1** | 修复精确 `GET /` 顶层导航 `403`、收紧同源/重复 Fetch Metadata、增脱敏拒因诊断 | 已完成并通过自动化回归 |
| **Phase 2A** | SQLite 六表 Schema、命名管道目录锁、`mode=rw` 严检开库、完整 23 动作事务引擎与五视图查询 | 已完成 |
| **Phase 2B** | 分代恢复状态机、独立只读连接 Online Backup、单快照合并摘要发布器、离线校验与真实子进程崩溃测试 | 已完成，经独立 `astra (max)` 审查并关闭全部 16 项 P1/P2，**83/83 测试全绿** |
| **Phase 3** | 正式零 JS Web 界面、独立机器 API（`zhizhou.key` / `codex.key` + 同连接 `/health` 握手）、CLI/MCP 接入 `mailbox-core` | 待启动 |
| **Phase 4** | 与 `DragonHub` 生命周期集成及 4 场景全链路实机闭环 | 待启动 |

### 保留问题台账

- **`ISSUE-01`（Edge 直接访问 `403`）**：已在 Step 1.1 修复并覆盖自动化矩阵，待实机 Edge 复核直接访问一次返回 `200`（可设 `DRAGONMAILBOX_LOG_REJECTED_NAV=1` 排查）。
- **`ISSUE-02`（真实 Edge 请求真正中断）**：上传未完中断、已提交未收 `303` 中断、重开原编号防重尚未在真实 Edge 实测，保留至 Phase 3 接入正式 Core 后闭环验证。

## 快速开始

环境要求：Windows 11、Node.js `>= 24.0.0`（无需运行 `npm install`）。

```powershell
# 运行全量自动化测试（覆盖数据库、事务、摘要、崩溃恢复与 Step 1.1 Edge 冒烟，共 83 项）
npm test

# 启动第 1 步 Edge 最小通路验证服务（默认监听 http://127.0.0.1:4410/）
npm run smoke

# 可选：开启脱敏导航拒因诊断日志
$env:DRAGONMAILBOX_LOG_REJECTED_NAV='1'; npm run smoke
```

实机 Edge 6 步验证步骤见 [Step 1 Edge 实机验收手册](./step1-edge-smoke.md)。

## 项目结构

```text
DragonMailbox/
  bin/
    smoke-server.mjs          # Step 1 最小验证服务命令行入口
  db/
    schema.sql                # 正式 6 张 STRICT 表、索引与不可变触发器
  src/
    core/
      database.mjs            # 命名管道目录锁、显式建库、mode=rw 严检开库、代次锚点
      operations.mjs          # 统一事务引擎 applyInTransaction / applyNormalizedInTransaction
      queries.mjs             # 四态回执、任务详情、不可信证据与单快照五视图摘要查询
      publisher.mjs           # 单实例串行合并摘要发布器（含同代防回退与 Windows 重试）
      recovery.mjs            # 独立连接 Online Backup、两态代次标记与分代恢复状态机
      mailbox-core.mjs        # initDatabase / openMailbox / restoreDatabase 总装入口
    shared/                   # 离线安全层（零 SQLite、零 src/core 反向依赖）
      content.mjs             # 高可信敏感词硬拒收、整行脱敏、UTF-8 限长与 SHA-256
      protocol.mjs            # 枚举常量、OP-<epoch_gen>-<uuid>、规范化与 request_hash
      briefing.mjs            # 离线摘要 8 步校验读取器 readLatestBriefing
    web/
      security.mjs            # Fetch Metadata 导航矩阵、安全头、非 Cookie HMAC-CSRF
      html.mjs                # 零 JS 语义化 HTML 模板
      routes.mjs              # Step 1 PRG 路由与幂等回执处理
    server.mjs                # Step 1 HTTP 服务工厂与限时优雅停服
    smoke-store.mjs           # Step 1 独立临时回执存储（不承担正式库迁移）
  tests/                      # 83 项 node:test 自动化与真实子进程崩溃测试
  docs/                       # 全部项目文档（统一存放于此目录）
```

## 文档导航

| 文档 | 说明 |
|---|---|
| [usage-architecture.md](./usage-architecture.md) | 总体使用架构、四角色契约、两阶段互批记录与已拍板决策 |
| [phase2-core-design.md](./phase2-core-design.md) | Phase 2 冻结设计契约（六表、23 动作矩阵、分代恢复、版本化摘要、Step 1.1 导航矩阵） |
| [core-api.md](./core-api.md) | `mailbox-core` 与 `src/shared/*` 开发者接口参考（供 Phase 3 Web/机器 API/CLI/MCP 接入） |
| [phase2-verification.md](./phase2-verification.md) | Phase 2 验收报告（83/83 实测结果、独立审查 16 项修复闭环与未结台账） |
| [step1-edge-smoke.md](./step1-edge-smoke.md) | 第 1 步真实 Edge 5 分钟 6 步实机验收手册 |
