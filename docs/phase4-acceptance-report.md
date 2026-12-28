# Phase 4 验收报告（独立运行 · 极简四区信箱 · 双协作 Skill）

> 状态：**研发、独立复核、自动化测试与本机部署均已完成，终审 `准予签收`（0 P0 / 0 P1 / 0 P2 / 0 P3）；以下明确区分「已实测项目」与「待人工验证项目」。**

## 一、方案定案与边界收敛

按最终需求，Phase 4 完成以下收敛与交付：

1. **彻底取消 DragonHub 集成**：不再依赖、修改或耦合 DragonHub，也不改动现有 `DragonHub-Login-*` 计划任务与历史目录。
2. **取消自动唤醒与后台调度**：不开发 2A/2B/2C 自动化调度器，不引入 `runtime/dispatcher.db`，改为用户手动唤醒 remote 纸舟收信；保留现有 Codex 与 MCP 协作能力及权限边界（7 项预授权 / 7 项保留确认，未扩大）。
3. **独立本机运行**：零外部 npm 依赖，保留 6 表 `STRICT` schema 与 `BRIEFING_FORMAT_VERSION = 1`。
4. **不删除旧项目与历史数据**：部署前已对既有生产数据执行离线备份，未删除历史任务或 Step 1 回滚原型，未执行 git push。

## 二、核心交付物清单

| 类别 | 文件路径 | 说明 |
|---|---|---|
| Windows 启动器 | `src/launcher/DragonMailboxLauncher.cs` | 原生 WinExe（C# 5，无控制台黑框），支持 `--autostart`、`--open`、`--print-login-session`；通过 Win32 `AuthenticationId` + `LsaGetLogonSessionData` `LogonTime` 构造跨重启唯一的登录会话标识 |
| 编译后启动器 | `DragonMailbox-Launcher.exe` | 已由 `scripts/build-launcher.ps1` 构建（9,728 字节，WinExe，C# 5） |
| 启动与自启脚本 | `scripts/build-launcher.ps1`、`scripts/autostart.ps1`、`scripts/create-shortcut.ps1` | 构建启动器、管理登录任务 `DragonMailbox-Login-<SID>`（`PT20S`、`status|install|uninstall`）、创建桌面快捷方式「小龙信箱」 |
| 控制通道与停服 | `src/channels/control.mjs`、`src/channels/server.mjs`、`bin/dragonmailbox.mjs` | 受限 ACL 的 `runtime/control.json` / `stop-request.json` / `login-stopped.json`（按会话最多保留 32 条）；250 ms 纯 `fs.lstat` 空闲检测（零空闲 PowerShell）；启动锁与实例锁双重保护；新增 `start-bg`、`open`、`stop` |
| 极简收件箱查询 | `src/core/queries.mjs`、`src/core/mailbox-core.mjs` | 新增 `captureInbox()` 与 `getWebTaskDetail()`，保留原 `captureBriefing()` 与 `getTaskDetail()`；涵盖 `ask_opened`/`ask_answered`/`ask_withdrawn`/`ask_adjudicated` 状态派生与 `latest_event_at` 排序 |
| 极简网页与防超长 URL | `src/channels/web/forms.mjs`、`src/channels/web/html.mjs`、`src/channels/web/routes.mjs` | 四区极简首页（待决定、待验收、最近来信、愿望进度）、底栏五入口、两字段极简寄信、`/advanced` 保留原五视图；组合页改用 64 位 SHA-256 `decisions_hash` 绑定阻断集合，消除 350 阻断项 `HPE_HEADER_OVERFLOW` |
| remote 纸舟收信 Skill | `skills/dragonmailbox-inbox/SKILL.md` | 仓库源稿，并已同步安装副本至 `%USERPROFILE%\.agents\skills\dragonmailbox-inbox\SKILL.md`（5,473 字节） |
| 小龙信箱读写 Skill 草案 | `skills/xiaolong-mailbox/SKILL.md`、`skills/xiaolong-mailbox/README.md` | 面向 ChatGPT 网页端（Edge 浏览器操作）的完整可安装文件与使用说明 |
| 架构与索引文档 | `docs/async-collaboration-architecture.md`、`docs/README.md`、`docs/phase4-acceptance-report.md` | 按最终定案重写架构说明并汇总验收结论 |
| 自动化回归测试 | `tests/runtime-launcher.test.mjs`、`tests/inbox-queries.test.mjs`、`tests/web-ui.test.mjs`、`tests/server-and-http-edge.test.mjs` | 覆盖冷启动互斥、双锁释放确认、目录覆盖锁探测、跨会话停服标记、进展排序与撤回一致、350 阻断项组合页、403 引导文案 |

## 三、独立复核闭环（Codex `astra` / `xhigh`）

本阶段共执行 4 轮独立只读复核，所有发现均已逐项修复并补回归测试，最终结论为 **`准予签收`**（**0 P0 / 0 P1 / 0 P2 / 0 P3**）：

- **第 1 轮**：发现 7 项 P2（冷启动误报、停服早于锁释放、延迟自启未识别停服、`wishProgress` 排除答复/裁决事件、第 6 个愿望进展不可见、350 阻断项组合页超长 URL、`全部任务` 断言旧文案）→ 全部修复并补测试。
- **第 2 轮**：发现 8 项 P2（非默认端口前台冷启动未入锁、文件消失时未核实目录锁释放、旧实例清理可能误删新文件、默认 CLI `stop` 未记录登录会话、单条 `login-stopped.json` 互相覆盖、裸 LUID 跨重启复用风险、`recentMessages` 排除机器 `ask_withdrawn`、动态端口测试依赖本机 4410 空闲）→ 全部修复，并同步对齐 `html.mjs` 最近来信「已撤回」标签。
- **第 3 轮**：发现 1 项 P2（目录覆盖时停服确认仍探测默认目录）→ 在 `control.json` 中写入 32 位小写十六进制 `data_lock_id` / `private_lock_id`（不落绝对路径），按实例真实锁管道探测。
- **第 4 轮**：发现 1 项 P2（双锁探测间释放私有锁存在竞争窗口）与 2 项 P3（转义断言漏洞与超时分支缺 `dataLock` 断言）→ 改用 `bindPipe()` 持私有锁期间探测数据锁，强化精确键名与持锁断言。
- **终审结论**：**准予签收**，所有问题闭环，无新增问题。

## 四、已实测项目

| 项目 | 实测结果 |
|---|---|
| 语法检查 | 修改的 `.mjs` 模块 `node --check` 全部通过 |
| 全量自动化测试 | `node --test tests/*.test.mjs`：**315/315 通过**（0 失败 / 0 跳过 / 0 取消） |
| 目录覆盖锁修复后专项回归 | `node --test tests/runtime-launcher.test.mjs`：**13/13 通过**（0 失败 / 0 跳过），累计覆盖 **316** 项测试用例 |
| Windows 启动器构建与输出 | `DragonMailbox-Launcher.exe`（9,728 字节，WinExe，C# 5）；Node `execFileSync(..., ['--print-login-session'])` 成功捕获 `AuthenticationId:LogonTime` 十六进制标识（无黑框、无 PowerShell） |
| 生产数据离线备份 | 执行 `node bin/dragonmailbox.mjs backup --offline` 成功（`epoch_gen=1, commit_seq=17`，`backup_id=66de795e-227d-469d-827e-8a8802885249`） |
| 登录自启计划任务安装 | `scripts/autostart.ps1 install` 与 `status` 均确认任务已安装并启用（延迟 `PT20S`、`State=Ready`）；现有 `DragonHub-Login-*` 保持 `Running` 未受影响 |
| 桌面快捷方式创建 | 已生成 `%USERPROFILE%\Desktop\小龙信箱.lnk`，指向 `DragonMailbox-Launcher.exe --open` |
| 纸舟收信 Skill 安装 | 已复制至 `%USERPROFILE%\.agents\skills\dragonmailbox-inbox\SKILL.md`（5,473 字节） |
| 实机生命周期演练 | `start-bg`（冷启动 `ok`）→ `health`（`ok`, `writable=true`）→ `start-bg`（热复用 `already_running`）→ `stop`（`stopped`，清理发现/控制文件）→ `start-bg --autostart`（`skipped_stopped_this_login`）→ `health`（`MAILBOX_OFFLINE`）→ 手动 `start-bg`（清除本次停服标记并恢复 `ok`） |
| 异常退出自恢复 | 后台进程被外部终止残留发现文件后，再次执行 `start-bg` 可自动恢复并正常提供服务 |
| 实机 HTTP 页面探测 | 使用标准 Fetch Metadata 顶层导航头请求 `http://127.0.0.1:4410/` 返回 `200`（2,748 字节，四区与底栏五入口齐全）；请求 `/advanced` 返回 `200`（7,378 字节） |

## 五、待人工验证项目

以下项目受限于非交互终端会话与外部平台，未在本次自动化中替代用户实测：

1. **真实 Windows 注销/重启后 20 秒登录自启**：确认登录后约 20 秒静默启动服务、无黑框、不抢焦点、不自动打开浏览器。
2. **桌面双击「小龙信箱」GUI 体验**：分别在服务离线与已运行时双击 `%USERPROFILE%\Desktop\小龙信箱.lnk`，确认无黑框并正确打开 `http://127.0.0.1:4410/`。
3. **Edge 浏览器视觉与交互核对**：人工检查极简四区首页、两字段寄信表单、回信与 `/advanced` 五视图排版；顺便确认 `ISSUE-01`（直接访问首页一次 `200`）与 `ISSUE-02`（真实 Edge 中断后按回执核对）。
4. **remote 纸舟实际加载收信 Skill**：在 remote 纸舟会话中唤醒“收信”，确认其实际读取并使用 `dragonmailbox-inbox` Skill。
5. **ChatGPT 网页端小龙安装与使用**：将 `skills/xiaolong-mailbox/` 交给小龙安装，实际演练按需读取、寄信、回信与跨对话接续。

## 六、常用运维、停止与回滚命令

在 `D:\DragonMailbox` 目录执行：

```powershell
# 查看健康状态
node bin/dragonmailbox.mjs health

# 静默启动 / 打开网页 / 正常停服
node bin/dragonmailbox.mjs start-bg
node bin/dragonmailbox.mjs open
node bin/dragonmailbox.mjs stop

# 查看、取消或恢复登录自启
.\scripts\autostart.ps1 status
.\scripts\autostart.ps1 uninstall
.\scripts\autostart.ps1 install

# 如需回滚本次部署前数据（需先停服）
node bin/dragonmailbox.mjs restore --backup-id 66de795e-227d-469d-827e-8a8802885249
```

> **提示**：终端会话结束后，其子进程可能随会话作业对象回收。日常使用请直接双击桌面「小龙信箱」快捷方式，或等待下次 Windows 登录后由计划任务自动静默启动。若曾在本会话执行 `stop` 测试，`start-bg` 或双击「小龙信箱」即可清除本次登录停服标记。
