#requires -Version 5.1
[CmdletBinding()]
param([string]$OutPath = '')

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'src\launcher\DragonMailboxLauncher.cs'
if ([string]::IsNullOrWhiteSpace($OutPath)) {
    $OutPath = Join-Path $root 'DragonMailbox-Launcher.exe'
}
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutPath)
if ([IO.Path]::GetExtension($output) -ine '.exe') { throw '输出文件必须使用 .exe 扩展名。' }
$compiler = foreach ($framework in 'Framework64', 'Framework') {
    $candidate = Join-Path $env:WINDIR "Microsoft.NET\$framework\v4.0.30319\csc.exe"
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        $candidate
        break
    }
}
if (-not $compiler) { throw '找不到 Windows .NET Framework 4.x 编译器 csc.exe。' }
$arguments = @(
    '/nologo', '/target:winexe', '/langversion:5', '/codepage:65001', '/utf8output', '/optimize+',
    '/reference:System.Windows.Forms.dll', '/reference:System.Web.Extensions.dll',
    "/out:$output", $source
)
& $compiler @arguments
if ($LASTEXITCODE -ne 0) { throw "启动器编译失败，csc 退出码 $LASTEXITCODE。" }
$artifact = Get-Item -LiteralPath $output
Write-Output ("已生成 {0} ({1:N0} 字节, WinExe, C# 5)" -f $artifact.FullName, $artifact.Length)
