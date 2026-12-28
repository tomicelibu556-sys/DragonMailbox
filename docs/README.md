# DragonMailbox

Windows 本机跨对话任务信箱，面向「小龙（ChatGPT 网页端 / Edge）× remote 纸舟 × 本机 Codex × 用户」四方协作。正式入口为 `http://127.0.0.1:4410/`。换新对话或重启电脑后，可从信箱还原已完成事项及其凭据、观测时间、待答复事项和自留信。用户手动唤醒 remote 纸舟收信，纸舟按授权复用现有本机工具。

> **设计底线**：任何故障都不能把“未知”显示成“完成”，不能把“历史证据”冒充成“当前正常”，也不能把一次不确定的提交诱导成重复写入。

## 核心特性与边界

- **零外部 npm 依赖**：基于 Windows 11 + Node.js 24+（实测 `v24.16.0`），直接使用内置 `node:sqlite`（SQLite `3.53.0`，含原生 Online Backup）、`node:http`、`node:net`、`node:crypto`、`node:test`。
- **独立本机服务**。Phase 4 定案为 Windows 登录后延迟 `PT20S` 静默启动服务，桌面快捷方式「小龙信箱」按需打开网页，支持正常停服及取消、恢复自启。
- **验收一致性与防漂移**：6 张 `STRICT` 表 + 不可变触发器；以 `criteria_rev` / `review_rev` / `work_rev` 与不可变交付包防止旧页误验收、交接 ABA 竞争与跨范围/跨目标证据混用；验收后失败复核保留原验收结论并自动生成阻断项置顶。
- **单写者、分代恢复与离线不失忆**：Windows 命名管道目录独占锁；禁止缺失数据库时静默建空库；以整数二元组 `(epoch_gen, commit_seq)` 标识版本，按代隔离数据库目录 `generations/<gen>/DragonMailbox.db` + 两态 `epoch_gen.json`；本机 Agent 离线只读经过 SHA-256 校验的当前代版本化快照 `briefing.<gen>.<seq>.json`（不加载 SQLite，绝不跨代回退）。
- **面向 Edge 自动化的零 JS 原生网页**：服务端一次直出语义化 HTML、原生 `<form>`、`303` PRG 永久回执页、稳定操作编号、服务重启 CSRF 失效安全回填（整行脱敏）及严格 Fetch Metadata 防护。
- **极简四区首页**。Phase 4 默认纵向展示「待决定」「待验收」「最近来信」「愿望进度」，底部为 `[寄信] [全部愿望] [自留信] [最近寄出] [高级]`。寄信默认仅填标题和正文，仅限讨论。UUID、版本号和技术回执默认隐藏，详情按需展开并分页查看历史。

## 当前研发进度

| 阶段 | 内容 | 状态 |
|---|---|---|
| **Step 1** | 真实 Edge 最小通路验证原型（零 JS 原生表单 + `303` 回执 + CSRF 重启回填 + 幂等） | 已完成，Edge 实机基本通过、跨对话读取成功 |
| **Step 1.1** | 修复精确 `GET /` 顶层导航 `403`、收紧同源/重复 Fetch Metadata、增脱敏拒因诊断 | 已完成并通过自动化回归 |
| **Phase 2** | SQLite 六表、目录锁、23 动作事务引擎、分代恢复、在线备份与离线快照校验 | 已完成，经独立审查关闭 16 项 P1/P2，历史验收 **83/83** |
| **Phase 3** | 正式零 JS Web、机器 API、Windows ACL、CLI 与按权限分层的 stdio MCP（14 工具） | 历史自动化验收 **288/288**，已完成 0 号任务三方闭环、Codex MCP 7 项预授权和 7 项保留确认、隔离 Edge 实测。保留 Step 1 原型待正式通道验收后移除。 |
| **Phase 4** | 独立运行、极简四区信箱、双协作 Skill。用户手动唤醒 remote 纸舟，已彻底废弃 Hub 与后台自动调度。 | 已完成实施、4 轮独立复核签收（0 P0/P1/P2/P3）、自动化验证（全量 **315/315**，补测专项 **13/13**）与本机部署；待人工验证重启自启、桌面双击、Edge 视觉及双端 Skill 加载。见 [Phase 4 验收报告](./phase4-acceptance-report.md) 与 [异步协作架构](./async-collaboration-architecture.md)。 |

### 保留问题台账

- **`ISSUE-01`（Edge 直接访问 `403`）**：已在 Step 1.1 与 Phase 3 正式 Web 通道（`src/channels/web/security.mjs`）修复并覆盖自动化矩阵，待实机 Edge 复核直接访问 `http://127.0.0.1:4410/` 一次返回 `200`（可设 `DRAGONMAILBOX_LOG_REJECTED_NAV=1` 排查）。
- **`ISSUE-02`（真实 Edge 请求真正中断）**：Phase 3 正式通道已完成断连不写入、提交后 `303` 前断连凭原编号核对与幂等防重全自动回归（含仅限编程注入的 `_afterCommitHook` 压测），待实机 Edge 按 [Phase 3 验收报告](./phase3-verification.md) 完成闭环复验；实机验收通过后再一键移除保留的 Step 1 原型。

## 快速开始

环境要求为 Windows 11、Node.js `>= 24.0.0`，无需运行 `npm install`。以下命令从 `D:\DragonMailbox` 执行。

```powershell
# 运行全量自动化测试
npm test

# 初始化正式数据目录、受限 ACL 与三把独立密钥（默认位于 %LOCALAPPDATA%\DragonMailbox）
node bin/dragonmailbox.mjs init

# 前台启动正式服务，然后从本机 Edge 打开 http://127.0.0.1:4410/
npm start

# 手动收信时先检查在线态，再读取在线摘要并分页补查
node bin/dragonmailbox.mjs health
node bin/dragonmailbox.mjs briefing --actor zhizhou --no-offline-fallback
node bin/dragonmailbox.mjs tasks --actor zhizhou

# 启动按权限粒度拆分的 stdio MCP 服务（供 AGY / Codex 分别注册与分级预授权）
node bin/dragonmailbox-mcp.mjs --actor zhizhou
node bin/dragonmailbox-mcp.mjs --actor codex

# 保留回滚通道：启动 Step 1 最小验证服务（正式通道实机 Edge 验收通过后移除）
npm run smoke
```

### Phase 4 独立运行

首次使用先按上文初始化数据目录。以下命令按需执行。CLI 已加入 `PATH` 时，`node bin/dragonmailbox.mjs stop` 等价于 `dragonmailbox stop`，其他子命令同理。

```powershell
# 静默启动服务
node bin/dragonmailbox.mjs start-bg

# 已运行时直接打开首页，未运行时启动并等就绪后打开
node bin/dragonmailbox.mjs open

# 正常停服
node bin/dragonmailbox.mjs stop
```

创建桌面快捷方式或启用登录自启前，先构建 Windows 启动器。

```powershell
.\scripts\build-launcher.ps1
.\scripts\create-shortcut.ps1
```

自启延迟为 `PT20S`。登录后静默启动信箱服务，不弹黑框、不抢焦点、不打开网页。按需查询、安装或恢复、取消自启。

```powershell
.\scripts\autostart.ps1 status
.\scripts\autostart.ps1 install
.\scripts\autostart.ps1 uninstall
```

小龙从精确首页进入任务、证据与回执。若遇 `403 cross_site_blocked`，返回首页后站内点入，或在地址栏直接粘贴完整地址。服务返回 `503` 降级页时只读。小龙的安装和验收步骤见 [小龙信箱 Skill 使用说明](../skills/xiaolong-mailbox/README.md)。

实机 Edge 验收步骤见 [Phase 3 验收报告](./phase3-verification.md) 与 [Step 1 Edge 实机验收手册](./step1-edge-smoke.md)。

## 项目结构

```text
DragonMailbox/
  bin/
    dragonmailbox.mjs         # Phase 3 正式 CLI（Agent 命令零 SQLite 加载，管理命令按需动态导入）
    dragonmailbox-mcp.mjs     # Phase 3 零依赖 stdio MCP（4 版本协商、三层权限粒度 14 工具、1.5 MiB 预算控制）
    smoke-server.mjs          # [待实机验收后移除] Step 1 最小验证服务入口
  db/
    schema.sql                # 正式 6 张 STRICT 表、索引与不可变触发器
  scripts/                    # Windows 独立启动入口
    autostart.ps1             # 查看、安装或取消登录自启
    build-launcher.ps1        # 构建无控制台窗口的启动器
    create-shortcut.ps1       # 创建桌面「小龙信箱」快捷方式
  skills/
    dragonmailbox-inbox/
      SKILL.md                # remote 纸舟手动收信与协作回写
    xiaolong-mailbox/
      SKILL.md                # ChatGPT 网页端小龙的读写 Skill 草案
      README.md               # 安装、使用与验证
  src/
    launcher/
      DragonMailboxLauncher.cs # 无控制台窗口的 Windows 启动器入口
    core/
      database.mjs            # 命名管道目录锁（默认不可创建）、显式建库、mode=rw 严检开库、SQLite 错误分类
      operations.mjs          # 统一事务引擎 applyInTransaction / applyNormalizedInTransaction（23 动作）
      queries.mjs             # 四态回执、有界任务详情分页、任务/提醒/回执列表与单快照五视图摘要查询
      publisher.mjs           # 单实例串行合并摘要发布器（含同代防回退与 Windows 重试）
      recovery.mjs            # 独立连接 Online Backup、两态代次标记与分代恢复状态机
      mailbox-core.mjs        # initDatabase / openMailbox / openMailboxForServer / backupOffline / restoreDatabase
    shared/                   # 离线安全层（零 SQLite、零 src/core 反向依赖）
      home.mjs                # 默认数据根目录与路径布局解析
      content.mjs             # 高可信敏感词硬拒收、整行脱敏、UTF-8 限长与 SHA-256
      protocol.mjs            # 枚举常量、WEB_ACTIONS(16)/MACHINE_ACTIONS(12)、OP 编号、规范化与 request_hash
      briefing.mjs            # 离线摘要 8 步校验读取器 readLatestBriefing（中性历史快照提示）
    channels/                 # Phase 3 正式通道层
      http-utils.mjs          # 512 KiB 有界请求体读取、单值头与空体校验
      keys.mjs                # 三把独立密钥、Windows 结构化 ACL 核验与私密目录命名管道锁
      agent-api.mjs           # /health 非重放挑战证明、/api/agent/* 机器 API 与 /api/admin/backup
      server.mjs              # 端口先行监听、持锁降级服务、原始路径分流与限时优雅停服
      client.mjs              # 单次建连同连接握手客户端（零 SQLite/core/server 导入）
      web/
        security.mjs          # 精确 GET / 导航矩阵、同源检验、activation_id 绑定 HMAC-CSRF
        forms.mjs             # 严格表单解码、decision:<ask_id> 映射与安全回填
        html.mjs              # 零 JS 语义化 HTML 模板与只读降级故障页
        routes.mjs            # 小龙 16 动作 PRG 路由、版本锁定组合页与隔离证据预览
    web/                      # [待实机验收后移除] Step 1 原型 Web 路由与模板
    server.mjs                # [待实机验收后移除] Step 1 原型 HTTP 服务
    smoke-store.mjs           # [待实机验收后移除] Step 1 独立临时回执存储
  tests/                      # node:test 自动化、真实 Windows ACL 与子进程崩溃/断连测试
  docs/                       # 全部项目文档（统一存放于此目录）
```

## 文档导航

| 文档 | 说明 |
|---|---|
| [async-collaboration-architecture.md](./async-collaboration-architecture.md) | 当前定案。独立运行、极简四区、remote 纸舟手动收信、双 Skill 与验收条件。 |
| [纸舟收信 Skill](../skills/dragonmailbox-inbox/SKILL.md) | 在线核对、分页补查、授权内 Codex 协作和两阶段回写。 |
| [小龙信箱读写 Skill](../skills/xiaolong-mailbox/SKILL.md) · [安装说明](../skills/xiaolong-mailbox/README.md) | 网页端寄收信、回信、验收、防双写与新对话接续。 |
| [usage-architecture.md](./usage-architecture.md) | Phase 3 及更早的角色契约和讨论记录。当前部署与协作入口以 Phase 4 定案为准。 |
| [phase2-core-design.md](./phase2-core-design.md) | Phase 2 冻结设计契约（六表、23 动作矩阵、分代恢复、版本化摘要、Step 1.1 导航矩阵） |
| [phase3-channels-design.md](./phase3-channels-design.md) | Phase 3 通道整合冻结设计（持锁降级、Windows ACL、机器 API、Web UI、同连接客户端、CLI、三层 MCP） |
| [core-api.md](./core-api.md) | `mailbox-core` 与 `src/shared/*` 开发者接口参考（Phase 2 + Phase 3 现行契约） |
| [phase2-verification.md](./phase2-verification.md) | Phase 2 验收报告（83/83 实测结果、独立审查 16 项修复闭环） |
| [phase3-verification.md](./phase3-verification.md) | Phase 3 历史验收报告（288/288 实测结果、多轮独立审查签收、MCP 权限分级表与实机 Edge 验收步骤） |
| [step1-edge-smoke.md](./step1-edge-smoke.md) | 第 1 步真实 Edge 5 分钟 6 步实机验收手册 |
