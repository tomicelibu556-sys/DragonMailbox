# DragonMailbox v0 使用架构与多轮互批定案

- **状态**：架构已定案，Phase 2 核心与 Phase 3 正式通道（Web / 机器 API / 同连接客户端 / CLI / stdio MCP）已完成开发与独立审查签收，待实机 Edge 复验后转入 Phase 4（`DragonHub` 集成）
- **文档路径约定**：本项目后续所有 Markdown 文档统一写入 `docs/` 目录
- **日期**：2026-12-27
- **讨论参与方**：纸舟（本机 AGY） × 本机 Codex（`gpt-6.3-astra`）
- **讨论历程**：
  - 阶段一（基础互批）：`high` 推理两轮收敛（会话 `01a2b66a-b9b0-7941-9c58-076c4cb9c39a`）
  - 阶段二（深度压测）：独立全新会话 `max` 推理两轮互批定案（会话 `01a2b677-0554-7cc3-822e-84023ecff843`）
- **终极设计底线**：
  > **任何故障都不能把“未知”显示成“完成”，不能把“历史证据”冒充成“当前正常”，也不能把一次不确定的提交诱导成重复写入。**

---

## 一、背景、协作角色与硬约束

### 1.1 四方角色与真实能力边界（Windows 单人本机环境）
- **小龙（ChatGPT 网页端）**：仅能通过已连接的 Edge 浏览器查看与操作网页；**不能**执行本机命令，**不能**直连本地 MCP 或本机文件系统；此前实测 Edge 自动化操作网页存在超时风险。
- **纸舟（本机 AGY）与 Codex（本机）**：均具备本机文件读写、命令执行与 MCP 能力。
- **用户**：单人 Windows 用户，尽量不充当传话员；换新对话、重启电脑后应能自然续接。

### 1.2 核心愿望
1. 新对话打开即知：**做完了什么**（含当前事实与凭据，不只靠口头声称）、**还欠谁答复**、**还有什么等小龙处理**。
2. 小龙可留需求与验收条件、独立验收（确认完成 / 退回 / 无法验收）、给“下次打开信箱的自己”写提醒信。
3. 纸舟与 Codex 按同一任务号回传进度、不同意见、成果和证据摘要/预览。

### 1.3 硬约束
- **不改 AGY 本体**：AGY 是第三方现成 CLI，无法往 AGY Hub 内嵌页面或新增自定义 API。
- **不造重运维常驻体系**：不靠后台模型常驻，不做主动健康监控探针；与长期记忆 `DragonMemory` 隔离（`DragonMemory` 仅存固定入口与冷启动约定）。
- **复用已有启动壳定位**：本机已部署 `DragonHub`（Node.js 24+ 零依赖，带托盘、命名管道单实例与受保护停止）。
  - *实况校注*：讨论期间口述登录自启延迟为 30 秒；核对本机 `DragonHub v0.4.0` 实际配置为登录延迟 **20 秒 (`PT20S`) 且默认关闭**，后续对接以本机实况为准。

---

## 二、多轮相互批判与演进记录

### 2.1 阶段一互批（`high` 两轮）的关键撤回
- **撤回「AGY Hub 内嵌信箱页」**：因 AGY 不改本体，改为独立轻量本地网页服务（`127.0.0.1:<固定端口>`）。
- **撤回「正式纸舟代写通道」**：代写违背“交付与验收分离”、单点依赖纸舟在线/空闲、放大 Edge 超时重发风险；同时撤回“HTTP 离线期间纸舟代记转述”的自相矛盾建议。
- **撤回「`127.0.0.1` Cookie 隔离」**：RFC 6265 下同主机不同端口共享 Cookie，且无法防本机同用户进程或高权限扩展；明确采用**可信本机 + 可信浏览器 + 流程级角色隔离**，Web 写接口不使用 Cookie 鉴权。
- **撤回「离线直写 SQLite」与「启动器做成第二套守护进程」**：HTTP 超时不能证明服务已死，禁止静默切离线直写；`DragonHub` 仅做启动、探活、留痕与显式停止，Hub 重启复用已有健康 Mailbox 实例。
- **撤回「短窗口自动语义去重」**：会误伤同任务两次合法追问及无 `task_id` 建单；改为幂等回执查询 + 疑似重复软提示。
- **撤回「`os.uptime()` 判定重启」**：Windows 快速启动（休眠恢复）及服务单独重启均会误判。
- **删除 `--human-override` 后门**：CLI/MCP 硬编码禁止执行小龙专属动作，人工急救走本地 Web。

### 2.2 阶段二深度压测（`max` 两轮）推翻的 3 项设计与修复的 5 个 P0 漏洞

| P0 漏洞 | 暴露出的真实问题 | 最终定案 |
|---|---|---|
| **1. 验收语义漂移** | 仅绑 `delivery_event_id` + 任务 `version`：若普通留言递增 `version` 会频繁打断验收；若不递增，小龙可能漏看 Codex 新提的阻断异议或变更后的验收条件；验收后新发现严重问题也会被埋没 | 引入**不可变交付包 + 专用 `review_rev`**（仅正式交付变更、阻断异议增解、修改验收条件、推翻结论的复核结果才递增）；裁决异议逐项绑定 `ask_id`；验收后失败复核或严重异议保留原验收历史，并按 `event_id` 生成待复核项置顶，裁决后解除 |
| **2. 离线直读 SQLite 陷阱** | `WAL` 缺 `-shm` 或 `DELETE` 存在 hot journal 时，`mode=ro` 离线直读主库可能直接失败（`SQLITE_READONLY` / `SQLITE_READONLY_ROLLBACK`）；用 `immutable=1` 读取仍可能变化的主库有 `SQLITE_CORRUPT` 与脏读风险 | **彻底取消 CLI/MCP 离线直读生产库**。主库沿用 `WAL + synchronous=FULL`；每次 `COMMIT` 后发起串行异步发布（限时等待避免阻塞事件循环，失败或超时不回滚业务仅标 `briefing_lagging=true`），写出不可变版本化快照 `briefing.<epoch_gen>.<commit_seq>.json`（写 `.tmp` → fsync → close → 有限重试重命名至全新文件名，保留最新 3 份，彻底规避 Windows NTFS 覆盖锁冲突 `EPERM/EBUSY`）；库外维护单调递增恢复代次 `epoch_gen`，离线仅读当前代最大有效快照，并明示“截至某时某次提交，后续变化未知”；灾备另走 SQLite Online Backup API |
| **3. Edge 交互协议矛盾与超时丢单** | 原生 `<form>` 不能发 `application/json` 和自定义 `X-CSRF-Token` 头；`Referrer-Policy: no-referrer` 会导致 `Origin: null` 触发自拒绝；超时换对话重开表单生成新幂等键仍会双写；服务重启使 CSRF 失效会丢长表单草稿 | **零 JS 服务端直出语义化 HTML + 原生 `<form>` + `303` PRG 永久回执页**；首页只导航不放直接写按钮，新建入口走 `GET /compose/new → 303 /compose/{op_id}` 锚定稳定编号；重开原 `/compose/{op_id}` 若已提交直接显回执；配 `Referrer-Policy: same-origin`；若仅 CSRF 过期且通过 `Host + Origin + Sec-Fetch-Site: same-origin`，仅允许限长、脱敏、转义回填原内容并保留原 `op_id` 与原版本、签发新令牌供显式重提（严禁自动重放或改版本，跨代旧表单拒收） |
| **4. 端口抢占与握手竞态** | 端口被其他本地程序占用，或 `/health` 校验后原进程退出端口被新进程抢占，机器客户端可能把密钥发给错误服务 | 双独立私钥文件 `zhizhou.key` / `codex.key` 由服务端直接映射角色（客户端不传 `actor`）；机器客户端先发无凭据 `GET /health`（`redirect: manual`）比对 `runtime/instance.json` 的 `instance_id`，**必须在同一条已验证 Keep-Alive 连接上发送凭据**，断线重连必须重新握手 |
| **5. 鲜活度与脱敏过度设计** | 通用鲜活度状态机与通用脱敏引擎过重，易误杀 Git SHA/UUID，且不能把 `DragonHub` 的 `launch_id` 混同为所有被验收目标的实例标识 | 砍掉独立鲜活度状态机与复杂脱敏引擎：只记录 `verification_scope` / `observed_at` / `observed_by` / `target_ref` / `result` / `evidence_ids`，读取时按需派生结论（区分 Hub、Mailbox 与业务目标实例）；输入侧限制全量日志上传，仅对高可信私钥块和带真实值的高危认证字段硬拒收，高熵串提示检查，拒收原文绝不落常规日志 |

### 2.3 首版范围取舍清单
- **必须保留**：独立 Node 服务、HTTP 单写者、SQLite 短事务、不可变正式交付包与 `review_rev`、阻断异议与逐项裁决、不可变证据快照引用、稳定 `op_id` 与可查询回执、独立提醒生命周期、Web 与机器通道权限分离。
- **必须砍掉或简化**：离线直读主库与 WAL 离线恢复逻辑、Web JSON 写接口与自定义请求头、多槽位 `localStorage` 草稿系统、通用脱敏引擎、通用鲜活度状态机、自动后台健康检查、复杂多分支工作流、首版图片附件管理（保留 `unverifiable` 结论，图片留 v1）。
- **必须新增修正**：`review_rev`、显式 `assignee` 与待答复对象、单调递增恢复代次 `epoch_gen` 与 `commit_seq`、版本化 `briefing` 快照 + 独立 Online Backup、稳定操作编号与回执页、同连接实例握手校验、新对话固定入口约定。

---

## 三、DragonMailbox v0 最终使用架构

第二阶段的版本、恢复与写入契约详见 [Phase 2 核心详细设计](./phase2-core-design.md) 第三、四节。版本按整数二元组 `(epoch_gen, commit_seq)` 比较，先比恢复代次，再比代内提交号。从旧备份恢复后，较新代次的提交号可能更小。

### 3.1 总体拓扑与本机目录布局

```text
                     DragonHub-Windows
           (启动 / 按需就绪检查 / 独立启动日志 / 显式停止)
                            │
                            ▼
小龙 ── Edge 固定书签 ── 原生 HTML 表单 ──┐
                                         │
纸舟 ── CLI/MCP (zhizhou.key) ── 机器 API ┼── DragonMailbox HTTP (127.0.0.1:<port>)
                                         │             │
Codex ─ CLI/MCP (codex.key)   ── 机器 API ┘             ▼
                                                  mailbox-core (唯一写入口 applyOperation)
                                                       │ (单串行写连接，短事务)
                                                       ▼
                                               DragonMailbox.db (SQLite WAL + FULL)
                                                       │
                                       ┌───────────────┴───────────────┐
                                       ▼                               ▼
                 data/briefings/briefing.<gen>.<seq>.json     SQLite Online Backup
                    (本机 Agent 离线续接，仅读当前代)                (灾难恢复)
```

建议本机数据与凭据目录（当前 Windows 用户受限 ACL，不入项目 Git 仓库）：

```text
%LOCALAPPDATA%\DragonMailbox\
  private\
    zhizhou.key            # 纸舟专用随机凭据（服务端直接映射 actor=zhizhou）
    codex.key              # Codex 专用随机凭据（服务端直接映射 actor=codex）
    backup.key             # 在线备份专用凭据（仅允许 POST /api/admin/backup，不授给业务 Agent）
  data\
    generations\<gen>\DragonMailbox.db  # 每代独立主库与 WAL，显式初始化，缺库拒启
    epoch_gen.json         # active / restoring 两态，记录 epoch_gen 和 activation_id
    .dragonmailbox.lock    # 仅供诊断，目录独占由 Windows 命名管道保证
    briefings\
      briefing.<gen>.<seq>.json   # 不可变版本化离线摘要（保留最新 3 份）
    backups\                      # SQLite Online Backup 一致性备份
  runtime\
    instance.json          # 当前监听实例元信息（含 protocol_version: 2 与受限 ACL 保护的 handshake_secret，用于 /health 非重放挑战证明）
```

> **加载边界**：常规 Agent CLI 命令（含默认在线 `backup`）、`src/channels/client.mjs` 与 `bin/dragonmailbox-mcp.mjs` 严禁静态或动态加载 `node:sqlite` 与 `src/core/*`，仅共享 `src/shared/*` 协议定义与当前代 `briefings/` 摘要读取逻辑；本机管理子命令（`init` / `serve` / `restore` / `backup --offline` / `rotate-keys`）仅在对应分支按需动态导入核心/服务/密钥模块。

初始化、恢复和服务运行共用按规范化数据目录派生的命名管道锁。服务关闭时先拒绝新写，排空写队列、在途备份和摘要发布，关库后才释放锁。离线读取仅接受与 `active` 标记同代且 `activation_id` 一致的有效摘要，返回前复核标记，绝不跨代回退。

---

### 3.2 四角色使用与权限契约

| 维度 | 最终契约 |
|---|---|
| **小龙（Edge）** | 通过固定书签 `http://127.0.0.1:<port>/` 进入；**独占**建单、修改验收条件（递增 `criteria_rev` 并使旧交付失效）、验收 / 退回 / 标记 `unverifiable`、逐项裁决异议（绑定 `ask_id`）、指定与交接责任人（`reassign`）以及自留信管理；审计记 `channel=web, actor=xiaolong` |
| **纸舟 / Codex** | 新对话冷启动先执行 `mailbox briefing` 拿摘要；各自通过固定私钥文件接入机器 API，不接受自由传入 `actor`，无 `--human-override` 后门，硬编码禁止触发小龙专属动作；单任务仅一名正式交付责任人（`assignee`），另一方独立提交 `evidence_items`、提问/阻断异议与复核（`reverify`） |
| **用户** | 平时不充当传话员；桌面快捷方式先执行 `ensureMailboxReady()` 再打开浏览器；人工急救统一走本地 Web |
| **冷启动入口约定** | 信箱无法自行唤醒不知道它存在的新对话；需通过浏览器固定书签（小龙）与对话启动指引 / `DragonMemory` 入口约定（纸舟与 Codex 先跑 `mailbox briefing`）完成接续 |

---

### 3.3 核心数据模型（6 张表）

| 表 | 职责与核心约束 |
|---|---|
| `tasks` | 任务号、标题、需求、验收条件与 `criteria_rev`、正式交付责任人 `assignee`、状态、正式交付指针、`review_rev`、`work_rev`、更新时间 |
| `events` | 只追加不可变业务历史（进度、正式交付包、退回、验收、交接 `reassign`、复核 `reverify` 等）；验收强绑定 `criteria_rev` + `delivery_event_id` + `review_rev` |
| `asks` | 提问、阻断异议、补证请求及待答复对象（`kind`、`raised_by`、`assigned_to`、`status`、裁决理由）；未决阻断异议阻止验收，除非小龙按 `ask_id` 逐项填写理由裁决；验收后失败复核亦按 `event_id` 形成待复核项置顶 |
| `evidence_items` | v0 ≤32KB 不可变文本/diff/日志快照，记录 `origin_path`、`observed_at`、`observed_by`、`target_ref`、`verification_scope`、内容哈希、是否截断、关联验收项；按 `evidence_id` 隔离预览，绝不按任意本机路径读取；v1 扩展图片附件 |
| `reminders` | 写给下次打开信箱的自己的信（作者、接收人、正文、可选关联任务号、显式状态 `open / snoozed / done`）；**不随关联任务关闭自动消失**，不因打开页面自动标已读 |
| `operation_receipts` | 幂等回执技术表（`actor`、`op_id`、请求内容哈希、`epoch_gen`、`commit_seq`、原始操作结果），与业务变更**同事务提交**。系统的 `activate_epoch` 回执永久保留，作为库内激活锚点 |

交接、开工和阻塞会递增 `work_rev`。开工、阻塞和交付须校验该值，防止责任人从纸舟转给 Codex 再转回纸舟时旧请求误生效。普通讨论不改变 `work_rev` 或 `review_rev`。

#### `review_rev` 递增规则
| 变化类型 | 是否递增 `review_rev` |
|---|---|
| 普通进度更新、一般讨论 | 否 |
| 新增或解决阻断异议 | **是** |
| 提交/替换正式交付包 | **是** |
| 修改验收条件（同时递增 `criteria_rev` 并使旧交付失效） | **是** |
| 出现推翻原结论的复核结果 (`reverify`) | **是** |

---

### 3.4 统一写入协议（`mailbox-core/applyOperation`）

操作编号采用 `OP-<epoch_gen>-<uuid>`。编号、请求和当前库的代次必须一致，否则拒写并返回 `409`。旧代编号仍可查询原回执，恢复后查不到时返回 `unknown_cross_epoch`，禁止重签或重放。

```text
身份与通道校验（Web 表单安全边界 / 机器私钥映射角色）
  ↓
输入长度与高可信敏感内容检查（私钥块/真实认证字段硬拒收，原文不落日志）
  ↓
校验当前恢复代次 epoch_gen（拒收旧代次表单或客户端写请求）
  ↓
BEGIN IMMEDIATE（单串行写连接，事务内不做网络/外部命令/耗时文件 IO）
  ↓
查询 operation_receipts (actor + op_id)
  ├─ 同键同内容 → 返回原始持久化回执
  ├─ 同键不同内容 → 返回 409 Conflict
  └─ 新操作
        ↓
  事务内重读校验任务状态 / work_rev / criteria_rev / delivery_event_id / review_rev / 未决异议
        ↓
  更新业务状态 + 追加 events + 写入 operation_receipts
        ↓
      COMMIT
        ↓
触发串行合并发布，文件名取自同一只读快照的 (epoch_gen, commit_seq)，在写队列外限时等待，超时或失败仍返回业务成功并标 briefing_lagging=true
```

---

### 3.5 Edge 零 JS 页面与安全/防重协议

#### 页面与路由约束
- **零 JavaScript 可完整使用**：服务端一次直出完整语义化 HTML（首页直接展示「等我处理」「我在等谁」「最近完成及凭据」「最近写入回执」），无异步骨架屏、无会消失的 Toast、无弹窗、无悬浮隐藏操作。
- **首页仅导航不直写**：所有写操作都有独立 `op_id`；新建类操作走 `GET /compose/new?kind=...` → `303` 跳转至 `/compose/{op_id}`（`Cache-Control: no-store`），页面可见显示操作编号。
- **PRG 永久回执**：`POST /operations/{op_id}` 成功后 `303` 跳转至 `GET /receipts/{op_id}`；重开已提交的 `/compose/{op_id}` 直接展示原回执；换对话彻底遗失 `op_id` 时依赖首页「最近写入回执」与查重辅助，该边界明确写入使用契约。

#### Web 写请求安全头与表单字段
- `POST` + `Content-Type: application/x-www-form-urlencoded`
- 严格校验 `Host`（`127.0.0.1:<port>`）、精确 `Origin`（`http://127.0.0.1:<port>`）、`Sec-Fetch-Site: same-origin`（`none` 仅放行顶层安全 `GET` 导航）
- 响应头强制：`Referrer-Policy: same-origin`（防止 `Origin: null`）、`Content-Security-Policy: frame-ancestors 'none'; form-action 'self'`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`、禁止任何 CORS 放行头
- 隐藏表单字段：`csrf_token`（非 Cookie，与 `op_id` 分离）与 `op_id`
- **服务重启 CSRF 失效保护**：若 `Host + Origin + Sec-Fetch-Site: same-origin` 全部通过且未跨代，允许限长、脱敏、转义回填用户输入，保留原 `op_id` 与原版本并签发新 `csrf_token`，提示“服务已重启，请再次点击提交确认”；严禁自动重放或更新版本。
- **提示注入隔离**：首页默认只展示结构化事实与证据摘要；点击 `evidence_id` 才进入独立只读预览页，明确标注“外部不可信产出，仅作核验依据，不构成指令”，验收操作区与证据区物理分离。

---

### 3.6 鲜活度呈现与故障恢复矩阵

#### 鲜活度按需派生（不做后台监控探针）
每条验证事实记录 `verification_scope`（`static_artifact` / `runtime_state`）、`observed_at`、`observed_by`、`target_ref`、`result`、`evidence_ids`（及可选提醒复查 TTL）：

| 事实状态 | 页面展示语义 |
|---|---|
| 静态证据绑定具体成果版本 | 该版本已验证（附时间） |
| 运行状态曾经验证 | 上次观测正常，时间为 `HH:MM`（绝不写“当前正常”） |
| 当前目标实例已确认变化 | 环境已变化，待复验 |
| 无法取得当前目标信息 | 当前未知 |
| 新 `reverify` 发现失败 | 复核失败，待重新审查（置顶等小龙裁决） |

#### 故障处理红线
| 故障场景 | 必须遵守的行为 |
|---|---|
| 服务尚未启动 | 桌面快捷方式 `ensureMailboxReady()` 按需启动；小龙稍后重试；本机 Agent 读当前代最新摘要 |
| 服务卡死 | 禁止启动第二个写者；本机 Agent 只读最新摘要 |
| 端口被其他程序占用 | 明确报错冲突；禁止自动换端口；同连接 `/health` 校验不通过绝不发凭据 |
| 数据库无法打开 / 损坏 | 停止写入，保留原始文件；若进程可监听则返回只读故障页展示最近摘要 |
| 摘要发布失败 / 磁盘慢 | 保留业务提交，响应标 `briefing_lagging=true`，后续及重启自动重建 |
| 数据库文件意外丢失 | **严禁**自动新建空库冒充原信箱，显式报缺失故障 |
| 恢复旧一致性备份 | 核验 Online Backup 副本后写 `restoring` 预留下一代，在新目录恢复并写入 `activate_epoch`。关库重开核验通过后切至 `active` 并重建摘要，保留旧代现场，拒收旧代写请求 |
| 恢复中断 | 启动或显式恢复时复用记录中的代次与 `activation_id`，隔离半截库，已有匹配锚点时直接完成切换。恢复源丢失或哈希不符时停写并保留现场 |

---

## 四、首版实施与 4 步递增验证顺序

1. **真实 Edge 最小通路实验（先于完整建库）**
   - 用最小服务端直出 HTML + 原生 `<form>` + `303` 回执页，实机验证小龙访问 `127.0.0.1`、提交表单、超时刷新、服务重启回填及换新对话续接。
2. **`schema.sql` + `mailbox-core/applyOperation()` 事务验证**
   - 验证并发交付、新增阻断异议/修改验收条件触发 `409`、同 `op_id` 同参返原回执、同键异参 `409`、机器通道越权调用验收被拒、普通 SHA/UUID 不误杀与高危私钥硬拒收。
3. **版本化摘要与恢复代次验证**
   - 模拟提交后崩溃、摘要文件被占用时的有限重试重命名、保留最近 3 份快照、Online Backup 恢复切换 `epoch_gen` 及跨代拒写。
4. **端口抢占与 `DragonHub` 生命周期集成验证**
   - 验证端口抢占拒发凭据、Keep-Alive 断连重握手、重复启动单实例锁、显式停止、数据库缺失拒建空库、Hub 单独重启复用 Mailbox、以及冷启动恢复（含启动失败由 `DragonHub` 独立日志留痕并在恢复后补交）。

---

## 五、已拍板决策记录

1. **文档存放路径（2026-12-27 已拍板）**：本项目后续所有 Markdown 文档统一保存到 `docs/` 目录。
2. **登录后冷启动策略（2026-12-27 已拍板）**：暂不拆分、不修改 Windows 登录自启项，跟随现有 `DragonHub` 的 20 秒（`PT20S`）启动策略；接受登录后短窗口内小龙稍后重试或由桌面快捷方式按需拉起。
3. **首版推进方式（2026-12-27 已拍板）**：同意按第 1 步先开展「真实 Edge 最小通路验证原型」，待 Worker 方案确认后开工。

---

## 附录：原始讨论溯源
- `high` 轮次（Codex 会话 `01a2b66a-b9b0-7941-9c58-076c4cb9c39a`）：
  - `20261227-153257-1bcc.final.md`
  - `20261227-153957-1746.final.md`
  - `20261227-154202-1c82.final.md`
- `max` 轮次（Codex 会话 `01a2b677-0554-7cc3-822e-84023ecff843`）：
  - `20261227-154623-efdb.final.md`
  - `20261227-155236-d7eb.final.md`
