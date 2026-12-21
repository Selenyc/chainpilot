#requires -Version 5.1
<#
.SYNOPSIS
  ChainPilot 用户级部署、体检和回退。默认只检查，不启动游戏。
.EXAMPLE
  .\setup.ps1 -Mode Plan -Json
  .\setup.ps1 -Mode Apply -Games genshin,ww -InstallTools -InstallDependencies
  .\setup.ps1 -Mode Apply -Games starrail,ww -OpenGuide
#>
[CmdletBinding()]
param(
    [ValidateSet('Plan','Apply','Doctor','Repair','CheckUpdates','Update','Rollback','Wake','RemoveWake')]
    [string]$Mode='Plan',
    [string]$InstallDir=(Join-Path $env:LOCALAPPDATA 'Programs\ChainPilot'),
    [string[]]$Games=@(), [string[]]$Roots=@(),
    [hashtable]$GamePaths=@{}, [hashtable]$ToolPaths=@{},
    [string[]]$Ready=@(),
    [switch]$Daily, [ValidateRange(1,7)][int[]]$Weekdays=@(),
    [ValidatePattern('^([01][0-9]|2[0-3]):[0-5][0-9]$')][string]$Time,
    [switch]$InstallTools, [switch]$InstallDependencies, [switch]$Upgrade, [switch]$AppOnly,
    [switch]$Append, [switch]$EnableWake, [switch]$AllowElevatedWake, [switch]$ReplaceWake,
    [switch]$OpenGuide, [switch]$Json, [switch]$Isolated
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$releaseVersion='1.5.1'
Import-Module (Join-Path $PSScriptRoot 'setup\Deployment.psm1') -Force
if (![Environment]::Is64BitProcess -or $env:OS -ne 'Windows_NT') {throw '请从 Windows 10/11 的 64 位 PowerShell 运行'}
$principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw '请在普通用户终端运行，只有登记唤醒或安装运行库时才需要系统授权' }
if (($InstallTools -or $InstallDependencies -or $Append -or $Upgrade -or $EnableWake -or $Ready.Count -or $Time) -and $Mode -ne 'Apply') {
    throw '安装、追加、确认启用和设定时间请使用 -Mode Apply'
}
if ($AllowElevatedWake -and !$EnableWake -and $Mode -ne 'Wake') {
    throw '-AllowElevatedWake 只能配合 -EnableWake 或 -Mode Wake'
}
if ($AllowElevatedWake) {
    Write-Warning '最高可用权限会应用到整条任务链及其脚本、前后置命令和清理操作。请仅使用可信目录与配置。'
}
if ($AppOnly -and ($Mode -ne 'Apply' -or $InstallTools -or $Append -or $Ready.Count -or $Time -or $EnableWake)) {
    throw '-AppOnly 只能在 Apply 时单独安装或升级ChainPilot，不能同时改任务或下载助手'
}
if ($Isolated -and (!$env:CHAINPILOT_CONFIG_DIR -or !$PSBoundParameters.ContainsKey('InstallDir') -or
    $InstallDependencies -or $EnableWake -or $Mode -in 'Wake','RemoveWake')) { throw '隔离测试需要独立的配置目录和安装目录，不能修改依赖或 Windows 计划任务' }
if ($Isolated -and ((Get-LocalDirectory $env:CHAINPILOT_CONFIG_DIR) -eq (Join-Path $env:APPDATA 'chainpilot') -or
    (Get-LocalDirectory $InstallDir) -eq (Join-Path $env:LOCALAPPDATA 'Programs\ChainPilot'))) {throw '隔离测试不能使用默认安装目录或配置目录'}
if (($Daily -or $Weekdays.Count) -and ($AppOnly -or $Mode -ne 'Apply')) {throw '运行日仅可在 Apply 配置任务时指定'}
if ($Daily -and $Weekdays.Count) {throw '每天和指定星期只能选一种'}
if ($EnableWake -and (!$Time -or (!$Daily -and !$Weekdays.Count))) {
    throw '请先让用户选择运行时间和运行日。使用 -Time 配合 -Daily 或 -Weekdays，沿用已启用的定时请用 -Mode Wake'
}
if (!$Isolated -and $env:LOCALAPPDATA -match '[\\/]#!sandbox\.') {throw '当前终端使用临时沙箱目录，请切换到用户的普通权限终端'}
if (($Mode -in 'Wake','RemoveWake' -or $EnableWake) -and $env:CHAINPILOT_CONFIG_DIR) {throw 'Windows 唤醒只支持默认用户配置'}
if ($OpenGuide -and ($Isolated -or $Mode -ne 'Apply')) {throw '从正式安装目录使用 -Mode Apply -OpenGuide'}
if ($Mode -eq 'Update' -and !$Games.Count) {throw '请用 -Games 明确选择要更新的助手'}
$InstallDir=Get-LocalDirectory $InstallDir
if ([IO.File]::Exists($InstallDir)) {throw '-InstallDir 应指向本地目录，不能指向文件'}
$exe=Join-Path $InstallDir 'chainpilot.exe'
$tools=Join-Path $InstallDir 'assistants'
$work=New-WorkDirectory ([IO.Path]::GetTempPath())
$errors=@()
$updates=@()
$installed=@()
$ssl=[Net.ServicePointManager]::SecurityProtocol
try {
    [Net.ServicePointManager]::SecurityProtocol=$ssl -bor [Net.SecurityProtocolType]::Tls12
    $hasApp=[IO.File]::Exists($exe)
    $previousVersion=if ($hasApp) {[Diagnostics.FileVersionInfo]::GetVersionInfo($exe).ProductVersion} else {$null}
    $correct=$hasApp -and $previousVersion -eq $releaseVersion
    if ($Mode -eq 'Apply' -and $hasApp -and !$correct -and !$Upgrade) {throw '安装位置有其他版本。请确认升级后使用 -Upgrade，原文件会备份'}
    if ($Mode -notin 'Plan','Apply' -and !$correct) {throw "未在指定目录找到ChainPilot $releaseVersion，请先使用 Plan 或 Apply"}
    if (!$correct -or $Upgrade) {
        $source = $PSScriptRoot
        $bundled=Join-Path $source 'chainpilot.exe'
        if (![IO.File]::Exists($bundled)) {
            $source=Get-ChainPilotPackage $releaseVersion $work
            $bundled=Join-Path $source 'chainpilot.exe'
        }
        if ([Diagnostics.FileVersionInfo]::GetVersionInfo($bundled).ProductVersion -ne $releaseVersion) {throw '部署入口与便携包版本不一致'}
        if ($Mode -eq 'Apply') {
            Install-ChainPilotFiles $source $InstallDir -Upgrade:$Upgrade
            $correct=$true
        } else { $exe=$bundled }
    }
    if ($InstallDependencies) {Install-SetupDependencies}
    $environment=Get-SetupEnvironment
    $request=@{
        mode='inspect';roots=@($Roots);select=@($Games);games=$GamePaths;tools=$ToolPaths.Clone()
        ready=@();isolated=[bool]$Isolated;tool_root=$tools;replace_wake=[bool]$ReplaceWake
    }
    if ($Mode -eq 'Doctor') { $request.check_status=$true }
    $report=Invoke-SetupRequest $exe $request $work
    if ($report.version -ne $releaseVersion -or !$report.schedule.PSObject.Properties['allow_elevated']) {
        throw 'ChainPilot部署接口版本不匹配，请使用含管理员唤醒功能的新版便携包并加 -Upgrade 升级'
    }
    if ($InstallTools -or $Mode -in 'CheckUpdates','Update') {
        foreach ($item in $report.items) {
            if (!$item.selected) {continue}
            try {
                if ($InstallTools) {
                    if ($item.state -ne 'missing_tool' -or ($report.manual_chain -and !$Append)) {continue}
                    $destination=Join-Path $tools $item.id
                    Install-Assistant $item $item.release $destination
                } else {
                    if ($item.tools.Count -ne 1 -or $item.state -eq 'existing') {continue}
                    $update = Get-AssistantUpdates $item
                    $updates += $update
                    if ($Mode -ne 'Update' -or !$update.upgrade -or $item.state -notin 'enabled','pending') {continue}
                    $version=$update.latest.tag
                    if ($version -notmatch '^v?[0-9]+(\.[0-9]+){1,3}$') {throw '不是可识别的正式版本号'}
                    $destination=Join-Path $tools ("versions\"+$item.id+"\"+$version)
                    Install-Assistant $item $update.latest $destination
                }
                $installed += $item.id
                $request.tools[$item.id]=$destination
            } catch { $errors += [pscustomobject]@{id=$item.id;message=$_.Exception.Message} }
        }
    }
    $request.mode=switch ($Mode) {
        Apply {if ($AppOnly) {'inspect'} else {'apply'}}
        Repair {'repair'}
        Update {if ($installed.Count) {'repair'} else {'inspect'}}
        Wake {'wake'}
        RemoveWake {'remove_wake'}
        Rollback {'rollback'}
        default {'inspect'}
    }
    if ($Mode -eq 'Update') {$request.select=@($installed)}
    $request.ready=@($Ready)
    $request.append=[bool]$Append
    $request.enable_schedule=[bool]$EnableWake
    if ($AllowElevatedWake) { $request.allow_elevated=$true }
    if ($Time) {$request.time=$Time}
    if ($Daily) {$request.weekdays=@()}
    if ($Weekdays.Count) {$request.weekdays=@($Weekdays | Sort-Object -Unique)}
    if ($request.mode -ne 'inspect') { $report=Invoke-SetupRequest $exe $request $work }
    if ($EnableWake) {
        $changes=$report.changes
        $request.mode='wake'
        try {
            $report=Invoke-SetupRequest $exe $request $work
            $report.changes=@($changes)+@($report.changes)
        } catch {
            $errors += [pscustomobject]@{id='wake';message=$_.Exception.Message}
        }
    }
    $next=@()
    if (!$correct) {
        $action=if ($hasApp) {'upgrade_app'} else {'install_app'}
        $next += @{actor='agent';action=$action;version=$releaseVersion}
    }
    if ($environment.missing.Count) {
        $next += @{actor='windows';action='install_dependencies';packages=@($environment.missing)}
    }
    foreach ($item in $report.items) {
        if (!$item.selected) {continue}
        $id=$item.id
        switch ($item.state) {
            'missing_game' {if ($Games.Count) {$next += @{actor='user';action='locate_game';id=$id}}}
            'choose_game' {$next += @{actor='user';action='choose_game';id=$id}}
            'choose_tool' {$next += @{actor='user';action='choose_tool';id=$id}}
            'missing_tool' {
                $next += @{actor='agent';action='install_tool';id=$id;bytes=$item.release.size;repo=$item.release.repo;requires_append=[bool]$report.manual_chain}
            }
            'available' {$next += @{actor='agent';action='add_disabled_step';id=$id;requires_append=[bool]$report.manual_chain}}
            'pending' {
                $action=if ($item.interactive_only) {'interactive_trial_only'} else {'sign_in_and_test'}
                $next += @{actor='user';action=$action;id=$id;hint=$item.hint}
            }
            'broken' {$next += @{actor='agent';action='review_paths';id=$id}}
        }
    }
    foreach ($hint in $report.warnings) {
        $next += @{actor='user';action='review_setup';hint=$hint}
    }
    foreach ($issue in $report.diagnostics) {
        $next += @{actor='user';action='review_previous_run';step=$issue.step;reason=$issue.reason;hint=$issue.hint}
    }
    foreach ($update in $updates) {
        if ($update.upgrade) {$next += @{actor='agent';action='review_update';id=$update.id;version=$update.latest.tag}}
    }
    if (!$Isolated -and $correct -and $Mode -ne 'RemoveWake' -and $report.enabled_count -and !$report.wake_matches) {
        if (!$report.schedule.enabled) {$next += @{actor='user';action='choose_run_mode';options=@('manual','daily','weekly')}}
        elseif (!$report.wake) {$next += @{actor='agent';action='inspect_scheduler'}}
        elseif ($report.wake.exists -and !$report.wake.current_install) {$next += @{actor='user';action='confirm_wake_replacement'}}
        else {$next += @{actor='windows';action='authorize_wake'}}
    }
    $result=[ordered]@{
        mode=$Mode;app_installed=$correct;install_dir=$InstallDir;environment=$environment
        previous_version=$previousVersion;next_actions=$next
        downloaded=$installed;updates=$updates;errors=$errors;report=$report
    }
    if ($OpenGuide) {
        if (!$environment.webview2) {throw '打开新手指引需要先安装 WebView2'}
        Start-Process -FilePath $exe -ArgumentList '--guide' -WorkingDirectory $InstallDir
    }
    if ($Json) {
        $result | ConvertTo-Json -Depth 16
    } else {
        $labels=@{missing_game='未发现游戏';missing_tool='缺少助手';choose_game='选择游戏目录';choose_tool='选择助手目录';skipped='跳过';existing='保留手工步骤';available='可添加';pending='待确认';enabled='已启用';broken='需修复'}
        if ($correct) {Write-Host "ChainPilot $releaseVersion · $InstallDir"} else {Write-Host "仅预检，目标目录尚未安装 $releaseVersion"}
        if ($report.manual_chain) {Write-Host '检测到手工步骤。默认不追加新任务。'}
        $report.items | Where-Object selected | ForEach-Object {
            [pscustomobject]@{游戏=$_.name;助手=$_.tool;状态=if ($_.interactive_only -and $_.state -eq 'pending') {'仅现场试跑'} else {$labels[$_.state]};路径=($_.tools -join ' | ')}
        } | Format-Table -Wrap | Out-Host
        if ($environment.missing.Count) {Write-Warning ('缺少运行库 '+($environment.missing -join ', '))}
        if ($updates.Count) { $updates | Select-Object id,@{n='最新';e={$_.latest.tag}},upgrade | Format-Table | Out-Host }
        if ($report.missing_steps.Count) {Write-Warning ('路径失效的步骤序号 '+($report.missing_steps -join ', '))}
        foreach ($issue in $report.diagnostics) {Write-Warning ("第 $($issue.step) 步 · $($issue.hint)")}
        foreach ($hint in $report.warnings) {Write-Warning $hint}
        if ($report.wake -and $report.wake.exists) {Write-Host "Windows 唤醒权限 $($report.wake.run_level)"}
        if ($report.wake_error) {Write-Warning $report.wake_error}
        if ($report.wake_matches) {Write-Host "Windows 已登记，开跑时间为北京时间 $($report.schedule.time_hhmm)"} else {Write-Host '尚未确认 Windows 自动启动。请在新手指引中核对。'}
        foreach ($problem in $errors) {Write-Warning ($problem.id+' · '+$problem.message)}
        if ($report.changes.Count) {Write-Host ('本次变化 '+($report.changes -join ', '))}
    }
    if ($errors.Count) {throw '部分操作未完成，请查看上面的报告，处理后可重复运行'}
} finally {
    [Net.ServicePointManager]::SecurityProtocol=$ssl
    Remove-WorkDirectory $work ([IO.Path]::GetTempPath())
}
