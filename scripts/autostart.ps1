#requires -Version 5.1
# 在项目目录执行 .\scripts\autostart.ps1 [status|install|uninstall]
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('status', 'install', 'uninstall')]
    [string]$Action = 'status'
)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
$name = "DragonMailbox-Login-$sid"
$marker = 'DragonMailbox-Windows login v1'
$exe = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\DragonMailbox-Launcher.exe'))
$entry = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\bin\dragonmailbox.mjs'))
$arguments = '--autostart'

# 计划任务服务可能把本地账户显示为短名。只有解析到当前 SID 时才接受它。
function Test-CurrentTaskUser([string]$UserId) {
    if ($UserId -eq $sid -or $UserId -eq $identity.Name) { return $true }
    if (-not $UserId -or $UserId -ne ($identity.Name -split '\\')[-1]) { return $false }
    try {
        $account = [Security.Principal.NTAccount]::new($UserId)
        return $account.Translate([Security.Principal.SecurityIdentifier]).Value -eq $sid
    } catch { return $false }
}

$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
$folder = $service.GetFolder('\')
$existing = $null
try {
    $existing = $folder.GetTask($name)
} catch {
    # 仅将 ERROR_FILE_NOT_FOUND 视为未安装。权限等错误必须中止。
    if ($_.Exception.GetBaseException().HResult -ne 0x80070002) { throw }
}

if ($null -ne $existing) {
    $task = $existing.Definition
    if ($task.RegistrationInfo.Description -cne $marker -or
        -not (Test-CurrentTaskUser $task.Principal.UserId) -or $task.Principal.RunLevel -ne 0 -or
        $task.Principal.LogonType -ne 3 -or $task.Triggers.Count -ne 1 -or
        $task.Triggers.Item(1).Type -ne 9 -or -not (Test-CurrentTaskUser ($task.Triggers.Item(1).UserId)) -or
        $task.Triggers.Item(1).Delay -cne 'PT20S' -or
        $task.Settings.MultipleInstances -ne 2 -or $task.Settings.RestartCount -ne 0 -or
        $task.Settings.DisallowStartIfOnBatteries -or $task.Settings.StopIfGoingOnBatteries -or
        $task.Settings.WakeToRun -or $task.Settings.RunOnlyIfNetworkAvailable -or
        $task.Settings.ExecutionTimeLimit -cne 'PT0S' -or
        $task.Actions.Count -ne 1 -or $task.Actions.Item(1).Type -ne 0 -or
        -not ($task.Actions.Item(1).Path -ieq $exe -and
              $task.Actions.Item(1).Arguments -ceq $arguments -and
              $task.Actions.Item(1).WorkingDirectory -ieq [IO.Path]::GetDirectoryName($exe))) {
        throw '同名登录任务来自旧版、其他目录或配置已改变，已保留原任务。请先核实来源，在原目录用对应版本卸载旧任务后再安装。'
    }
    if ($Action -eq 'uninstall') {
        $folder.DeleteTask($name, 0)
        Write-Output '已移除登录任务。正在运行的小龙信箱不受影响。'
    } elseif (-not $existing.Enabled -or -not $task.Triggers.Item(1).Enabled) {
        Write-Output '登录任务已安装但已禁用。未修改任务。'
    } elseif (-not [IO.File]::Exists($exe) -or -not [IO.File]::Exists($entry)) {
        Write-Output '登录任务已安装，启动文件不可用。请检查路径并卸载后重装。'
    } else {
        Write-Output '登录任务已安装并启用。下次登录后延迟 20 秒无控制台后台启动小龙信箱，不打开网页。'
    }
    return
}
if ($Action -ne 'install') {
    Write-Output '未安装登录任务。'
    return
}

$node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Path
if (-not $node) {
    $node = @('D:\nodejs\node.exe', "$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe") |
        Where-Object { [IO.File]::Exists($_) } | Select-Object -First 1
}
if (-not $node) { throw '未找到 node.exe。请先安装 Node.js 并检查 PATH。' }
foreach ($path in @($exe, $entry, $node)) {
    # 计划任务会展开环境变量。仅接受明确的本机盘符路径。
    if ($path -notmatch '^[a-z]:\\' -or $path -match '%[^%]+%|\$\(|["\r\n]' -or
        -not [IO.File]::Exists($path)) {
        throw '请确认 DragonMailbox-Launcher.exe、bin\dragonmailbox.mjs 和 node.exe 均存在，且使用不含变量占位符的本机盘符绝对路径。'
    }
}

$task = $service.NewTask(0)
$task.RegistrationInfo.Description = $marker
$task.Principal.UserId = $sid
$task.Principal.LogonType = 3  # TASK_LOGON_INTERACTIVE_TOKEN
$task.Principal.RunLevel = 0   # TASK_RUNLEVEL_LUA
$trigger = $task.Triggers.Create(9)  # TASK_TRIGGER_LOGON
$trigger.UserId = $sid
$trigger.Delay = 'PT20S'
$trigger.ExecutionTimeLimit = 'PT0S'
$settings = $task.Settings
$settings.ExecutionTimeLimit = 'PT0S'
$settings.MultipleInstances = 2  # TASK_INSTANCES_IGNORE_NEW
$settings.DisallowStartIfOnBatteries = $false
$settings.StopIfGoingOnBatteries = $false
$settings.WakeToRun = $false
$settings.RunOnlyIfNetworkAvailable = $false
# 保留新任务默认的无重试设置。不唤醒机器，不做后台重启。
if ($settings.RestartCount -ne 0) { throw '计划任务意外启用了重试，已取消注册。' }

# 启动器是原生 WinExe，无需隐藏任务或借助命令解释器。
$exec = $task.Actions.Create(0)  # TASK_ACTION_EXEC
$exec.Path = $exe
$exec.Arguments = $arguments
$exec.WorkingDirectory = [IO.Path]::GetDirectoryName($exe)
# TASK_CREATE (2) 在并发安装时也不会覆盖已有任务。
$null = $folder.RegisterTaskDefinition($name, $task, 2, $sid, $null, 3)
Write-Output '已安装登录任务。下次登录后延迟 20 秒无控制台后台启动小龙信箱，不打开网页。'
