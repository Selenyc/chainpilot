#requires -Version 7.5
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [ValidateSet('genshin', 'zzz', 'hsr', 'ww', 'nte', 'hi3')] [string] $Game,
    [Parameter(Mandatory)] [string] $Executable
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$packages = (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'games.json') |
    ConvertFrom-Json -AsHashtable).packages
$package = $packages[$Game]
$filename = [IO.Path]::GetFileName($Executable)
$directory = [IO.Path]::GetDirectoryName($Executable)
$embeddedEntry = $false
if ([IO.Path]::IsPathFullyQualified($Executable) -and $package.okApp -and $filename -eq 'python.exe') {
    $directory = [IO.Path]::GetFullPath((Join-Path $directory '../../../..'))
    $embedded = Join-Path $directory "data/apps/$($package.okApp)"
    $embeddedEntry = ([IO.Path]::GetFullPath($Executable) -eq (Join-Path $embedded 'python\python.exe')) -and
        (Test-Path -LiteralPath (Join-Path $embedded 'working/main.py') -PathType Leaf)
}
if (![IO.Path]::IsPathFullyQualified($Executable) -or
    ($filename -notin $package.executables -and !$embeddedEntry) -or
    !(Test-Path -LiteralPath $Executable -PathType Leaf)) {
    Write-Output "预检失败：找不到 $($package.name) 的工具入口，请核对安装路径。"
    exit 2
}
foreach ($name in $package.executables) {
    if (Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($name)) -ErrorAction SilentlyContinue) {
        Write-Output "预检失败：$name 正在运行。请先退出上游工具，再试跑。"
        exit 2
    }
}

function Get-ResultLogs {
    foreach ($pattern in $package.logs) {
        $parent = Join-Path $directory ([IO.Path]::GetDirectoryName($pattern))
        if (Test-Path -LiteralPath $parent -PathType Container) {
            Get-ChildItem -LiteralPath $parent -File -Filter ([IO.Path]::GetFileName($pattern)) -ErrorAction SilentlyContinue
        }
    }
}

function Get-RunLog($File, $Before) {
    try {
        $stream = [IO.File]::Open($File.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read,
            [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
    } catch [IO.IOException] {
        return ''
    }
    try {
        $offset = 0
        if ($Before -and $Before.Created -eq $File.CreationTimeUtc -and $stream.Length -ge $Before.Length) {
            $offset = $Before.Length
        }
        # Logs are expected to be small between launches. In a very large log,
        # missing the start marker fails closed instead of accepting stale text.
        $offset = [Math]::Max($offset, $stream.Length - 16MB)
        [void] $stream.Seek($offset, [IO.SeekOrigin]::Begin)
        $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8)
        try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally {
        $stream.Dispose()
    }
}

$startInfo = [Diagnostics.ProcessStartInfo]::new()
$startInfo.FileName = $Executable
$startInfo.WorkingDirectory = $directory
$startInfo.UseShellExecute = $false
if ($package.okApp) {
    # Full OK installations can store the app in pyappify's embedded environment.
    $appDirectory = Join-Path $directory "data/apps/$($package.okApp)"
    $python = Join-Path $appDirectory 'python/python.exe'
    $main = Join-Path $appDirectory 'working/main.py'
    if ((Test-Path -LiteralPath $python -PathType Leaf) -and (Test-Path -LiteralPath $main -PathType Leaf)) {
        $running = Get-Process -Name python,pythonw -ErrorAction SilentlyContinue | Where-Object {
            $_.Path -and [IO.Path]::GetDirectoryName($_.Path) -eq [IO.Path]::GetDirectoryName($python)
        }
        if ($running) {
            Write-Output '预检失败：这个 OK 工具的运行环境正在使用。请先结束上一轮。'
            exit 2
        }
        $startInfo.FileName = $python
        foreach ($arg in @('-I', (Join-Path $PSScriptRoot 'Run-Ok.py'), $appDirectory)) {
            $startInfo.ArgumentList.Add($arg)
        }
    }
}
foreach ($arg in $package.args) { $startInfo.ArgumentList.Add($arg) }

$baseline = @{}
foreach ($file in Get-ResultLogs) {
    $baseline[$file.FullName] = @{ Length = $file.Length; Created = $file.CreationTimeUtc }
}

try {
    $process = [Diagnostics.Process]::Start($startInfo)
    Write-Output "工具已启动：$($package.name)。正在等待本次日常的结果。"
    try {
        # ChainPilot bounds the whole step and owns the process tree.
        $process.WaitForExit()
        $exitCode = $process.ExitCode
    } finally {
        $process.Dispose()
    }
} catch {
    Write-Output "工具启动失败：$($_.Exception.Message)"
    exit 2
}

if ($exitCode -ne 0) {
    Write-Output "工具退出码为 $exitCode，日常未通过。"
    exit 1
}
if (!$package.logs.Count) {
    # m7a waits for the requested task and returns its real exit code.
    Write-Output '日常已跑完：三月七返回任务成功。'
    exit 0
}

$text = @(foreach ($file in Get-ResultLogs) {
    Get-RunLog $file $baseline[$file.FullName]
}) -join [Environment]::NewLine
if ($package.failure -and $text -match $package.failure) {
    Write-Output '本次日志记录了任务失败，请查看上游工具日志。'
    exit 1
}
if ($text -match $package.done -and (!$package.start -or $text -match $package.start)) {
    Write-Output "日常已跑完：本次日志出现 $($package.name) 的完成记录。"
    exit 0
}
Write-Output "工具已退出，但本次日志缺少完成记录。请检查游戏是否已登录、上游任务是否已启用。"
exit 1
