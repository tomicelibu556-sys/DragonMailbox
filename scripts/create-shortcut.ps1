#requires -Version 5.1
[CmdletBinding()]
param([string]$ShortcutPath = '')

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $root 'DragonMailbox-Launcher.exe'
if (-not [IO.File]::Exists($exe)) { throw '请先运行 scripts\build-launcher.ps1 编译启动器。' }
if ([string]::IsNullOrWhiteSpace($ShortcutPath)) {
    $ShortcutPath = Join-Path ([Environment]::GetFolderPath('Desktop')) '小龙信箱.lnk'
}
$path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ShortcutPath)
if ([IO.Path]::GetExtension($path) -ine '.lnk') { throw '快捷方式必须使用 .lnk 扩展名。' }
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($path)
$shortcut.TargetPath = $exe
$shortcut.Arguments = '--open'
$shortcut.WorkingDirectory = $root
$shortcut.Description = '打开小龙信箱'
$shortcut.IconLocation = "$exe,0"
$shortcut.Save()
Write-Output "已创建或更新快捷方式 $path"
